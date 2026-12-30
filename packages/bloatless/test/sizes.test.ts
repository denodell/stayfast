import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import zlib from 'node:zlib';
import { sondaAdapter } from '../src/adapters/sonda.ts';
import { bloatless, loadMap } from '../src/plugin.ts';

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
