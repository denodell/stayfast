import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from '@playwright/test';
import { chromePath } from 'stayfast';
import type { Journey, MeasureContext } from 'stayfast';
import { soak, waitOnClock, type SoakPluginOptions } from '../src/plugin.ts';

const chrome = { skip: !chromePath() && 'Chrome not installed', timeout: 300_000 };

/** A page whose drawer opens the way open says. A step that comes too early, before the drawer has opened, leaves 12 nodes behind for good. */
const page = (open: string, leak = 0) => `<!doctype html><button id="open">Open</button><div id="box"></div><script>
let drawer = null;
const litter = () => { for (let i = 0; i < 12; i++) document.body.append(document.createElement('i')); };
function show() {
  const el = drawer = document.createElement('section');
  for (let i = 0; i < 10 + ${leak}; i++) el.append(document.createElement('p'));
  ${leak ? "addEventListener('resize', function onResize() { el.hidden = true; });" : ''}
  document.body.append(el);
}
document.getElementById('open').addEventListener('click', () => { if (drawer) litter(); ${open} });
addEventListener('keydown', () => {
  if (drawer) drawer = void drawer.remove();
  else litter();
});
</script>`;

const PAGES: Record<string, string> = {
  '/timer': page('setTimeout(show, 200);'),
  '/fetch': page("fetch('/slow').then((r) => r.text()).then(() => fetch('/slow')).then((r) => r.text()).then(show);"),
  '/animation': page("document.getElementById('box').animate([{ opacity: 0 }, { opacity: 1 }], 200).onfinish = show;"),
  '/shadow': page(
    "const box = document.getElementById('box'); const root = box.shadowRoot ?? box.attachShadow({ mode: 'open' }); root.innerHTML = '<b>x</b>'; root.firstChild.animate([{ opacity: 0 }, { opacity: 1 }], 200).onfinish = show;",
  ),
  '/scroll': page("scrollTo({ top: scrollY ? 0 : 1000, behavior: 'smooth' }); addEventListener('scrollend', show, { once: true });").replace('<button', '<style>body { height: 3000px } button { position: fixed }</style><button'),
  '/worker': page("const w = new Worker('/worker.js'); w.onmessage = () => { w.terminate(); show(); };"),
};

/** Pages asked for at /meet, which the server holds back until there are two. */
const meeting: (() => void)[] = [];

let server: Server;
let browser: Browser;
let url: string;

before(async () => {
  if (chrome.skip) return;
  server = createServer((req, res) => {
    const path = req.url!;
    res.setHeader('content-type', path.endsWith('.js') ? 'text/javascript' : 'text/html');
    if (path === '/meet') {
      meeting.push(() => res.end(page('show();')));
      if (meeting.length === 2) for (const arrive of meeting) arrive();
    } else if (path === '/slow') setTimeout(() => res.end('ok'), 60);
    else res.end(path === '/worker.js' ? 'setTimeout(() => postMessage(1), 100);' : (PAGES[path] ?? ''));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: chromePath()! });
});

after(async () => {
  await browser?.close();
  server?.close();
});

const context = (journeys: Journey[], root = mkdtempSync(join(tmpdir(), 'stayfast-soak-'))): MeasureContext => ({
  root,
  url,
  version: { role: 'candidate' },
  journeys,
  runs: 1,
  cacheDir: root,
  status: () => {},
});

const measure = (journeys: Journey[], options: SoakPluginOptions = {}) => soak({ passes: 12, warmup: 2, ...options }).measure!(context(journeys));

const drawer = (path: string): Journey => ({
  name: path,
  page: path,
  loop: true,
  steps: [{ action: 'click', selector: '#open' }, { action: 'wait', ms: 700 }, { action: 'press', key: 'Escape' }],
});

test('a wait gives the app the time it needs, whatever it is waiting for', chrome, async () => {
  const m = await measure(Object.keys(PAGES).map(drawer));
  assert.deepEqual(m.notes, []);
  assert.deepEqual(m.values.map((v) => `${v.subject.key} ${v.samples[0]}`), Object.keys(PAGES).flatMap((p) => [`${p} 0`, `${p} 0`]));
});

test('a journey can click something that a timer opens during the wait', chrome, async () => {
  PAGES['/late'] = page("setTimeout(() => { show(); drawer.id = 'drawer'; }, 200);").replace("addEventListener('keydown'", "addEventListener('mouseup', (e) => { if (e.target.closest('#drawer')) drawer = void drawer.remove(); });\naddEventListener('keydown'").replace('<div id="box">', '<style>#drawer { height: 50px }</style><div id="box">');
  const m = await measure([{ name: 'Late', page: '/late', loop: true, steps: [{ action: 'click', selector: '#open' }, { action: 'wait', ms: 300 }, { action: 'click', selector: '#drawer' }] }]);
  assert.deepEqual(m.notes, []);
  assert.deepEqual(m.values.map((v) => v.samples[0]), [0, 0]);
});

test('a wait moves the clock and sleeps only while something is running', chrome, async () => {
  const p = await browser.newPage();
  await p.clock.install();
  const wait = waitOnClock(p);
  await p.goto(`${url}/timer`);
  await p.clock.pauseAt(Date.now() + 60_000);
  let checks = 0;
  const frames = p.frames.bind(p);
  p.frames = () => (checks++, frames());
  const sleeps = p.waitForTimeout;
  p.waitForTimeout = () => assert.fail('a wait on the clock must not sleep');

  // An hour of page time. Sleeping through it would run past the test's timeout.
  await p.evaluate("setTimeout(() => (window.fired = true), 3_599_000)");
  await wait(3_600_000);
  assert.equal(await p.evaluate('window.fired'), true);
  assert.equal(checks, 2, 'a quiet page is checked twice, then the wait is over');

  await p.evaluate("document.getElementById('box').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, iterations: Infinity })");
  await wait(3_600_000);
  assert.equal(checks, 4, "an animation that never ends isn't waited for");
  p.waitForTimeout = sleeps;
  await p.close();
});

test('journeys are soaked at the same time', { ...chrome, skip: chrome.skip || (availableParallelism() < 2 && 'Needs two processors') }, async () => {
  const m = await measure(['One', 'Two'].map((name) => ({ ...drawer('/meet'), name })), { passes: 4, warmup: 1 });
  assert.deepEqual(m.notes, [], 'one at a time, the first page would never load');
  assert.equal(m.artifacts!.length, 2);
});

test('Chrome closing fails the whole run, not just the journeys it had open', { ...chrome, skip: chrome.skip || (availableParallelism() < 2 && 'Needs two processors') }, async (t) => {
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, 'launch', async (options: Parameters<typeof launch>[0]) => {
    const it = await launch(options);
    setTimeout(() => void it.close(), 1500);
    return it;
  });
  await assert.rejects(measure(['One', 'Two'].map((name) => ({ ...drawer('/timer'), name })), { passes: 200 }), /Chrome closed before the soak test finished/);
});

test('results come back in config order, and names that look alike keep their own reports', chrome, async () => {
  PAGES['/leak'] = page('show();', 40);
  PAGES['/small-leak'] = page('show();', 1);
  const steps = drawer('').steps;
  const journeys: Journey[] = [
    { name: 'Open & close', page: '/leak', loop: true, steps },
    { name: 'Gone', page: '/leak', loop: true, steps: [{ action: 'press', key: 'nope' }] },
    { name: 'Open / close', page: '/small-leak', loop: true, steps: [steps[0]!, steps[2]!] },
    { name: 'Gone too', page: '/leak', loop: true, steps: [{ action: 'press', key: 'nope' }] },
  ];
  const ctx = context(journeys);
  const plugin = soak({ passes: 14, warmup: 2 });
  const m = await plugin.measure!(ctx);
  assert.deepEqual(m.values.map((v) => `${v.subject.key} ${v.metric} ${v.samples[0]}`), [
    'Open & close nodesPerPass 51',
    'Open & close listenersPerPass 1',
    'Open / close nodesPerPass 12',
    'Open / close listenersPerPass 1',
  ]);
  assert.deepEqual(m.findings.map((f) => f.subject.key), ['Open & close', 'Open / close']);
  assert.deepEqual(m.notes!.map((n) => n.split(':')[0]), [`Couldn't soak "Gone"`, `Couldn't soak "Gone too"`]);
  assert.equal(new Set(m.artifacts!.map((a) => a.path)).size, 2);
  for (const f of m.findings) assert.ok((await plugin.explain!(f, ctx))!.detail!.startsWith(`Memory leak detected in "${f.subject.key}".`));
});
