import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import zlib from 'node:zlib';
import { measureCommit, measureCurrent, type MeasureOptions } from 'stayfast';
import { sondaAdapter } from '../src/adapters/sonda.ts';
import { brotliOptions } from '../src/adapters/shared.ts';
import { SizeStore } from '../src/adapters/sizes.ts';
import { bloatless, loadMap } from '../src/plugin.ts';
import { BLOATLESS } from '../src/preset.ts';

/** A built app: index.html loads main.js and a vendor file up front, and any extra files, and the rest are lazy. */
function app({ lazyFiles = 1, extraFiles = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sizes-'));
  mkdirSync(join(root, 'dist'));
  mkdirSync(join(root, '.sonda'));
  const image = `data:image/png;base64,${randomBytes(3000).toString('base64')}`;
  const files: Record<string, string> = {
    main: `${'console.log("main");'.repeat(200)}`,
    vendor: `export const logo = "${image}";${'let v = 1;'.repeat(500)}`,
  };
  for (let i = 0; i < extraFiles; i++) files[`extra${i}`] = `${'let e = 1;'.repeat(100)}// ${i}`;
  for (let i = 0; i < lazyFiles; i++) files[`lazy${i}`] = `export const icon = "${image}";// ${i}`;
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, `dist/${name}.js`), text);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', devDependencies: { sonda: '0.15.0' } }));
  const report = {
    metadata: { version: '0.15.0', integration: 'vite' },
    resources: Object.entries(files).flatMap(([name, text]) => [
      { kind: 'asset', name: `dist/${name}.js`, type: 'script', uncompressed: text.length },
      { kind: 'chunk', name: `src/${name}.js`, type: 'script', uncompressed: text.length, parent: `dist/${name}.js` },
    ]),
    connections: [
      { kind: 'entrypoint', source: 'dist/main.js', target: 'index.html' },
      { kind: 'import', source: 'index.html', target: 'src/main.js' },
      { kind: 'import', source: 'src/main.js', target: 'src/vendor.js' },
      ...Object.keys(files).filter((f) => f.startsWith('extra')).map((f) => ({ kind: 'import', source: 'src/main.js', target: `src/${f}.js` })),
      ...Object.keys(files).filter((f) => f.startsWith('lazy')).map((f) => ({ kind: 'dynamic-import', source: 'src/main.js', target: `src/${f}.js` })),
    ],
  };
  writeFileSync(join(root, '.sonda/sonda_0.json'), JSON.stringify(report));
  return root;
}

/** Everything brotli is asked to compress while a test runs. */
function compressions(t: TestContext): string[] {
  const seen: string[] = [];
  const { brotliCompressSync, brotliCompress } = zlib;
  mock.method(zlib, 'brotliCompressSync', (data: Buffer, options: object) => (seen.push(data.toString()), brotliCompressSync(data, options)));
  mock.method(zlib, 'brotliCompress', (data: Buffer, options: object, done: (err: Error | null, out: Buffer) => void) => (seen.push(data.toString()), brotliCompress(data, options, done)));
  syncBuiltinESMExports();
  t.after(() => (mock.restoreAll(), syncBuiltinESMExports()));
  return seen;
}

const plugin = bloatless();
async function measure(root: string, extra: object = {}) {
  const cacheDir = mkdtempSync(join(root, 'artifacts-'));
  const result = await plugin.measure!({ root, version: { role: 'candidate' }, journeys: [], runs: 1, cacheDir, status: () => {}, ...extra });
  return { result, map: loadMap(cacheDir)! };
}

test('a check only compresses the files on first load, however many lazy ones there are', async (t) => {
  const root = app({ lazyFiles: 40 });
  const seen = compressions(t);
  const { map } = await measure(root);
  assert.equal(map.chunks.length, 42);
  assert.equal(seen.length, 3, 'main, vendor and the image inlined in vendor');
  assert.ok(!seen.some((s) => s.includes('icon')));
});

test('a check reports the sizes sondaAdapter does, and marks the files it left out', async () => {
  const root = app();
  const all = sondaAdapter(root, join(root, '.sonda/sonda_0.json'));
  const { result, map } = await measure(root);
  const [main, vendor, lazy] = all.chunks;
  assert.deepEqual(map.chunks.slice(0, 2), [main, vendor]);
  assert.deepEqual(result.values.map((v) => v.samples), [[main!.compressedBytes + vendor!.compressedBytes]]);
  assert.deepEqual({ ...map, chunks: [] }, { ...all, chunks: [] });

  // Brotli, quality 11, with the file's size as a hint. The number is the one a server's own brotli would give.
  const text = readFileSync(join(root, 'dist/vendor.js'));
  const { BROTLI_PARAM_QUALITY: quality, BROTLI_PARAM_SIZE_HINT: hint } = zlib.constants;
  assert.equal(vendor!.compressedBytes, zlib.brotliCompressSync(text, { params: { [quality]: 11, [hint]: text.length } }).length);
  assert.equal(vendor!.inlineData!.length, 1);

  const { unmeasured, ...rest } = map.chunks[2]!;
  assert.equal(unmeasured, true);
  assert.deepEqual(rest, { file: 'dist/lazy0.js', moduleBytes: lazy!.moduleBytes, rawBytes: lazy!.rawBytes, compressedBytes: lazy!.rawBytes });
  assert.ok(lazy!.inlineData && lazy!.compressedBytes < lazy!.rawBytes, 'sondaAdapter still measures every file');
  assert.ok(!all.chunks.some((c) => c.unmeasured));
});

test('files are compressed off the main thread, a few at a time', async (t) => {
  const root = app({ extraFiles: 30 });
  const { brotliCompress } = zlib;
  let running = 0;
  let most = 0;
  const onMainThread = mock.method(zlib, 'brotliCompressSync');
  const offThread = mock.method(zlib, 'brotliCompress', (data: Buffer, options: object, done: (err: Error | null, out: Buffer) => void) => {
    most = Math.max(most, ++running);
    brotliCompress(data, options, (err, out) => (running--, done(err, out)));
  });
  syncBuiltinESMExports();
  t.after(() => (mock.restoreAll(), syncBuiltinESMExports()));
  await measure(root);
  assert.equal(onMainThread.mock.callCount(), 0);
  assert.equal(offThread.mock.callCount(), 33);
  // Four files, one of them with an image inlined.
  assert.ok(most <= 5, `${most} at once`);
  if (availableParallelism() > 1) assert.ok(most > 1);
});

test('a file that can\'t be compressed fails the check', async (t) => {
  const root = app();
  mock.method(zlib, 'brotliCompress', (_data: Buffer, _options: object, done: (err: Error) => void) => done(new Error('out of memory')));
  syncBuiltinESMExports();
  t.after(() => (mock.restoreAll(), syncBuiltinESMExports()));
  await assert.rejects(measure(root), /out of memory/);
});

test('the next check only compresses files that changed, and --no-cache compresses them all', async (t) => {
  const root = app();
  const sharedDir = join(root, 'shared');
  const seen = compressions(t);
  const first = await measure(root, { sharedDir });
  assert.equal(seen.length, 3);

  const again = await measure(root, { sharedDir });
  assert.equal(seen.length, 3, 'nothing changed, so nothing was compressed');
  assert.deepEqual(again.map.chunks, first.map.chunks);

  const main = join(root, 'dist/main.js');
  writeFileSync(main, readFileSync(main, 'utf8') + 'alert(1);');
  const edited = await measure(root, { sharedDir });
  assert.equal(seen.length, 4);
  assert.match(seen[3]!, /alert\(1\)/);
  assert.deepEqual(edited.map.chunks.slice(0, 2), sondaAdapter(root, join(root, '.sonda/sonda_0.json')).chunks.slice(0, 2));
});

test('--no-cache replaces a saved size that was wrong', async () => {
  const root = app();
  const sharedDir = join(root, 'shared');
  const right = (await measure(root, { sharedDir })).result.values;
  const file = join(sharedDir, readdirSync(sharedDir)[0]!);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/,\d+\]/g, ',7]'));
  assert.deepEqual((await measure(root, { sharedDir })).result.values[0]!.samples, [14], 'saved sizes are used');
  assert.deepEqual((await measure(root, { sharedDir, fresh: true })).result.values, right);
  assert.deepEqual((await measure(root, { sharedDir })).result.values, right);
});

test('damaged saved sizes are measured again and replaced', async (t) => {
  const root = app();
  const sharedDir = join(root, 'shared');
  const right = (await measure(root, { sharedDir })).map.chunks;
  const file = join(sharedDir, readdirSync(sharedDir)[0]!);
  const good = readFileSync(file, 'utf8');
  const seen = compressions(t);
  for (const bad of ['', good.slice(0, -20), '\0'.repeat(200), 'null', '{"a":1}', '[1,null,["x"]]', good.replace(/,\d+\]/g, ',"9"]'), good.replace(/,\d+\]/g, ',-1]')]) {
    writeFileSync(file, bad);
    seen.length = 0;
    assert.deepEqual((await measure(root, { sharedDir })).map.chunks, right);
    assert.equal(seen.length, 3, `measured again after ${JSON.stringify(bad.slice(0, 20))}`);
    assert.equal(new Map(JSON.parse(readFileSync(file, 'utf8'))).size >= 3, true);
  }
});

test('sizes are kept apart by settings, and the ones used longest ago are dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-store-'));
  const file = join(dir, 'brotli-sizes.json');
  const data = Buffer.from('let a = 1;'.repeat(50));
  const old = Array.from({ length: 10_000 }, (_, i) => [`old${i}`, 1]);
  writeFileSync(file, JSON.stringify(old));
  const store = new SizeStore(dir);
  await store.of(data, brotliOptions());
  await store.of(data, brotliOptions(data.length));
  // Another run saves in the meantime.
  writeFileSync(file, JSON.stringify([...old.slice(1), ['other', 5]]));
  store.save();
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.length, 10_000);
  assert.deepEqual(saved[0], ['old3', 1]);
  assert.deepEqual(saved.at(-3), ['other', 5]);
});

test('a folder that can\'t be written to changes nothing, and files from killed runs are cleaned up', async () => {
  const root = app();
  const { values } = (await measure(root)).result;
  const notAFolder = join(root, 'a-file');
  writeFileSync(notAFolder, '');
  assert.deepEqual((await measure(root, { sharedDir: notAFolder })).result.values, values);

  const sharedDir = join(root, 'shared');
  mkdirSync(sharedDir);
  for (const name of ['old.tmp', 'new.tmp']) writeFileSync(join(sharedDir, name), '[["half');
  const twoHoursAgo = Date.now() / 1000 - 7200;
  utimesSync(join(sharedDir, 'old.tmp'), twoHoursAgo, twoHoursAgo);
  assert.deepEqual((await measure(root, { sharedDir })).result.values, values);
  assert.deepEqual(readdirSync(sharedDir).sort(), ['brotli-sizes.json', 'new.tmp']);
});

test('the second build in verify only compresses what the change touched', async (t) => {
  const root = app();
  // The build copies its files from source, and writes the same report each time.
  const build = "const fs = require('fs'); fs.cpSync('src', 'dist', { recursive: true }); fs.cpSync('report', '.sonda', { recursive: true, preserveTimestamps: false });";
  renameSync(join(root, 'dist'), join(root, 'src'));
  renameSync(join(root, '.sonda'), join(root, 'report'));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'build.cjs'), build);
  writeFileSync(join(root, '.gitignore'), 'node_modules\ndist\n.sonda\n');
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' }).stdout.trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'first');
  writeFileSync(join(root, 'src/main.js'), 'alert(1);'.repeat(100));

  const seen = compressions(t);
  const options: MeasureOptions = { brand: BLOATLESS, config: { app: { build: 'node build.cjs' }, reference: 'fresh', journeys: [], plugins: [plugin] } };
  const before = await measureCommit(root, git('rev-parse', 'HEAD'), options);
  assert.equal(seen.length, 3);
  const after = await measureCurrent(root, options);
  assert.equal(seen.length, 4, 'only main.js changed');
  assert.notDeepEqual(after.results.bundle!.values, before.results.bundle!.values);

  const again = await measureCurrent(root, { ...options, noCache: true });
  assert.equal(seen.length, 7, '--no-cache compresses everything on first load');
  assert.deepEqual(again.results.bundle!.values, after.results.bundle!.values);
});
