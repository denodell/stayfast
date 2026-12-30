import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { freemem, platform, totalmem } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Journey, Step } from './contract.ts';
import { chromePath, importPackage } from './packages.ts';

/**
 * The browser step of verify: load the before and after builds in headless
 * Chrome, and compare what a person would notice. New errors, failed requests,
 * and slower interactions.
 */

export interface PageCheck {
  page: string;
  /** Errors, failed requests and exceptions on the after build that the before build didn't have. */
  newErrors: string[];
}

export interface InteractionCheck {
  name: string;
  page: string;
  /** Median milliseconds from the first step until waitFor appeared, or until the steps finished. */
  beforeMs?: number;
  afterMs?: number;
  /** True when the after build took noticeably longer. */
  slower: boolean;
  /** Why it couldn't be measured, when it couldn't. */
  error?: string;
}

export interface BrowserResult {
  status: 'passed' | 'failed' | 'skipped';
  note?: string;
  pages: PageCheck[];
  interactions: InteractionCheck[];
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

/** A static server for a build folder, falling back to index.html for app routes. */
export function serve(dir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const root = resolve(dir);
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    let file = normalize(join(root, path));
    if (!file.startsWith(root + sep) && file !== root) {
      res.writeHead(403).end();
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) {
      // Asset requests that miss are real 404s; page routes fall back to the app shell.
      if (extname(path)) {
        res.writeHead(404).end();
        return;
      }
      file = join(root, 'index.html');
    }
    let body: Buffer;
    try {
      body = readFileSync(file);
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      done({ url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

/** Load a package the way the project would, picking the "import" entry of a subpath export. */
export interface BrowserOptions {
  pages: string[];
  journeys: Journey[];
  /** Runs per interaction per build. The median is used. */
  runs?: number;
  onStatus?: (message: string) => void;
}

export async function checkInBrowser(root: string, beforeDir: string, afterDir: string, options: BrowserOptions): Promise<BrowserResult> {
  const skipped = (note: string): BrowserResult => ({ status: 'skipped', note, pages: [], interactions: [] });
  const puppeteer = await importPackage(root, 'puppeteer-core');
  if (!puppeteer) return skipped('Install puppeteer-core as a dev dependency to check pages in Chrome.');
  const executablePath = chromePath();
  if (!existsSync(join(afterDir, 'index.html'))) return skipped('The build has no index.html to load.');

  const status = options.onStatus ?? (() => {});
  const launch = puppeteer.launch ?? puppeteer.default?.launch;
  const networks = puppeteer.PredefinedNetworkConditions ?? puppeteer.default?.PredefinedNetworkConditions;
  const args = ['--no-first-run', '--no-default-browser-check'];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  const start = () =>
    launch.call(puppeteer.default ?? puppeteer, {
      headless: true,
      args,
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    });
  let browser: any;
  try {
    browser = await start();
  } catch (err) {
    return skipped(`Couldn't start Chrome: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}. Set CHROME_PATH to its location.`);
  }

  const before = await serve(beforeDir);
  const after = await serve(afterDir);
  try {
    // Pages: compare errors on the after build with the before build. Every page is closed again before anything is timed.
    const { pages, again } = await checkPages(browser, before.url, after.url, options.pages, status);
    if (again.length) {
      // Chrome asks for some files only once, such as a missing favicon, so it takes a new browser to see the same errors.
      await browser.close();
      browser = undefined;
      browser = await start();
      for (const check of again) {
        status(`Loading ${check.page} in Chrome again, on its own`);
        check.newErrors = await confirm(browser, before.url + check.page, after.url + check.page, check.newErrors);
      }
    }

    // Interactions: time them on a throttled connection, so a lazy chunk's download shows.
    const interactions: InteractionCheck[] = [];
    const runs = options.runs ?? 3;
    for (const it of options.journeys) {
      status(`Timing "${it.name}"`);
      const check: InteractionCheck = { name: it.name, page: it.page, slower: false };
      try {
        check.beforeMs = await timeInteraction(browser, before.url, it, runs, networks?.['Fast 3G']);
        check.afterMs = await timeInteraction(browser, after.url, it, runs, networks?.['Fast 3G']);
        const muchSlower = check.afterMs - check.beforeMs > Math.max(100, check.beforeMs * 0.5);
        check.slower = it.maxMs !== undefined ? check.afterMs > it.maxMs : muchSlower;
      } catch (err) {
        check.error = err instanceof Error ? err.message.split('\n')[0] : String(err);
      }
      interactions.push(check);
    }
    await browser.close();
    browser = undefined;

    const failed =
      pages.some((p) => p.newErrors.length) ||
      interactions.some((i) => i.slower || i.error);
    return { status: failed ? 'failed' : 'passed', pages, interactions };
  } finally {
    if (browser) await browser.close().catch(() => {});
    await before.close();
    await after.close();
  }
}

/** Error text without the server address, so the same error on both builds matches. */
function strip(message: string): string {
  return message.replace(/http:\/\/127\.0\.0\.1:\d+/g, '').replace(/\b[\w-]+-[A-Za-z0-9_-]{8}\.js\b/g, '[chunk].js');
}

/** The most pages open at once. Sixteen was no faster than eight, and used more memory. */
const MOST_AT_ONCE = 8;
/** When pages take longer than this to load, fewer are opened at once, so a slow machine isn't overrun. */
const LOAD_TARGET_MS = 2_000;
/** Memory to allow for each open page, and how much to leave free. A small page takes about 50 MB, and a heavy one several times that. */
const PAGE_MEMORY = 256 * 1024 ** 2;
const SPARE_MEMORY = 500 * 1024 ** 2;
/** A page still loading after this long was held up, so its timeout may not be its own fault. */
const HELD_UP_MS = 10_000;

interface PageLoad {
  errors: string[];
  /** True when it never finished loading, and other pages may be why. */
  heldUp: boolean;
}

/**
 * Loads pages side by side, and finds the errors that are new on the after build.
 * The pages in `again` had other pages open beside them, and have to be loaded on
 * their own before their errors are reported, so a busy machine can't fail a page.
 */
async function checkPages(browser: any, before: string, after: string, paths: string[], status: (message: string) => void): Promise<{ pages: PageCheck[]; again: PageCheck[] }> {
  const pages: PageCheck[] = paths.map((page) => ({ page, newErrors: [] }));
  const again = new Set<PageCheck>();
  await sideBySide(pages, async (check, onLoad, wasCrowded) => {
    status(`Loading ${check.page} in Chrome`);
    const a = await loadAndCollect(browser, after + check.page, onLoad);
    let heldUp = a.heldUp;
    // With no errors on the after build, none can be new, so the before build isn't needed.
    if (a.errors.length) {
      const b = await loadAndCollect(browser, before + check.page, onLoad);
      check.newErrors = newErrors(a.errors, b.errors);
      heldUp ||= b.heldUp;
    }
    if (wasCrowded() && (check.newErrors.length || heldUp)) again.add(check);
  });
  return { pages, again: pages.filter((check) => again.has(check)) };
}

/** The new errors on a page loaded on its own. An error that comes and goes gets three chances to come back. */
async function confirm(browser: any, before: string, after: string, suspects: string[]): Promise<string[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const a = await loadAndCollect(browser, after);
    const b = a.errors.length ? await loadAndCollect(browser, before) : a;
    const found = newErrors(a.errors, b.errors);
    if (found.length) return found;
    // A page that loads now was only held up by the others.
    suspects = newErrors(suspects, a.errors).filter((e) => !e.startsWith(NOT_LOADED));
    if (!suspects.length) break;
  }
  return [];
}

/** Runs work for every item, with as many open at once as the machine keeps up with. The first page to load sets the pace. */
async function sideBySide<T>(items: T[], work: (item: T, onLoad: (ms: number) => void, wasCrowded: () => boolean) => Promise<void>): Promise<void> {
  const queue = [...items];
  const open = new Set<{ crowded: boolean }>();
  const most = Math.max(1, Math.min(MOST_AT_ONCE, Math.floor(machineMemory() / 2 / PAGE_MEMORY)));
  let limit = 1;
  await new Promise<void>((done, fail) => {
    const next = () => {
      if (!queue.length && !open.size) done();
      while (queue.length && open.size < limit && (!open.size || hasSpareMemory())) {
        const slot = { crowded: open.size > 0 };
        for (const other of open) other.crowded = true;
        open.add(slot);
        const onLoad = (ms: number) => {
          limit = Math.max(1, Math.min(most, Math.floor((LOAD_TARGET_MS * open.size) / ms)));
          next();
        };
        work(queue.shift()!, onLoad, () => slot.crowded).then(() => {
          open.delete(slot);
          next();
        }, (err) => {
          queue.length = 0;
          fail(err);
        });
      }
    };
    next();
  });
}

/** Memory this process may use. Containers are often allowed less than the machine has. */
function machineMemory(): number {
  const allowed = process.constrainedMemory?.() || Infinity;
  return Math.min(totalmem(), allowed);
}

/** Only Linux counts memory it can take back from its file cache as free, so elsewhere this can't tell. */
function hasSpareMemory(): boolean {
  return platform() !== 'linux' || freemem() > SPARE_MEMORY;
}

/** Errors on the after build that the before build didn't have. */
function newErrors(after: string[], before: string[]): string[] {
  const known = new Set(before.map(strip));
  return after.filter((e) => !known.has(strip(e)));
}

const NOT_LOADED = "Page didn't load: ";

/**
 * Loads a page as a first visit, in a browser context of its own. Pages that share a context hide
 * each other, and Chrome doesn't run animation frames in a hidden page, so errors there would be missed.
 */
async function loadAndCollect(browser: any, url: string, onLoad?: (ms: number) => void): Promise<PageLoad> {
  // Puppeteer 21 and older have the same call under its earlier name.
  const context = await (browser.createBrowserContext ?? browser.createIncognitoBrowserContext).call(browser);
  const page = await context.newPage();
  const started = Date.now();
  let loadMs: number | undefined;
  page.once('load', () => {
    loadMs = Date.now() - started;
    onLoad?.(loadMs);
  });
  const errors: string[] = [];
  page.on('console', (m: any) => {
    if (m.type() === 'error') errors.push(`Console error: ${m.text()}`);
  });
  page.on('pageerror', (e: any) => errors.push(`Uncaught error: ${e?.message ?? String(e)}`));
  const failedUrls = new Set<string>();
  page.on('response', (r: any) => {
    if (r.status() >= 400) {
      failedUrls.add(r.url());
      errors.push(`Request failed: ${r.url()} (${r.status()})`);
    }
  });
  page.on('requestfailed', (r: any) => {
    // A 404 is also reported as an aborted request; one line is enough.
    if (!failedUrls.has(r.url())) errors.push(`Request failed: ${r.url()} (${r.failure()?.errorText ?? 'failed'})`);
  });
  // A crashed page never goes idle, so without this it would take the whole 30 seconds to report the same thing.
  let crashed = false;
  const crash = new Promise<never>((_, fail) => {
    page.once('error', () => {
      crashed = true;
      fail(new Error('Navigation timeout of 30000 ms exceeded'));
    });
  });
  crash.catch(() => {});
  let heldUp = false;
  try {
    await Promise.race([page.goto(url, { waitUntil: 'networkidle0', timeout: 30_000 }), crash]);
  } catch (err) {
    errors.push(`${NOT_LOADED}${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    // Too many open pages can also run a page out of memory.
    heldUp = crashed || (loadMs ?? Infinity) > HELD_UP_MS;
    if (loadMs === undefined && !crashed) onLoad?.(30_000);
  }
  await page.close();
  await context.close();
  // Chrome logs a console error for every failed request too; one line each is enough.
  return { errors: [...new Set(errors.filter((e) => !/^Console error: Failed to load resource/.test(e)))], heldUp };
}

async function timeInteraction(browser: any, origin: string, it: Journey, runs: number, network: unknown): Promise<number> {
  const times: number[] = [];
  for (let run = 0; run < runs; run++) {
    // A fresh context each run, so lazy chunks aren't already cached.
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    try {
      await page.goto(origin + it.page, { waitUntil: 'networkidle0', timeout: 30_000 });
      if (network) await page.emulateNetworkConditions(network);
      const start = Date.now();
      for (const step of it.steps) await runStep(page, step);
      if (it.waitFor) await page.waitForSelector(it.waitFor, { visible: true, timeout: 15_000 });
      times.push(Date.now() - start);
    } finally {
      await context.close();
    }
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

async function runStep(page: any, step: Step) {
  if (step.action === 'click') await page.click(step.selector);
  else if (step.action === 'hover') await page.hover(step.selector);
  else if (step.action === 'type') {
    if (step.selector) await page.type(step.selector, step.text);
    else await page.keyboard.type(step.text);
  } else if (step.action === 'press') await page.keyboard.press(step.key);
  else await new Promise((r) => setTimeout(r, step.ms));
}
