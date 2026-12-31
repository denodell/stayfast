import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, normalize } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { chromePath, formatValue } from 'stayfast';
import type { Brief, Finding, Journey, Measurement, MeasurementPlugin, MetricDef, Subject } from 'stayfast';
import type { Page } from '@playwright/test';
import type { SoakResult, SoakRetainerHop } from 'playwright-soak-test';

export interface SoakPluginOptions {
  /** The journeys to soak, by name. Default: each journey marked loop: true. */
  journeys?: string[];
  /** Times each journey runs, including the warm-up. Default 200. */
  passes?: number;
  /** Passes before the baseline reading. Default 5. */
  warmup?: number;
  /** Virtual time moved forward after each pass, so timers and polling run as they would over an hour. false turns the clock off. */
  clock?: false | { advanceMs: number };
}

export const NODES: MetricDef = { id: 'nodesPerPass', name: 'DOM nodes leaked', unit: 'count/pass', better: 'lower', noise: { floor: 1, maxIncreasePercent: 20 } };
export const LISTENERS: MetricDef = { id: 'listenersPerPass', name: 'event listeners leaked', unit: 'count/pass', better: 'lower', noise: { floor: 0.5, maxIncreasePercent: 20 } };

const RESULTS = 'soak';

/** The most journeys to soak at once. Each has its own copy of the app open, so more could run a big machine low on memory. */
const MOST_AT_ONCE = 4;

export function soak(options: SoakPluginOptions = {}): MeasurementPlugin {
  return {
    id: 'soak',
    name: 'Memory',
    metrics: [NODES, LISTENERS],
    needs: { build: true, app: 'static', journeys: 'loop' },
    schedule: 'nightly',
    // Any leak is over budget, so a single version with a leak fails, with nothing to compare it to.
    budgets: [
      { metric: NODES.id, subject: '*', max: 0 },
      { metric: LISTENERS.id, subject: '*', max: 0 },
    ],
    reviewNotes: [
      'Check the journey still ends where it started. A fix that leaves the page in a different state can stop the growth without fixing the leak.',
      'Check that what the fix removes on cleanup is added again the next time, so the feature still works after the first pass.',
    ],

    async measure(ctx) {
      const journeys = pick(ctx.journeys, options.journeys);
      if (!journeys.length) return { values: [], findings: [], notes: ['No journeys to soak. Mark a journey that ends where it started with loop: true.'] };

      const { chromium } = await import('@playwright/test');
      const soakTest = await import('playwright-soak-test');
      const executablePath = chromePath();
      const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: soakTest.soakLaunchOptions.args });
      const dir = join(ctx.cacheDir, RESULTS);
      mkdirSync(dir, { recursive: true });
      const names = fileNames(journeys);
      const atOnce = Math.min(journeys.length, MOST_AT_ONCE, availableParallelism());
      const passes = options.passes || 200;
      const turn = turns();

      const soakOne = async (journey: Journey, i: number): Promise<Required<Measurement>> => {
        const measurement: Required<Measurement> = { values: [], findings: [], notes: [], artifacts: [] };
        ctx.status(`Soaking "${journey.name}" for ${passes} passes`);
        const context = await browser.newContext();
        const page = await context.newPage();
        const wait = options.clock === false ? undefined : waitOnClock(page);
        let pass = 0;
        let endTurn = () => {};
        // After the last pass, a leak's heap snapshots are read into Node's memory. Two at once might not fit, so
        // journeys take turns, and each starts by clearing out what the one before it read.
        const onePass = async () => {
          if (++pass === passes && atOnce > 1) {
            endTurn = await turn();
            collectGarbage();
          }
          await runSteps(page, journey, wait);
        };
        try {
          if (options.clock !== false) await soakTest.installSoakClock(page);
          await page.goto(new URL(journey.page, ctx.url).href);
          const result = await soakTest.measureSoak(page, onePass, {
            label: journey.name,
            passes,
            ...(options.warmup !== undefined ? { warmup: options.warmup } : {}),
            ...(options.clock === false ? { clock: false } : options.clock ? { clock: options.clock } : {}),
            progressEveryMs: 0,
          });
          const file = join(dir, `${names[i]}.json`);
          writeFileSync(file, JSON.stringify({ result, report: soakTest.formatSoakReport(result) }));
          measurement.artifacts.push({ label: `Soak result for "${journey.name}"`, path: file });
          measurement.values.push(...valuesOf(result, subjectOf(journey)));
          const finding = findingOf(result, journey, ctx.root);
          if (finding) measurement.findings.push(finding);
        } catch (err) {
          measurement.notes.push(`Couldn't soak "${journey.name}": ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`);
        } finally {
          endTurn();
          await context.close();
        }
        return measurement;
      };

      try {
        // Opens a page rather than asking isConnected(), which still says yes while Chrome is closing.
        const failIfClosed = async () => {
          const context = await browser.newContext().catch(() => undefined);
          const page = await context?.newPage().catch(() => undefined);
          if (!page) throw new Error('Chrome closed before the soak test finished.');
          await context!.close();
        };
        // If Chrome dies, opening or closing a journey's page can fail with Chrome's whole log as the message.
        const all = await inOrder(journeys, atOnce, soakOne).catch(async (err) => {
          await failIfClosed();
          throw err;
        });
        // When every journey was already open, they only leave notes, and nothing else would say so.
        if (atOnce > 1 && all.some((m) => m.notes.length)) await failIfClosed();
        return {
          values: all.flatMap((m) => m.values),
          findings: all.flatMap((m) => m.findings),
          notes: all.flatMap((m) => m.notes),
          artifacts: all.flatMap((m) => m.artifacts),
        };
      } finally {
        await browser.close();
      }
    },

    async explain(finding, ctx) {
      const journeys = pick(ctx.journeys, options.journeys);
      const name = fileNames(journeys)[journeys.findIndex((j) => j.name === finding.subject.key)] ?? slug(finding.subject.key);
      const file = join(ctx.cacheDir, RESULTS, `${name}.json`);
      if (!existsSync(file)) return undefined;
      const { result, report } = JSON.parse(readFileSync(file, 'utf8')) as { result: SoakResult; report: string };
      return briefOf(result, finding, ctx.root, report);
    },
  };
}

export function pick(journeys: Journey[], names?: string[]): Journey[] {
  return names ? journeys.filter((j) => names.includes(j.name)) : journeys.filter((j) => j.loop);
}

export const slug = (name: string) => name.replace(/[^\w-]+/g, '_') || '_';

/** A file name for each journey. Names that differ only in punctuation or case would share a file, so the later ones get a number. */
export function fileNames(journeys: Journey[]): string[] {
  const taken = new Set<string>();
  return journeys.map(({ name }) => {
    const base = slug(name);
    let file = base;
    for (let n = 2; taken.has(file.toLowerCase()); n++) file = `${base}-${n}`;
    taken.add(file.toLowerCase());
    return file;
  });
}

/** Runs work on every item, a few at a time, and returns the results in the items' order. */
export async function inOrder<T, R>(items: T[], atOnce: number, work: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
  return results;
}

/** playwright-soak-test skips a snapshot that won't fit in the memory left, and counts memory that's only waiting to be collected as used. */
function collectGarbage(): void {
  setFlagsFromString('--expose-gc');
  (runInNewContext('gc') as () => void)();
}

/** Each call waits until everyone who called before it has finished, and returns the function that says it has. */
export function turns(): () => Promise<() => void> {
  let last: Promise<void> = Promise.resolve();
  return async () => {
    const before = last;
    let finish!: () => void;
    last = new Promise((done) => (finish = done));
    await before;
    return finish;
  };
}

export function subjectOf(journey: Journey): Subject {
  return { kind: 'flow', key: journey.name, label: journey.name };
}

/**
 * A wait step for a page on the soak clock, which is paused while a journey runs. Moves the clock
 * forward, so the app's timers fire, then gives work the clock doesn't drive up to the same time
 * to finish: requests, animations, scrolling and media. Nothing shows when a worker or a socket
 * is done, so a page with one open gets the whole wait.
 */
export function waitOnClock(page: Page): (ms: number) => Promise<void> {
  const open = new Set<unknown>();
  page.on('request', (r) => open.add(r));
  page.on('requestfinished', (r) => open.delete(r));
  page.on('requestfailed', (r) => open.delete(r));
  page.on('worker', (w) => open.add(w.on('close', () => open.delete(w))));
  page.on('websocket', (s) => open.add(s.on('close', () => open.delete(s))));
  return async (ms) => {
    await page.clock.runFor(ms);
    const until = performance.now() + ms;
    // Quiet twice, with a frame drawn in between, because one request or animation often starts the next.
    for (let quiet = 0; performance.now() < until; ) {
      quiet = open.size || (await playing(page)) ? 0 : quiet + 1;
      if (quiet === 2) break;
      // A page that has stopped drawing never gets to its next frame.
      const scrolled = await Promise.race([page.evaluate(nextFrame).catch(() => false), new Promise((done) => setTimeout(done, 1000).unref())]);
      if (scrolled) quiet = 0;
    }
  };
}

/** Whether any frame of the page has something playing. A page that's navigating can't say, so it counts as playing. */
async function playing(page: Page): Promise<boolean> {
  const frames = await Promise.all(page.frames().map((frame) => frame.evaluate(isPlaying).catch(() => true)));
  return frames.includes(true);
}

/** Runs in the page. Looks for animations, audio and video that will end. getAnimations leaves out the ones inside a shadow root. */
export function isPlaying(): boolean {
  const ends = (a: Animation) => a.playState === 'running' && a.timeline === document.timeline && a.effect?.getComputedTiming().endTime !== Infinity;
  const within = (root: Document | ShadowRoot): boolean =>
    root.getAnimations().some(ends) ||
    [...root.querySelectorAll('*')].some((el) => (el instanceof HTMLMediaElement && !el.paused && !el.ended && !el.loop) || (el.shadowRoot !== null && within(el.shadowRoot)));
  return within(document);
}

/** Runs in the page. Waits for the next frame, and returns true if anything scrolled. The app's requestAnimationFrame is on the paused clock, so this uses a 1 ms animation. */
async function nextFrame(): Promise<boolean> {
  let scrolled = false;
  const onScroll = () => (scrolled = true);
  document.addEventListener('scroll', onScroll, true);
  await document.documentElement.animate(null, 1).finished;
  document.removeEventListener('scroll', onScroll, true);
  return scrolled;
}

/** Runs a journey's steps with Playwright, the way Jankless runs them with Puppeteer. */
export async function runSteps(page: Page, journey: Journey, wait = (ms: number) => page.waitForTimeout(ms)): Promise<void> {
  for (const step of journey.steps) {
    switch (step.action) {
      case 'click':
        await page.locator(step.selector).click();
        break;
      case 'hover':
        await page.locator(step.selector).hover();
        break;
      case 'type':
        if (step.selector) await page.locator(step.selector).pressSequentially(step.text);
        else await page.keyboard.type(step.text);
        break;
      case 'press':
        await page.keyboard.press(step.key);
        break;
      case 'wait':
        await wait(step.ms);
        break;
    }
  }
  if (journey.waitFor) await page.locator(journey.waitFor).waitFor();
}

/**
 * Growth that keeps going, per pass. Growth that happens once, or climbs and levels off,
 * is a cache filling or a lazy load, not a leak, so it counts as none, as playwright-soak-test
 * reports it.
 */
export function leakPerPass(result: SoakResult, metric: 'nodes' | 'listeners'): number {
  const failure = result.failures.find((f) => f.metric === metric);
  if (!failure || failure.trend.shape === 'step' || failure.trend.shape === 'settled') return 0;
  return Math.max(0, Math.round(failure.trend.perPass * 100) / 100);
}

export function valuesOf(result: SoakResult, subject: Subject): Measurement['values'] {
  return [
    { metric: NODES.id, subject, samples: [leakPerPass(result, 'nodes')] },
    { metric: LISTENERS.id, subject, samples: [leakPerPass(result, 'listeners')] },
  ];
}

export function findingOf(result: SoakResult, journey: Journey, root: string): Finding | undefined {
  const nodes = leakPerPass(result, 'nodes');
  const listeners = leakPerPass(result, 'listeners');
  if (!nodes && !listeners) return undefined;
  const what = [nodes ? `${formatValue(nodes, 'count')} DOM node${nodes === 1 ? '' : 's'}` : '', listeners ? `${formatValue(listeners, 'count')} event listener${listeners === 1 ? '' : 's'}` : '']
    .filter(Boolean)
    .join(' and ');
  const top = detachedOf(result)[0];
  const holder = top ? keeper(top.retainerPath) : undefined;
  const object = result.diagnosis?.objects[0];
  const parts = [`Each time "${journey.name}" runs, about ${what} stay${nodes + listeners === 1 ? 's' : ''} in memory.`];
  if (top) parts.push(`${plainName(top.className)} elements grew by ${top.delta} over ${result.passes - result.warmup} passes${holder ? `, kept alive by ${holder.name}` : ''}.`);
  else if (object) parts.push(`${object.name} objects grew by ${object.delta}.`);
  const file = holder?.location ? sourceFile(holder.location.url, root) : undefined;
  return {
    id: `leak:${journey.name}`,
    title: `"${journey.name}" leaks ${what} a pass`,
    subject: subjectOf(journey),
    source: 'lab',
    estimate: nodes ? { metric: NODES.id, change: -nodes } : { metric: LISTENERS.id, change: -listeners },
    summary: parts.join(' '),
    ...(holder ? { fix: `${FIX[holder.via](holder.name)}${file ? `, in ${file}:${holder.location!.line}` : ''}.` } : {}),
  };
}

interface Keeper {
  name: string;
  /** How the app holds it: a listener it added, a timer it set, or a function that closes over the element. */
  via: 'listener' | 'timer' | 'closure';
  location?: SoakRetainerHop['location'];
}

/** The closest thing in the retainer chain that the app's own code controls: a function, a timer or a listener. */
function keeper(path: SoakRetainerHop[]): Keeper | undefined {
  const hops = path.slice(0, -1);
  const own = [...hops].reverse().find((h) => h.kind === 'closure' || h.kind === 'timer' || /listener/i.test(h.node));
  if (!own) return undefined;
  const via = own.kind === 'timer' ? 'timer' : hops.some((h) => /listener/i.test(h.node)) ? 'listener' : 'closure';
  return { name: own.kind === 'closure' ? `${own.node}()` : own.node, via, ...(own.location ? { location: own.location } : {}) };
}

const FIX: Record<Keeper['via'], (name: string) => string> = {
  listener: (name) => `Remove the ${name} listener when the component goes away`,
  timer: (name) => `Clear ${name} when the component goes away`,
  closure: (name) => `Drop the reference ${name} keeps to the element when the component goes away`,
};

/** The outermost element that leaked, which has the shortest chain back to the page, before the elements inside it. */
function detachedOf(result: SoakResult) {
  const length = (n: number) => n || Infinity;
  return [...(result.diagnosis?.detached ?? [])].sort((a, b) => length(a.retainerPath.length) - length(b.retainerPath.length) || b.delta - a.delta);
}

const plainName = (className: string) => className.replace(/^Detached /, 'Removed ');

export function briefOf(result: SoakResult, finding: Finding, root: string, report = ''): Brief {
  const steps: string[] = [];
  const files = new Map<string, number | undefined>();
  const detached = detachedOf(result);
  for (const cls of detached.slice(0, 3)) {
    const chain = cls.retainerPath.map((h) => h.node + (h.edge ? ` .${h.edge.name}` : '')).join(' → ');
    steps.push(`${plainName(cls.className)} elements grew by ${cls.delta}.${chain ? ` One is kept alive by ${chain}.` : ''}`);
    for (const hop of cls.retainerPath) {
      const file = hop.location ? sourceFile(hop.location.url, root) : undefined;
      if (file && !files.has(file)) files.set(file, hop.location!.line);
    }
  }
  // Without removed elements, the objects that grew are the only lead.
  if (!detached.length) for (const obj of result.diagnosis?.objects.slice(0, 3) ?? []) steps.push(`${obj.kind === 'closure' ? `${obj.name}()` : obj.name} objects grew by ${obj.delta}.`);
  steps.push(
    `Find where the journey adds a listener, timer, subscription or cache entry that nothing removes when the component goes away, and remove it there. The journey ends where it started, so after a fix each pass should leave nothing behind.`,
  );
  return {
    title: finding.title,
    steps,
    files: [...files].map(([path, line]) => ({ path, ...(line ? { line } : {}) })),
    check: { journey: finding.subject.key, metric: finding.estimate?.metric ?? NODES.id, subject: finding.subject.key },
    ...(report ? { detail: report } : {}),
  };
}

function sourceFile(url: string, root: string): string | undefined {
  let path = normalize(url.replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, '')).replace(/\\/g, '/');
  while (/^(\.\.?\/|\/)/.test(path)) path = path.replace(/^(\.\.?\/|\/)/, '');
  return path && existsSync(join(root, path)) ? path : undefined;
}
