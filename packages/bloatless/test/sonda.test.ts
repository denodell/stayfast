import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { findSondaReport, sondaAdapter, sondaReports } from '../src/adapters/sonda.ts';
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

// The browser loads the editor lazily, and the server imports it normally.
const browser = {
  resources: [
    { kind: 'asset', name: 'dist/client/assets/index.js', type: 'script', uncompressed: 3000, brotli: 1000 },
    { kind: 'asset', name: 'dist/client/assets/editor.js', type: 'script', uncompressed: 6000, brotli: 2000 },
    { kind: 'chunk', name: 'src/main.js', type: 'script', uncompressed: 3000, parent: 'dist/client/assets/index.js' },
    { kind: 'chunk', name: 'src/editor.js', type: 'script', uncompressed: 6000, parent: 'dist/client/assets/editor.js' },
  ],
  connections: [
    { kind: 'entrypoint', source: 'dist/client/assets/index.js', target: 'index.html' },
    { kind: 'import', source: 'index.html', target: 'src/main.js' },
    { kind: 'dynamic-import', source: 'src/main.js', target: 'src/editor.js' },
  ],
};
const onServer = (folder: string) => ({
  resources: [
    { kind: 'asset', name: `${folder}/entry.js`, type: 'script', uncompressed: 90_000, brotli: 30_000 },
    { kind: 'chunk', name: 'src/server.js', type: 'script', uncompressed: 81_000, parent: `${folder}/entry.js` },
    { kind: 'chunk', name: 'src/main.js', type: 'script', uncompressed: 3000, parent: `${folder}/entry.js` },
    { kind: 'chunk', name: 'src/editor.js', type: 'script', uncompressed: 6000, parent: `${folder}/entry.js` },
  ],
  connections: [
    { kind: 'entrypoint', source: `${folder}/entry.js`, target: 'src/server.js' },
    { kind: 'import', source: 'src/server.js', target: 'src/main.js' },
    { kind: 'import', source: 'src/server.js', target: 'src/editor.js' },
  ],
});
const metadata = { version: '0.15.0', integration: 'vite' };
const merged = (...parts: { resources: object[]; connections: object[] }[]) =>
  JSON.stringify({ metadata, resources: parts.flatMap((p) => p.resources), connections: parts.flatMap((p) => p.connections) });

test('server code in the same report as the browser build is left out', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-ssr-'));
  const read = (...parts: Parameters<typeof merged>) => {
    writeFileSync(join(root, 'report.json'), merged(...parts));
    return sondaAdapter(root, join(root, 'report.json'));
  };
  const map = read(browser, onServer('dist/server'));
  assert.deepEqual(analyze(map).pages, [{ name: '/', compressedBytes: 1000, rawBytes: 3000 }]);
  assert.deepEqual(analyze(map).findings, []);
  assert.ok(!map.modules.some((m) => m.id === 'src/server.js'));
  assert.deepEqual(map.notes, ['Left out dist/server, which looks like server code.']);
  assert.deepEqual(read(browser).notes, []);

  // With the built page on disk, a server folder can have any name.
  mkdirSync(join(root, 'dist/client'), { recursive: true });
  writeFileSync(join(root, 'dist/client/index.html'), '');
  const both = read(browser, onServer('dist/my_worker'), onServer('dist/jobs'));
  assert.deepEqual(both.entries.map((e) => e.name), ['/']);
  assert.deepEqual(both.notes, ['Left out dist/jobs and dist/my_worker, which look like server code.']);
});

test('a folder called server is measured when the browser build is in it', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-ssr-'));
  const inside = JSON.parse(merged(browser).replaceAll('dist/client/', 'server/public/'));
  writeFileSync(join(root, 'report.json'), JSON.stringify(inside));
  const map = sondaAdapter(root, join(root, 'report.json'));
  assert.equal(map.chunks.length, 2);
  assert.deepEqual(map.notes, []);
});

test('findSondaReport skips the server report when neither name says which is which', () => {
  // A project folder with "client" in its name says nothing about the reports inside it.
  const root = join(mkdtempSync(join(tmpdir(), 'bloatless-ssr-')), 'client');
  mkdirSync(root);
  const write = (name: string, content: string, at: number) => {
    writeFileSync(join(root, name), content);
    utimesSync(join(root, name), at, at);
  };
  write('sonda_0.json', merged(browser), 1000);
  write('sonda_1.json', merged(onServer('dist/server')), 2000);
  assert.match(findSondaReport(root, '.')!, /sonda_0\.json$/);
  write('sonda_2.json', merged(browser), 3000);
  assert.match(findSondaReport(root, '.')!, /sonda_2\.json$/);
  write('other.json', 'not json', 4000);
  assert.match(findSondaReport(root, '.')!, /sonda_2\.json$/);
});

test('a package that ships its own source maps is credited with its original files', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  const esbuild = {
    metadata: { version: '0.15.0', integration: 'esbuild' },
    resources: [
      { kind: 'asset', name: 'dist/main.js', type: 'script', uncompressed: 60_000, brotli: 20_000 },
      { kind: 'chunk', name: 'src/index.js', type: 'script', uncompressed: 1000, parent: 'dist/main.js' },
      { kind: 'chunk', name: 'node_modules/big/src/a.ts', type: 'script', uncompressed: 40_000, parent: 'dist/main.js' },
      { kind: 'chunk', name: 'node_modules/big/src/shared.ts', type: 'script', uncompressed: 19_000, parent: 'dist/main.js' },
    ],
    connections: [
      { kind: 'entrypoint', source: 'dist/main.js', target: 'src/index.js' },
      { kind: 'import', source: 'src/index.js', target: 'node_modules/big/dist/index.js' },
      { kind: 'import', source: 'node_modules/big/dist/index.js', target: 'node_modules/big/dist/extra.js' },
      { kind: 'sourcemap', source: 'node_modules/big/dist/index.js', target: 'node_modules/big/src/a.ts' },
      { kind: 'sourcemap', source: 'node_modules/big/dist/index.js', target: 'node_modules/big/src/shared.ts' },
      { kind: 'sourcemap', source: 'node_modules/big/dist/extra.js', target: 'node_modules/big/src/shared.ts' },
    ],
  };
  writeFileSync(join(root, 'report.json'), JSON.stringify(esbuild));
  const map = sondaAdapter(root, join(root, 'report.json'));
  assert.deepEqual(map.chunks[0]!.moduleBytes, {
    'src/index.js': 1000,
    'node_modules/big/dist/index.js': 49_500,
    'node_modules/big/dist/extra.js': 9500,
  });
  assert.deepEqual(analyze(map).findings.map((f) => f.key), ['eager-package:node_modules/big']);
});

test('sondaReports lists the reports in a folder and nothing else', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-reports-'));
  const report = JSON.stringify({ metadata: { version: '0.15.0', generatedAt: '2026-01-01', integration: 'vite' }, resources: [], connections: [] }, null, 2);
  mkdirSync(join(root, 'reports'));
  for (const [f, text] of [['reports/sonda_0.json', report], ['reports/sonda_1.json', report], ['reports/data.json', '{"metadata":{"version":1}}'], ['reports/empty.json', ''], ['package.json', '{"name":"app"}'], ['stats.json', report]]) writeFileSync(join(root, f!), text!);
  mkdirSync(join(root, 'reports/folder.json'));
  symlinkSync('gone', join(root, 'reports/broken.json'));
  const list = (path: string) => sondaReports(root, path).filter((f) => f.endsWith('.json')).map((f) => relative(root, f)).sort();
  assert.deepEqual(list('reports'), ['reports/sonda_0.json', 'reports/sonda_1.json']);
  assert.ok(sondaReports(root, 'reports').includes(join(root, 'reports/sonda_0.html')));
  assert.deepEqual(list('.'), ['stats.json']);
  assert.deepEqual(list('stats.json'), ['stats.json']);
  assert.deepEqual(list('package.json'), []);
  assert.deepEqual(list('missing'), []);
});

test('a check after a check comes from the cache when Sonda writes its reports to a folder of source', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-reports-'));
  const report = { metadata: { version: '0.15.0', integration: 'vite' }, resources: [{ kind: 'asset', name: 'dist/a.js', type: 'script', uncompressed: 9 }], connections: [{ kind: 'entrypoint', source: 'dist/a.js', target: 'index.html' }] };
  const build = `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
mkdirSync('dist', { recursive: true }); mkdirSync('reports/sonda', { recursive: true });
writeFileSync('dist/index.html', '<script src=a.js></script>'); writeFileSync('dist/a.js', readFileSync('src/a.js'));
let i = 0; while (existsSync('reports/sonda/sonda_' + i + '.json')) i++;
for (const type of ['json', 'html']) writeFileSync('reports/sonda/sonda_' + i + '.' + type, ${JSON.stringify(JSON.stringify(report))});`;
  mkdirSync(join(root, 'src'));
  const files: Record<string, string> = { 'package.json': JSON.stringify({ name: 'app', type: 'module', scripts: { build: 'node build.mjs' }, devDependencies: { sonda: '0.15.0' }, bloatless: { sonda: 'reports/sonda' } }), 'build.mjs': build, 'src/a.js': 'let a = 1', 'index.html': '', '.gitignore': 'node_modules\ndist\n' };
  for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x']]) spawnSync('git', args, { cwd: root });
  const check = () => {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/cli.ts'), '--json', root], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout).fromCache;
  };
  assert.deepEqual([check(), check(), check()], [false, true, true]);
  writeFileSync(join(root, 'src/a.js'), 'let a = 22');
  assert.deepEqual([check(), check()], [false, true]);
  assert.equal(readdirSync(join(root, 'reports/sonda')).length, 4, 'two builds, each with two files');
});
