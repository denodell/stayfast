import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import type { MeasurementPlugin } from '../src/contract.ts';
import { detectProject } from '../src/project.ts';
import { fingerprint, measureCommit, measureCurrent, type MeasureOptions } from '../src/versions.ts';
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
