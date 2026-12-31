import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import type { MeasurementPlugin } from '../src/contract.ts';
import { detectProject } from '../src/project.ts';
import { cacheDir, fingerprint, measureCommit, measureCurrent, type MeasureOptions } from '../src/versions.ts';
import { git } from './app.ts';

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-cache-'));
  for (const [path, text] of Object.entries({ 'package.json': '{"name":"app"}', ...files })) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('the fingerprint covers .env files and every file in a huge app', () => {
  const dir = folder({ '.env': 'VITE_X=1', 'src/a.js': 'a' });
  const key = () => fingerprint(detectProject(dir), '');
  const first = key();
  assert.equal(key(), first);
  writeFileSync(join(dir, '.env'), 'VITE_X=22');
  const second = key();
  assert.notEqual(second, first, 'an edited .env');
  writeFileSync(join(dir, '.env.production.local'), 'VITE_X=3');
  const third = key();
  assert.notEqual(third, second, 'a new .env.production.local');
  mkdirSync(join(dir, '.env.d'));
  writeFileSync(join(dir, '.env.d/python'), '');
  assert.equal(key(), third, 'folders that start with a dot are still skipped');

  mkdirSync(join(dir, 'many'));
  for (let i = 0; i < 50_010; i++) writeFileSync(join(dir, 'many', `f${i}`), '');
  writeFileSync(join(dir, 'zz.js'), 'z');
  const big = key();
  writeFileSync(join(dir, 'zz.js'), 'zz');
  assert.notEqual(key(), big, 'an edit after the first 50,000 files');
});

test('the fingerprint follows links to folders once each', () => {
  const dir = folder({ 'src/a.js': 'a', 'shared/b.js': 'b' });
  const outside = folder({ 'c.js': 'c' });
  for (const [to, at] of [[dir, 'src/up'], [dir, 'shared/up'], [join(dir, 'shared'), 'src/shared'], [outside, 'src/outside'], [join(dir, 'gone'), 'src/broken']]) symlinkSync(to!, join(dir, at!));
  const key = () => fingerprint(detectProject(dir), '');
  const first = key();
  utimesSync(join(outside, 'c.js'), 1, 1);
  assert.notEqual(key(), first);

  const second = key();
  unlinkSync(join(dir, 'src/up'));
  symlinkSync(join(dir, 'shared'), join(dir, 'src/up'));
  assert.notEqual(key(), second, 'a link that leads to another folder already read');
});

test('the fingerprint covers tracked files with names that are usually left out', () => {
  const dir = folder({
    '.swcrc': '{}',
    '.vitepress/config.js': '1',
    '.vitepress/dist/index.html': '1',
    '.eslintcache': '1',
    'src/build/a.js': '1',
    'src/ui/coverage/b.js': '1',
    'dist/a.js': '1',
    'dist/.vite/manifest.json': '1',
    'packages/ui/build/c.js': '1',
    '.reports/0.json': '1',
    '.gitignore': '.eslintcache\n',
  });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  const key = () => fingerprint(detectProject(dir), '', new Set([join(dir, '.reports/0.json')]));
  for (const [file, counts] of Object.entries({ '.swcrc': true, '.vitepress/config.js': true, 'src/build/a.js': true, 'src/ui/coverage/b.js': true, '.vitepress/dist/index.html': false, '.eslintcache': false, 'dist/a.js': false, 'dist/.vite/manifest.json': false, 'packages/ui/build/c.js': false, '.reports/0.json': false })) {
    const before = key();
    writeFileSync(join(dir, file), 'edited');
    assert.equal(key() !== before, counts, file);
  }
});

test('a measurement is found again only with the same build settings and public variables', async () => {
  const dir = folder({ 'build.mjs': "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('dist', { recursive: true }); writeFileSync('dist/index.html', (process.argv[2] ?? '') + (process.env.VITE_CACHE_TEST ?? ''));" });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'x');
  const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const page = (m: { site?: string }) => readFileSync(join(m.site!, 'index.html'), 'utf8');
  const run = async (build: string) => {
    const options: MeasureOptions = { brand: STAYFAST, config: { app: { build }, reference: 'fresh', journeys: [], plugins: [{ id: 'none', name: 'None', metrics: [], needs: { build: true } }] } };
    const now = await measureCurrent(dir, options);
    return [page(now), page(await measureCommit(dir, head, options)), now.fromCache];
  };
  try {
    assert.deepEqual(await run('node build.mjs'), ['', '', false]);
    assert.deepEqual(await run('node build.mjs a'), ['a', 'a', false]);
    process.env.VITE_CACHE_TEST = 'b';
    assert.deepEqual(await run('node build.mjs a'), ['ab', 'ab', false]);
    process.env.SOME_TERMINAL_ID = '1';
    assert.deepEqual(await run('node build.mjs a'), ['ab', 'ab', true]);
  } finally {
    delete process.env.VITE_CACHE_TEST;
    delete process.env.SOME_TERMINAL_ID;
  }
  assert.deepEqual(await run('node build.mjs'), ['', '', true], 'going back finds the first pages');
});

test("reports a plugin had the build write don't count as changes, wherever they go", async () => {
  const dir = folder({
    'src/app.txt': 'one',
    'build.mjs': `import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
for (const d of ['dist', 'reports/sonda']) mkdirSync(d, { recursive: true });
writeFileSync('dist/index.html', readFileSync('src/app.txt'));
for (const d of ['reports/sonda', 'src']) writeFileSync(d + '/report_' + readdirSync(d).length + '.json', '{}');`,
  });
  const plugin: MeasurementPlugin = {
    id: 'text',
    name: 'Text',
    metrics: [],
    needs: { build: true },
    outputs: (root) => ['reports/sonda', 'src'].map((d) => join(root, d)).filter((d) => existsSync(d)).flatMap((d) => readdirSync(d).filter((f) => f.startsWith('report_')).map((f) => join(d, f))),
    measure: async (ctx) => ({ values: [], findings: [], notes: [readFileSync(join(ctx.build!.dir!, 'index.html'), 'utf8')] }),
  };
  const options: MeasureOptions = { brand: STAYFAST, config: { app: { build: 'node build.mjs' }, reference: 'fresh', journeys: [], plugins: [plugin] } };
  const check = async () => {
    const m = await measureCurrent(dir, options);
    return [m.results.text!.notes![0], m.fromCache];
  };
  assert.deepEqual([await check(), await check()], [['one', false], ['one', true]]);
  writeFileSync(join(dir, 'src/app.txt'), 'three');
  assert.deepEqual([await check(), await check()], [['three', false], ['three', true]], 'an edit beside the reports');
  writeFileSync(join(dir, 'reports/sonda/notes.md'), 'x');
  assert.deepEqual(await check(), ['three', false], 'only the reports are left out');
});

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** Copies src/app.txt to the built page, so a stale measurement shows as old text. */
const BUILD = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const text = readFileSync('src/app.txt', 'utf8');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.html', text);
`;

function app(options: { files?: Record<string, string>; build?: string; ignore?: string } = {}): string {
  const dir = folder({ 'src/app.txt': 'one', 'build.mjs': options.build ?? BUILD, '.gitignore': `node_modules\ndist\n${options.ignore ?? ''}`, ...options.files });
  git(dir, 'init', '-q');
  commit(dir);
  return dir;
}

function commit(dir: string): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'x');
  return git(dir, 'rev-parse', 'HEAD').stdout.trim();
}

const text: MeasurementPlugin = {
  id: 'text',
  name: 'Text',
  metrics: [],
  needs: { build: true },
  async measure(ctx) {
    writeFileSync(join(ctx.cacheDir, 'text.txt'), 'x');
    return { values: [], findings: [], notes: [readFileSync(join(ctx.build!.dir!, 'index.html'), 'utf8')] };
  },
};

const options = (build: string, dir?: string): MeasureOptions => ({ brand: STAYFAST, config: { app: { build, ...(dir ? { dir } : {}) }, reference: 'fresh', journeys: [], plugins: [text] } });

/** The text that was measured, and whether it took a build. */
async function check(dir: string, o = options('node build.mjs')): Promise<[string, 'built' | 'saved']> {
  const m = await measureCurrent(dir, o);
  return [m.results.text!.notes![0]!, m.fromCache ? 'saved' : 'built'];
}

test('files that every build rewrites outside the usual folders leave the cache alone', async () => {
  const www = "for (const d of ['www', 'www/assets']) mkdirSync(d, { recursive: true }); writeFileSync('www/index.html', text); writeFileSync(`www/assets/${text}.js`, text);";
  const pages = (folder: string) => options('node build.mjs', folder);
  for (const [dir, o] of [
    [app({ build: BUILD + www, ignore: 'www\n' }), pages('www')],
    [app({ build: BUILD + www, ignore: 'www\n' }), pages('www/')],
    [app({ build: `${BUILD}writeFileSync('tsconfig.app.tsbuildinfo', text);`, ignore: '*.tsbuildinfo\n' }), options('node build.mjs')],
  ] as const) {
    for (const text of ['one', 'three']) {
      write(dir, { 'src/app.txt': text });
      assert.deepEqual([await check(dir, o), await check(dir, o)], [[text, 'built'], [text, 'saved']]);
    }
  }
});

test('a folder given as app.dir is source unless git ignores it and not the project', async () => {
  const build = "import { readFileSync, writeFileSync } from 'node:fs'; writeFileSync('src/index.html', readFileSync('src/app.txt'));";
  const dir = app({ build });
  const inside = join(app({ files: { 'apps/web/package.json': '{}', 'apps/web/src/app.txt': 'one', 'apps/web/build.mjs': build }, ignore: 'apps\n' }), 'apps/web');
  for (const d of [dir, inside]) {
    const o = options('node build.mjs', 'src');
    await check(d, o);
    write(d, { 'src/app.txt': 'edited' });
    assert.deepEqual(await check(d, o), ['edited', 'built']);
  }
});

// These gave wrong results in an earlier version that looked measurements up by content.
test('a build that reads a file and then writes it again is measured with what it wrote', async () => {
  const dir = app({ build: BUILD.replace("'dist/index.html', text", "'dist/index.html', readFileSync('src/gen.txt')") + "writeFileSync('src/gen.txt', text);", files: { 'src/gen.txt': 'one' } });
  for (const [before, text] of [['one', 'two'], ['two', 'three']] as const) {
    write(dir, { 'src/app.txt': text });
    assert.deepEqual([await check(dir), await check(dir)], [[before, 'built'], [text, 'built']]);
  }
});

test('a commit is measured from a checkout of its own, without what earlier builds left behind', async () => {
  const dir = app({ build: BUILD.replace("'dist/index.html', text", "`dist/${text}.js`, ''") + "writeFileSync('dist/index.html', readdirSync('dist').filter((f) => f.endsWith('.js')).join());" , files: {} });
  write(dir, { 'build.mjs': readFileSync(join(dir, 'build.mjs'), 'utf8').replace('mkdirSync,', 'mkdirSync, readdirSync,') });
  await check(dir);
  write(dir, { 'src/app.txt': 'two' });
  assert.deepEqual(await check(dir), ['one.js,two.js', 'built']);
  const m = await measureCommit(dir, commit(dir), options('node build.mjs'));
  assert.equal(m.results.text!.notes![0], 'two.js');
});

test('an undone edit is measured again, since something else could have changed meanwhile', async () => {
  const dir = app({ build: BUILD.replace("'dist/index.html', text", "'dist/index.html', text + readFileSync('.data/flags.txt')"), files: { '.data/flags.txt': ' small' }, ignore: '.data\n' });
  assert.deepEqual(await check(dir), ['one small', 'built']);
  write(dir, { 'src/app.txt': 'two' });
  await check(dir);
  write(dir, { 'src/app.txt': 'one', '.data/flags.txt': ' larger' });
  assert.deepEqual(await check(dir), ['one larger', 'built']);
});

test('an edit to a file that the build writes too is measured', async () => {
  const during = join(folder({}), 'during.txt');
  const dir = app({
    build: `import { existsSync } from 'node:fs';\n${BUILD.replace("'dist/index.html', text", "'dist/index.html', text + readFileSync('de.txt')")}writeFileSync('de.txt', readFileSync('de.txt'));
if (existsSync(${JSON.stringify(during)})) writeFileSync('de.txt', readFileSync(${JSON.stringify(during)}));`,
    files: { 'de.txt': ' a' },
  });
  for (const text of ['1', '2']) {
    write(dir, { 'src/app.txt': text });
    await check(dir);
  }
  writeFileSync(during, ' edited');
  write(dir, { 'src/app.txt': '3' });
  assert.deepEqual(await check(dir), ['3 a', 'built']);
  assert.deepEqual(await check(dir), ['3 edited', 'built']);
});

/** An app with two quick plugins and a nightly one, and a list of everything that built or measured it. */
function shared() {
  const log = join(folder({}), 'log.txt');
  const dir = app({ build: `import { appendFileSync } from 'node:fs';\n${BUILD}appendFileSync(${JSON.stringify(log)}, 'build ');` });
  const plugin = (id: string): MeasurementPlugin => ({
    ...text,
    id,
    ...(id === 'night' ? { schedule: 'nightly' as const } : {}),
    async measure(ctx) {
      appendFileSync(log, `${id} `);
      return text.measure!(ctx);
    },
  });
  const plugins = ['size', 'speed', 'night'].map(plugin);
  const o: MeasureOptions = { ...options('node build.mjs'), config: { ...options('node build.mjs').config, plugins } };
  const work = () => {
    const done = existsSync(log) ? readFileSync(log, 'utf8').trim() : '';
    writeFileSync(log, '');
    return done;
  };
  return { dir, work, all: o, quick: { ...o, plugins: plugins.slice(0, 2) }, size: { ...o, plugins: plugins.slice(0, 1) } };
}

test('a command finds what others measured along with its own plugins, and measures no more than those', async () => {
  const { dir, work, all, quick, size } = shared();
  const nightly = { ...all, plugins: all.config.plugins };
  await measureCurrent(dir, size);
  assert.equal(work(), 'build size', 'with nothing saved, only the plugin asked for');
  await measureCurrent(dir, quick);
  assert.equal(work(), 'build size speed', 'a measurement without every plugin asked for is no use');

  write(dir, { 'src/app.txt': 'edited' });
  await measureCurrent(dir, quick);
  work();
  const m = await measureCurrent(dir, size);
  assert.deepEqual([m.fromCache, Object.keys(m.results), Object.keys(m.dirs), m.results.size!.notes], [true, ['size'], ['size'], ['edited']]);

  write(dir, { 'src/app.txt': 'edited again' });
  const head = commit(dir);
  await measureCurrent(dir, nightly);
  assert.equal(work(), 'build size speed night');
  for (const o of [size, quick]) {
    const ids = o.plugins!.map((p) => p.id);
    assert.deepEqual(Object.keys((await measureCurrent(dir, o)).results), ids);
    assert.deepEqual(Object.keys((await measureCommit(dir, head, o)).results), ids);
  }
  assert.equal(work(), '', 'after a nightly check, neither the code nor its commit is built again');
});

test('of two saved measurements the newest is used, and a damaged one from another command is passed over', async () => {
  const { dir, work, quick, size } = shared();
  const cache = cacheDir(dir, STAYFAST);
  const saved = () => readdirSync(cache).filter((f) => f.startsWith('measure-'));
  await measureCurrent(dir, size);
  const [own] = saved();
  utimesSync(join(cache, own!), 1, 1);
  await measureCurrent(dir, { ...quick, noCache: true });
  const wider = saved().find((f) => f !== own)!;
  assert.match((await measureCurrent(dir, size)).dirs.size!, new RegExp(/measure-(\w+)/.exec(wider)![1]!));
  work();

  writeFileSync(join(cache, wider), '{"results":');
  assert.equal((await measureCurrent(dir, size)).fromCache, true);
  unlinkSync(join(cache, own!));
  assert.equal((await measureCurrent(dir, size)).fromCache, false);
  assert.equal(work(), 'build size');
});
