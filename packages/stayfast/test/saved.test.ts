import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import type { StayfastConfig } from '../src/config.ts';
import { gitInfo } from '../src/git.ts';
import { createServer } from '../src/mcp.ts';
import { detectProject } from '../src/project.ts';
import { prepareReview } from '../src/review.ts';
import { savedVerify, startSaving } from '../src/saved.ts';
import { verify, type VerifyOptions, type VerifyResult } from '../src/verify.ts';
import { git, makeApp, setApp, stayfast } from './app.ts';

const config: StayfastConfig = { app: {}, reference: 'fresh', journeys: [], plugins: [{ id: 'p', name: 'P', metrics: [], needs: {}, measure: async () => ({ values: [], findings: [] }) }] };
const options: VerifyOptions = { brand: STAYFAST, config };
const passed = { ok: true, browser: { status: 'passed', pages: [], interactions: [] } } as unknown as VerifyResult;

/** A changed app, with files that git ignores or doesn't know about. */
function changedApp(): string {
  const dir = makeApp();
  setApp(dir, 'page / 2000\n');
  for (const [path, text] of Object.entries({ 'dist/index.html': 'built', 'node_modules/dep/index.js': 'dep', 'node_modules/dep/dist/a.js': 'dep', 'node_modules/.vite/x.js': '1', 'node_modules/.pnpm/a@1/node_modules/a/index.js': 'a', '.tool.json': '{}', '.gitignore': 'node_modules\ndist\n.env\n.cache\n.output\nlocal.json\n', '.env': 'A=1', 'local.json': '1', 'src/b.txt': 'b' })) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function start(dir: string, with_: Partial<VerifyOptions> = {}) {
  return startSaving(detectProject(dir), gitInfo(dir)!, gitInfo(dir)!.head, { ...options, ...with_ });
}

const saved = (dir: string, with_: Partial<VerifyOptions> = {}, sha = gitInfo(dir)!.head) => savedVerify(detectProject(dir), gitInfo(dir)!, sha, { ...options, ...with_ });

const fileOf = (dir: string) => {
  const cache = join(dir, 'node_modules/.cache/stayfast');
  return join(cache, readdirSync(cache)[0]!, 'verify.json');
};

/** An app whose tests and type check add a line to a log outside the repository each time they run. */
function countedApp() {
  const dir = makeApp();
  const log = join(mkdtempSync(join(tmpdir(), 'stayfast-log-')), 'log');
  writeFileSync(log, '');
  for (const [file, name] of [['test.mjs', 'tests'], ['typecheck.mjs', 'types']]) writeFileSync(join(dir, file!), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, '${name} ');\nconsole.log('# pass 3');\n`);
  mkdirSync(join(dir, 'node_modules'));
  git(dir, 'commit', '-qam', 'count');
  setApp(dir, 'page / 2000\npage /about 2000\nextra chart\n');
  return { dir, ran: () => readFileSync(log, 'utf8') };
}

test('a review straight after a verify that passed runs nothing again, and says so', async () => {
  const { dir, ran } = countedApp();
  const first = JSON.parse((await stayfast(['verify', '--json', dir])).stdout);
  assert.equal(ran(), 'tests types ');

  const review = await stayfast(['review', '1', '--json', dir]);
  const packet = JSON.parse(review.stdout);
  assert.equal(ran(), 'tests types ', 'nothing ran again');
  assert.deepEqual(packet.receipt, first);
  assert.ok(packet.reused.secondsAgo >= 0 && Date.parse(packet.reused.finishedAt));
  assert.match(packet.prompt, /## The verify receipt\n\nThis is the result of the verify that finished \d+ seconds? ago\. No file in the repository has changed since/);
  assert.match(packet.prompt, /use stayfast review --no-cache/);

  const fresh = JSON.parse((await stayfast(['review', '1', '--no-cache', '--json', dir])).stdout);
  assert.equal(ran(), 'tests types tests types ', '--no-cache runs everything');
  assert.equal(fresh.reused, undefined);
  assert.doesNotMatch(fresh.prompt, /ago\./);

  await stayfast(['verify', dir]);
  assert.equal(ran(), 'tests types '.repeat(3), 'verify always runs everything');

  setApp(dir, 'page / 1000\npage /about 2000\nextra chart\n');
  assert.equal(JSON.parse((await stayfast(['review', '--json', dir])).stdout).reused, undefined);
  assert.equal(ran(), 'tests types '.repeat(4), 'an edit runs everything');
});

test('the MCP server reuses a verify in review, runs it with fresh, and never reuses it in verify', async () => {
  const { dir, ran } = countedApp();
  const server = createServer({ brand: STAYFAST, tagline: 'Compare.' }, dir);
  const call = async (name: string, args: object = {}) => ((await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) as any).result;
  await call('verify');
  assert.match((await call('review')).content[0].text, /the verify that finished \d+ seconds? ago/);
  assert.equal(ran(), 'tests types ');
  assert.equal((await call('review', { fresh: true })).structuredContent.reused, undefined);
  await call('verify');
  assert.equal(ran(), 'tests types '.repeat(3));
});

test('any change to a file, a setting or an option stops a review reusing a verify', () => {
  const sameSize = (dir: string, path: string) => () => {
    const p = join(dir, path);
    const { atime, mtime } = statSync(p);
    writeFileSync(p, 'X'.repeat(readFileSync(p).length));
    utimesSync(p, atime, mtime);
  };
  const changes: Record<string, (dir: string) => void> = {
    'an edit that kept the size and modified time': (dir) => sameSize(dir, 'src/b.txt')(),
    'an ignored file': (dir) => writeFileSync(join(dir, 'local.json'), '2'),
    'an ignored .env': (dir) => writeFileSync(join(dir, '.env'), 'A=2'),
    'a dotfile': (dir) => writeFileSync(join(dir, '.tool.json'), '[]'),
    'a package': (dir) => sameSize(dir, 'node_modules/dep/index.js')(),
    "a tool's file in node_modules": (dir) => writeFileSync(join(dir, 'node_modules/.vite/x.js'), '2'),
    'a deleted package file': (dir) => rmSync(join(dir, 'node_modules/dep/dist/a.js')),
    'a deleted package': (dir) => rmSync(join(dir, 'node_modules/dep'), { recursive: true }),
    'a renamed package': (dir) => renameSync(join(dir, 'node_modules/dep'), join(dir, 'node_modules/dep2')),
    'a new package': (dir) => mkdirSync(join(dir, 'node_modules/new')),
    'a file a link in the repository points to': (dir) => writeFileSync(join(dir, '../outside.txt'), '2'),
    'the built pages': (dir) => rmSync(join(dir, 'dist/index.html')),
    'a new file': (dir) => writeFileSync(join(dir, 'src/fail'), ''),
    'a renamed file': (dir) => renameSync(join(dir, 'src/b.txt'), join(dir, 'src/c.txt')),
    'a commit': (dir) => void git(dir, 'commit', '-qam', 'x'),
  };
  for (const [what, change] of Object.entries(changes)) {
    const dir = changedApp();
    writeFileSync(join(dir, '../outside.txt'), '1');
    symlinkSync('../outside.txt', join(dir, 'outside'));
    symlinkSync('src', join(dir, 'inside'));
    symlinkSync('gone', join(dir, 'broken'));
    start(dir)(passed);
    assert.deepEqual(saved(dir)?.result, passed, 'nothing changed');
    change(dir);
    assert.equal(saved(dir), undefined, what);
  }

  const dir = changedApp();
  start(dir)(passed);
  for (const other of [{ tests: false }, { types: false }, { browser: false }, { base: 'HEAD~0' }, { config: { ...config, app: { build: 'x' } } }, { config: { ...config, plugins: [{ ...config.plugins[0]!, budgets: [{ metric: 'm', subject: '*', max: 1 }] }] } }, { brand: { ...STAYFAST, version: '9' } }]) {
    assert.equal(saved(dir, other), undefined, JSON.stringify(other));
  }
  assert.equal(saved(dir, {}, 'f'.repeat(40)), undefined, 'another commit');
  process.env.STAYFAST_TEST_DB = 'other';
  try {
    assert.equal(saved(dir), undefined, 'an environment variable');
  } finally {
    delete process.env.STAYFAST_TEST_DB;
  }
  assert.ok(saved(dir), 'the same again');
});

test('a verify is only reused for five minutes, and a damaged file never is', () => {
  const dir = changedApp();
  start(dir)(passed);
  const file = fileOf(dir);
  const text = readFileSync(file, 'utf8');
  const at = (finishedAt: number) => writeFileSync(file, JSON.stringify({ ...JSON.parse(text), finishedAt }));
  at(Date.now() - 4.9 * 60_000);
  assert.ok(saved(dir));
  at(Date.now() - 5.1 * 60_000);
  assert.equal(saved(dir), undefined, 'too old');
  at(Date.now() + 60_000);
  assert.equal(saved(dir), undefined, 'the clock went back');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(text), booted: JSON.parse(text).booted + 60_000 }));
  assert.equal(saved(dir), undefined, 'the clock was changed since');
  for (const damaged of [text.slice(0, -20), '', 'null', '{}', '[]']) {
    writeFileSync(file, damaged);
    assert.equal(saved(dir), undefined, damaged.slice(-20));
  }
});

test('a verify that failed, stopped or overlapped another is never reused', () => {
  const failed = { ...passed, ok: false };
  const dir = changedApp();
  start(dir)(failed);
  assert.equal(saved(dir), undefined, 'failed');

  start(dir)(passed);
  start(dir)(failed);
  assert.equal(saved(dir), undefined, 'passed, then failed with the same code');

  start(dir)(passed);
  start(dir);
  assert.equal(saved(dir), undefined, 'a later verify was stopped');

  const [a, b] = [start(dir), start(dir)];
  b(failed);
  a(passed);
  assert.equal(saved(dir), undefined, 'one of two at once failed');
  const [c, d] = [start(dir), start(dir)];
  c(failed);
  d(passed);
  assert.equal(saved(dir), undefined, 'the first of two at once failed');

  start(dir)({ ...passed, browser: { status: 'skipped', note: "Couldn't start Chrome: no.", pages: [], interactions: [] } });
  assert.equal(saved(dir), undefined, "Chrome didn't start");
  start(dir, { tests: false, types: false, browser: false })(passed);
  assert.equal(saved(dir, { tests: false, types: false, browser: false }), undefined, 'nothing worth keeping');
  assert.deepEqual(readdirSync(join(fileOf(dir), '..')), ['verify.json'], 'no temporary files left');
});

test('an edit during a verify stops it being reused, but what builds and tests write does not', () => {
  const during = (path: string, more: Partial<VerifyOptions> = {}) => {
    const dir = changedApp();
    const save = start(dir, more);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // Some disks only tell times a few milliseconds apart.
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), 'edited');
    save(passed);
    return saved(dir, more) !== undefined;
  };
  for (const path of ['dist/index.html', 'dist/new.js', '.cache/x', '.output/server/node_modules/a/index.js', 'node_modules/.vite/x.js', 'node_modules/.vite/deps/x.js']) assert.equal(during(path), true, path);
  for (const path of ['src/app.txt', 'src/build/new.js', 'local.json', '.env', '.tool.json', 'node_modules/dep/index.js', 'node_modules/dep/dist/a.js', 'node_modules/dep/.x', 'node_modules/.pnpm/a@1/node_modules/a/index.js', 'node_modules/new/index.js', 'node_modules/.new/x.js']) assert.equal(during(path), false, path);
  const dir = changedApp();
  mkdirSync(join(dir, 'src/empty'));
  const save = start(dir);
  rmSync(join(dir, 'src/empty'), { recursive: true });
  writeFileSync(join(dir, 'src/empty'), '');
  save(passed);
  assert.equal(saved(dir), undefined, 'a file in place of a folder');
  const reports = { config: { ...config, plugins: [{ ...config.plugins[0]!, outputs: (root: string) => [join(root, 'reports/0.json')] }] } };
  assert.equal(during('reports/0.json', reports), true, 'a report the plugin names');
  assert.equal(during('reports/1.json', reports), false, 'another file next to it');
});

test('nothing is saved when a link leads to a folder outside the repository, or the cache folder cannot be written', () => {
  const dir = changedApp();
  symlinkSync(mkdtempSync(join(tmpdir(), 'stayfast-linked-')), join(dir, 'node_modules/linked'));
  start(dir)(passed);
  assert.equal(saved(dir), undefined);

  const blocked = changedApp();
  writeFileSync(join(blocked, 'node_modules/.cache'), 'a file');
  start(blocked)(passed);
  assert.equal(saved(blocked), undefined);
  assert.equal(existsSync(join(blocked, 'node_modules/.cache/stayfast')), false);
});

test('a verify of a project in a subfolder covers the whole repository', async () => {
  const dir = changedApp();
  const app = join(dir, 'packages/app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"name":"app","scripts":{"test":"node -e 0"}}');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'app');
  writeFileSync(join(app, 'a.js'), '1');
  start(app)(passed);
  assert.equal(existsSync(join(app, 'node_modules')), false, 'the base commit is built the same way as before');
  mkdirSync(join(app, 'node_modules'));
  await verify(app, options);
  const review = () => prepareReview(app, { brand: STAYFAST, config });
  assert.ok((await review()).reused);
  writeFileSync(join(dir, 'src/b.txt'), 'edited');
  assert.equal((await review()).reused, undefined);
});
