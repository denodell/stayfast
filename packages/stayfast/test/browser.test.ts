import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { checkInBrowser } from '../src/browser.ts';

/** What a pretend page does when it loads. */
interface Behaviour {
  errors?: string[];
  /** Milliseconds until the load event, on a pretend clock. */
  loadMs?: number;
  /** Never goes idle, so the load times out. */
  busy?: boolean;
  /** The renderer dies, and the load never settles. */
  crash?: boolean;
}

interface Load {
  build: string;
  page: string;
  /** Pages open at the same time, this one included. */
  open: number;
  /** The first Chrome started is 1. */
  browser: number;
}

/** A site with a pretend puppeteer-core, which records every load instead of starting Chrome. */
function pretendChrome(behave: (load: Load, nth: number) => Behaviour, options: { oldNames?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'stayfast-pretend-'));
  for (const build of ['before', 'after']) {
    mkdirSync(join(root, build));
    writeFileSync(join(root, build, 'index.html'), '<!doctype html>');
    writeFileSync(join(root, build, 'build.txt'), build);
  }
  const module = join(root, 'node_modules/puppeteer-core');
  mkdirSync(module, { recursive: true });
  writeFileSync(join(module, 'package.json'), JSON.stringify({ name: 'puppeteer-core', type: 'module', exports: './index.js' }));
  writeFileSync(join(module, 'index.js'), 'export const launch = () => globalThis.pretendLaunch();\n');

  const loads: Load[] = [];
  const events: string[] = [];
  let browsers = 0;
  let contexts = 0;
  let open = 0;
  let mostOpen = 0;
  const createContext = async () => {
    contexts++;
    let pages = 0;
    return {
      newPage: async () => {
        assert.equal(++pages, 1, 'pages in one context hide each other');
        mostOpen = Math.max(mostOpen, ++open);
        const listeners: [string, (value?: unknown) => void][] = [];
        const on = (name: string, listener: (value?: unknown) => void) => listeners.push([name, listener]);
        const emit = (name: string, value?: unknown) => listeners.filter(([n]) => n === name).forEach(([, listener]) => listener(value));
        return {
          on,
          once: on,
          goto: async (url: string) => {
            const build = await (await fetch(new URL('/build.txt', url))).text();
            const load = { build, page: new URL(url).pathname, open, browser: browsers };
            loads.push(load);
            const does = behave(load, loads.filter((l) => l.build === build && l.page === load.page).length);
            if (does.loadMs) mock.timers.tick(does.loadMs);
            emit('load');
            for (const e of does.errors ?? []) emit('pageerror', new Error(e));
            await new Promise((r) => setTimeout(r, 5));
            if (does.crash) {
              emit('error', new Error('Page crashed!'));
              await new Promise(() => {});
            }
            if (does.busy) throw new Error('Navigation timeout of 30000 ms exceeded');
          },
          click: async () => events.push(`click with ${open} open`),
          close: async () => {
            await new Promise((r) => setTimeout(r, 1));
          },
        };
      },
      close: async () => {
        open -= pages;
      },
    };
  };
  (globalThis as any).pretendLaunch = () => {
    browsers++;
    return { [options.oldNames ? 'createIncognitoBrowserContext' : 'createBrowserContext']: createContext, close: async () => {} };
  };
  const run = (pages: string[], journeys: any[] = []) => checkInBrowser(root, join(root, 'before'), join(root, 'after'), { pages, journeys, runs: 1 });
  return { run, loads, events, stats: () => ({ contexts, open, mostOpen }) };
}

const paths = (n: number) => Array.from({ length: n }, (_, i) => `/p${i}`);

test('pages without errors are loaded once each, side by side, and only on the after build', async () => {
  const chrome = pretendChrome(() => ({}));
  const pages = paths(30);
  const result = await chrome.run(pages);
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.pages, pages.map((page) => ({ page, newErrors: [] })), 'in page order');
  assert.equal(chrome.loads.length, 30);
  assert.ok(chrome.loads.every((l) => l.build === 'after'));
  const { contexts, open, mostOpen } = chrome.stats();
  assert.ok(mostOpen > 1 && mostOpen <= 8, `${mostOpen} open at once`);
  assert.equal(contexts, 30);
  assert.equal(open, 0, 'every page is closed');
});

test('a single page is loaded once when it has no errors, and once on each build when it does', async () => {
  const clean = pretendChrome(() => ({}));
  assert.equal((await clean.run(['/'])).status, 'passed');
  assert.equal(clean.loads.length, 1);

  const broken = pretendChrome(({ build }) => ({ errors: build === 'after' ? ['old', 'new'] : ['old'] }));
  assert.deepEqual((await broken.run(['/'])).pages, [{ page: '/', newErrors: ['Uncaught error: new'] }]);
  assert.deepEqual(broken.loads.map((l) => l.build), ['after', 'before'], 'it already had Chrome to itself');
});

test('a new error is reported only when the page also has it on its own', async () => {
  const chrome = pretendChrome(({ build, page, open }) => {
    if (page === '/p4') return { errors: build === 'after' ? ['real'] : [] };
    if (page === '/p5') return { errors: ['on both builds'] };
    if (page === '/p6' && build === 'after' && open > 1) return { errors: ['too crowded'] };
    return {};
  });
  const result = await chrome.run(paths(10));
  assert.deepEqual(result.pages.filter((p) => p.newErrors.length), [{ page: '/p4', newErrors: ['Uncaught error: real'] }]);
  const last = chrome.loads.filter((l) => l.page === '/p4').slice(-2);
  assert.deepEqual(last, [{ build: 'after', page: '/p4', open: 1, browser: 2 }, { build: 'before', page: '/p4', open: 1, browser: 2 }]);
  assert.equal(chrome.loads.filter((l) => l.page === '/p5').length, 2, 'an error on both builds needs no second look');
});

test('an error that Chrome only shows once, such as a missing favicon, is still reported', async () => {
  const seen = new Set<number>();
  const chrome = pretendChrome(({ build, page, browser }) => {
    if (build === 'before' || page === '/p0' || seen.has(browser)) return {};
    seen.add(browser);
    return { errors: ['no favicon'] };
  });
  const result = await chrome.run(paths(10));
  assert.deepEqual(result.pages.flatMap((p) => p.newErrors), ['Uncaught error: no favicon']);
});

test('an error that comes and goes gets three chances to come back', async () => {
  const chrome = pretendChrome(({ build, page }, nth) => ({ errors: page === '/p4' && build === 'after' && (nth === 1 || nth === 4) ? ['sometimes'] : [] }));
  assert.deepEqual((await chrome.run(paths(10))).pages[4]!.newErrors, ['Uncaught error: sometimes']);
});

test('a page that was held up on both builds is checked again, so a crowd never hides a new error', async (t) => {
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ['Date'] });
  const chrome = pretendChrome(({ build, page, open }) => {
    if (page !== '/p4') return {};
    if (open > 1) return { loadMs: 12_000, busy: true };
    return { busy: build === 'after' };
  });
  const result = await chrome.run(paths(10));
  assert.deepEqual(result.pages[4]!.newErrors, ["Page didn't load: Navigation timeout of 30000 ms exceeded"]);
});

test('pages that never go idle on either build are loaded once on each', async () => {
  const chrome = pretendChrome(() => ({ busy: true }));
  assert.equal((await chrome.run(paths(10))).status, 'passed');
  assert.equal(chrome.loads.length, 20);
});

test('a page that crashes is reported without waiting for the timeout', async () => {
  const chrome = pretendChrome(({ build, page, open }) => ({ crash: (page === '/p4' && build === 'after') || page === '/p5' || (page === '/p6' && open > 1) }));
  const result = await chrome.run(paths(10));
  assert.deepEqual(
    result.pages.filter((p) => p.newErrors.length),
    [{ page: '/p4', newErrors: ["Page didn't load: Navigation timeout of 30000 ms exceeded"] }],
    'not one that crashes on both builds, or only when crowded',
  );
});

test('a machine that loads pages slowly gets one at a time', async (t) => {
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ['Date'] });
  const chrome = pretendChrome(() => ({ loadMs: 3_000 }));
  await chrome.run(paths(6));
  assert.equal(chrome.stats().mostOpen, 1);
});

test('journeys start after every page has closed', async () => {
  const chrome = pretendChrome(() => ({}));
  const result = await chrome.run(paths(10), [{ name: 'Open', page: '/p1', steps: [{ action: 'click', selector: '#open' }] }]);
  assert.equal(result.interactions[0]!.error, undefined);
  assert.deepEqual(chrome.events, ['click with 1 open', 'click with 1 open']);
});

test('older versions of Puppeteer, which call contexts incognito, still work', async () => {
  const chrome = pretendChrome(() => ({}), { oldNames: true });
  assert.equal((await chrome.run(paths(3))).status, 'passed');
});

const modules = join(import.meta.dirname, '../../../fixtures/vite-app/node_modules/puppeteer-core');
const chrome = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].some(existsSync);

test('in Chrome, pages loaded side by side report every kind of error', { skip: !(chrome && existsSync(modules)) && 'puppeteer-core or Chrome not installed' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'stayfast-kinds-'));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(modules, join(root, 'node_modules/puppeteer-core'), 'dir');
  const scripts: Record<string, { after: string; before?: string; expect?: RegExp }> = {
    index: { after: '' },
    chunk: { after: "import('/assets/gone.js').catch(() => {})", expect: /gone\.js \(404\)/ },
    frame: {
      after: "new IntersectionObserver((e) => { if (e[0].isIntersecting) requestAnimationFrame(() => { throw new Error('in a frame'); }); }).observe(document.body)",
      expect: /in a frame/,
    },
    late: { after: "addEventListener('load', () => setTimeout(() => { throw new Error('late'); }, 400))", expect: /late/ },
    fetch: { after: "fetch('/data.json')", expect: /data\.json \(404\)/ },
    both: { after: "console.error('known')", before: "console.error('known')" },
    fixed: { after: '', before: "console.error('fixed')" },
    plain: { after: '' },
  };
  for (const build of ['before', 'after'] as const) {
    for (const [name, script] of Object.entries(scripts)) {
      const dir = name === 'index' ? join(root, build) : join(root, build, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index.html'), `<!doctype html><link rel="icon" href="data:,"><body>${name}<script>${script[build] ?? ''}</script></body>`);
    }
  }
  const names = Object.keys(scripts);
  const result = await checkInBrowser(root, join(root, 'before'), join(root, 'after'), { pages: names.map((n) => (n === 'index' ? '/' : `/${n}/`)), journeys: [] });
  names.forEach((name, i) => {
    const errors = result.pages[i]!.newErrors.join('\n');
    if (scripts[name]!.expect) assert.match(errors, scripts[name]!.expect!, name);
    else assert.equal(errors, '', name);
  });
});
