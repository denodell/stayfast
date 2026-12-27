import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findSondaReport, sondaAdapter } from '../src/adapters/sonda.ts';
import { analyze } from '../src/analyze.ts';

// A Vite-style report: index.html loads main, which imports a shared vendor file and lazily loads the editor.
const report = {
  metadata: { version: '0.15.0', integration: 'vite', brotli: true },
  resources: [
    { kind: 'asset', name: 'dist/assets/index.js', type: 'script', uncompressed: 3000, brotli: 1000 },
    { kind: 'asset', name: 'dist/assets/vendor.js', type: 'script', uncompressed: 9000, brotli: 3000 },
    { kind: 'asset', name: 'dist/assets/editor.js', type: 'script', uncompressed: 6000, brotli: 2000 },
    { kind: 'chunk', name: 'src/main.js', type: 'script', uncompressed: 3000, parent: 'dist/assets/index.js' },
    { kind: 'chunk', name: 'node_modules/big/index.js', type: 'script', uncompressed: 9000, parent: 'dist/assets/vendor.js' },
    { kind: 'chunk', name: 'src/editor.js', type: 'script', uncompressed: 1000, parent: 'dist/assets/editor.js' },
    { kind: 'chunk', name: 'node_modules/md/index.js', type: 'script', uncompressed: 5000, parent: 'dist/assets/editor.js' },
  ],
  connections: [
    { kind: 'entrypoint', source: 'dist/assets/index.js', target: 'index.html' },
    { kind: 'entrypoint', source: 'dist/assets/editor.js', target: 'src/editor.js' },
    { kind: 'import', source: 'index.html', target: 'src/main.js' },
    { kind: 'import', source: 'src/main.js', target: 'node_modules/big/index.js' },
    { kind: 'dynamic-import', source: 'src/main.js', target: 'src/editor.js' },
    { kind: 'import', source: 'src/editor.js', target: 'node_modules/md/index.js' },
  ],
};

function project() {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  writeFileSync(join(root, 'report.json'), JSON.stringify(report));
  return root;
}

test('the Sonda adapter reads pages, files and lazy imports from a report', () => {
  const root = project();
  const map = sondaAdapter(root, join(root, 'report.json'));
  assert.equal(map.bundler, 'vite');
  assert.deepEqual(map.entries.map((e) => [e.name, e.initialChunks.sort()]), [['/', ['dist/assets/index.js', 'dist/assets/vendor.js']]]);
  assert.ok(map.imports.some((e) => e.from === 'src/main.js' && e.to === 'src/editor.js' && e.dynamic));
  const vendor = map.chunks.find((c) => c.file === 'dist/assets/vendor.js')!;
  assert.equal(vendor.compressedBytes, 3000);
  assert.equal(vendor.moduleBytes['node_modules/big/index.js'], 9000);
});

test('a page made from a Sonda report counts only what loads up front', () => {
  const root = project();
  const result = analyze(sondaAdapter(root, join(root, 'report.json')));
  assert.deepEqual(result.pages, [{ name: '/', compressedBytes: 4000, rawBytes: 12000 }]);
});

test('findSondaReport picks the client report when Next.js writes one per environment', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  for (const f of ['sonda_nodejs_0.json', 'sonda_client_0.json', 'sonda_edge_0.json']) writeFileSync(join(root, f), '{}');
  assert.match(findSondaReport(root, '.')!, /sonda_client_0\.json$/);
  assert.equal(findSondaReport(root, 'missing'), undefined);
});

test('a report from a Sonda version with known bugs is turned down', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  const read = (version?: string) => {
    writeFileSync(join(root, 'r.json'), JSON.stringify({ ...report, metadata: { ...report.metadata, version } }));
    return () => sondaAdapter(root, join(root, 'r.json'));
  };
  assert.throws(read('0.14.0'), /needs Sonda 0\.15\.0 or later, and this report was made with 0\.14\.0/);
  assert.throws(read(undefined), /made with an older version/);
  for (const version of ['0.15.0', '0.16.2', '1.0.0']) assert.doesNotThrow(read(version));
});

test('a package imported by the entry file itself is found when the entry is a script', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  const webpack = {
    metadata: { version: '0.15.0', integration: 'webpack' },
    resources: [
      { kind: 'asset', name: 'dist/main.js', type: 'script', uncompressed: 60_000, brotli: 20_000 },
      { kind: 'chunk', name: 'src/index.js', type: 'script', uncompressed: 1000, parent: 'dist/main.js' },
      { kind: 'chunk', name: 'node_modules/big/index.js', type: 'script', uncompressed: 59_000, parent: 'dist/main.js' },
    ],
    connections: [
      { kind: 'entrypoint', source: 'dist/main.js', target: 'src/index.js' },
      { kind: 'import', source: 'src/index.js', target: 'node_modules/big/index.js' },
    ],
  };
  writeFileSync(join(root, 'report.json'), JSON.stringify(webpack));
  const { findings } = analyze(sondaAdapter(root, join(root, 'report.json')));
  assert.deepEqual(findings.map((f) => f.key), ['eager-package:node_modules/big']);
  assert.match(findings[0]!.detail, /src\/index\.js imports it normally/);
});
