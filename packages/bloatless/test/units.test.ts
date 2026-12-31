import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { detectProject } from 'stayfast';
import { findInlineData, isFile, normalizeId, packageFor, pageNameFromHtml } from '../src/adapters/shared.ts';
import { analyze } from '../src/analyze.ts';
import { explain, findFinding } from '../src/explain.ts';
import { list } from '../src/format.ts';
import { BuildGraph } from '../src/graph.ts';
import { bloatless, loadMap, setupHelp } from '../src/plugin.ts';
import { preset } from '../src/preset.ts';
import { makeMap, pkg } from './helpers.ts';

function project(pkgJson: object): string {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-unit-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkgJson));
  return dir;
}

test('module ids from any bundler become paths relative to the project', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-ids-'));
  assert.equal(normalizeId('\0./src/a.js?commonjs-proxy', root), 'src/a.js');
  assert.equal(normalizeId(`file://${root}/src/b.ts`, root), 'src/b.ts');
  assert.equal(normalizeId(join(root, 'src/c.ts'), root), 'src/c.ts');

  // A symlinked node_modules, as in the worktree verify builds in, maps back to node_modules.
  const real = mkdtempSync(join(tmpdir(), 'bloatless-real-'));
  const linked = mkdtempSync(join(tmpdir(), 'bloatless-linked-'));
  symlinkSync(real, join(linked, 'node_modules'), 'dir');
  assert.equal(normalizeId(join(real, 'react/index.js'), linked), 'node_modules/react/index.js');
});

test('packageFor reads the name and version, and copes with scopes and broken package.json files', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-pkgs-'));
  mkdirSync(join(root, 'node_modules/@scope/lib'), { recursive: true });
  writeFileSync(join(root, 'node_modules/@scope/lib/package.json'), JSON.stringify({ name: '@scope/lib', version: '2.1.0' }));
  mkdirSync(join(root, 'node_modules/broken'), { recursive: true });
  writeFileSync(join(root, 'node_modules/broken/package.json'), '{ not json');
  assert.deepEqual(packageFor('node_modules/@scope/lib/dist/index.js', root), { name: '@scope/lib', version: '2.1.0', dir: 'node_modules/@scope/lib' });
  assert.deepEqual(packageFor('node_modules/broken/index.js', root), { name: 'broken', version: 'unknown', dir: 'node_modules/broken' });
  assert.equal(packageFor('node_modules/missing/index.js', root)!.version, 'unknown');
  assert.equal(packageFor('src/app.js', root), undefined);
  assert.equal(packageFor('node_modules/', root), undefined);
});

test('pages are named after their HTML files, and inline data is measured', () => {
  assert.equal(pageNameFromHtml('index.html'), '/');
  assert.equal(pageNameFromHtml('/about/index.html'), '/about/');
  assert.equal(pageNameFromHtml('pricing.html'), '/pricing');
  assert.equal(pageNameFromHtml('app'), '/app');
  const [found] = findInlineData(`const img = "data:image/png;base64,${'A'.repeat(2000)}";`);
  assert.equal(found!.mime, 'image/png');
  assert.ok(found!.compressedBytes < found!.rawBytes);
  assert.deepEqual(findInlineData('data:image/png;base64,AAAA'), [], 'small inline data is ignored');
  assert.equal(isFile('/no/such/file'), false);
  assert.equal(list(['a', 'b', 'c', 'd', 'e']), 'a, b, c and 2 more');
  assert.equal(list([]), '');
});

test('explain names the files, follows barrel files, and finds findings by number, key or package', () => {
  const chart = pkg('chart.js');
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'src/utils/index.js': 10, 'src/utils/chart.js': 100, 'node_modules/chart.js/dist/chart.js': 50_000 },
    packages: { 'node_modules/chart.js/dist/chart.js': chart },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/utils/index.js'],
      ['src/utils/index.js', 'src/utils/chart.js'],
      ['src/utils/chart.js', 'node_modules/chart.js/dist/chart.js'],
    ],
  });
  const report = analyze(map);
  const x = explain(map, report, 'chart.js')!;
  assert.equal(x.number, 1);
  assert.deepEqual(x.importers, ['src/utils/chart.js']);
  assert.match(x.steps[0]!, /^Open src\/utils\/chart\.js and work out when the code that uses chart\.js first runs\./);
  assert.match(x.steps[2]!, /The import chain goes through src\/utils\/index\.js\. If that's a barrel file that re-exports src\/utils\/chart\.js/);
  assert.match(x.steps.at(-1)!, /^Run bloatless verify/);
  assert.equal(findFinding(report, 1)!.finding.package, 'chart.js');
  assert.equal(findFinding(report, report.findings[0]!.key)!.number, 1);
  assert.equal(findFinding(report, '5'), undefined);
  assert.equal(findFinding(report, 'nope'), undefined);
  assert.equal(explain(map, report, 'nope'), undefined);
});

test('explain for a defeated lazy load names the normal import to change', () => {
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'src/settings.js': 100, 'src/editor.js': 9_000 },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/editor.js', true],
      ['src/main.js', 'src/settings.js'],
      ['src/settings.js', 'src/editor.js'],
    ],
  });
  const x = explain(map, analyze(map), 1)!;
  assert.equal(x.finding.kind, 'defeated-lazy');
  assert.deepEqual(x.importers, ['src/settings.js']);
  assert.equal(x.steps[0], 'Find the normal import of src/editor.js in src/settings.js.');
});

test('the plugin explains nothing without a saved module map, and only with Sonda installed', async () => {
  const dir = project({ name: 'app' });
  const plugin = bloatless();
  const finding = { id: 'x', title: 'x', subject: { kind: 'page' as const, key: '/', label: '/' }, source: 'lab' as const, summary: '' };
  assert.equal(await plugin.explain!(finding, { root: dir, version: { role: 'candidate' }, journeys: [], runs: 1, cacheDir: dir, status: () => {} }), undefined);
  assert.throws(() => plugin.preflight!(dir), /Install it with "npm add -D sonda"/);
  assert.doesNotThrow(() => bloatless({ sonda: 'reports' }).preflight!(dir));
});

/** Measure an app with two findings: chart.js on first load, and an editor whose lazy load is undone. */
async function measured() {
  const root = project({ name: 'app', devDependencies: { sonda: '0.15.0' } });
  const sizes: Record<string, number> = { 'src/main.js': 1000, 'src/settings.js': 1000, 'src/editor.js': 30_000, 'node_modules/chart.js/index.js': 60_000 };
  const imports = [
    ['index.html', 'src/main.js'],
    ['src/main.js', 'src/settings.js'],
    ['src/settings.js', 'src/editor.js'],
    ['src/main.js', 'node_modules/chart.js/index.js'],
  ];
  const sonda = {
    metadata: { version: '0.15.0', integration: 'vite' },
    resources: [
      { kind: 'asset', name: 'dist/main.js', type: 'script', uncompressed: 92_000, brotli: 46_000 },
      ...Object.entries(sizes).map(([name, uncompressed]) => ({ kind: 'chunk', name, type: 'script', uncompressed, parent: 'dist/main.js' })),
    ],
    connections: [
      { kind: 'entrypoint', source: 'dist/main.js', target: 'index.html' },
      ...imports.map(([source, target]) => ({ kind: 'import', source, target })),
      { kind: 'dynamic-import', source: 'src/main.js', target: 'src/editor.js' },
    ],
  };
  mkdirSync(join(root, '.sonda'));
  writeFileSync(join(root, '.sonda/sonda_0.json'), JSON.stringify(sonda));
  const cacheDir = mkdtempSync(join(tmpdir(), 'bloatless-saved-'));
  const ctx = { root, version: { role: 'candidate' as const }, journeys: [], runs: 1, cacheDir, status: () => {} };
  const plugin = bloatless();
  const { findings } = await plugin.measure!(ctx);
  return { plugin, ctx, findings: findings!, report: join(cacheDir, 'report.json') };
}

test('explain reads the report measure saved, and analyzes the map only when it has to', async () => {
  const { plugin, ctx, findings, report } = await measured();
  assert.equal(findings.length, 2);
  const explainAll = () => Promise.all(findings.map((f) => plugin.explain!(f, ctx)));
  // Both analyze and why walk the app's one page: why once for each finding, and analyze only if it runs.
  const page = mock.method(BuildGraph.prototype, 'page');
  try {
    const briefs = await explainAll();
    assert.equal(page.mock.callCount(), 2, 'explain analyzed the map again');
    assert.deepEqual(briefs.map((b) => b!.title), findings.map((f) => f.title));
    rmSync(report);
    assert.deepEqual(await explainAll(), briefs);
    assert.equal(page.mock.callCount(), 2 + 4);
  } finally {
    page.mock.restore();
  }
});

test('explain gives the same answer when the saved report is damaged or from another map or version', async () => {
  const { plugin, ctx, findings, report } = await measured();
  const expected = await plugin.explain!(findings[1]!, ctx);
  const text = readFileSync(report, 'utf8');
  const saved = JSON.parse(text);
  // A report with no findings would make explain find nothing, so it shows if one of these is used.
  const wrong = { ...saved.report, findings: [] };
  const cases: Record<string, string> = {
    empty: '',
    'half-written': text.slice(0, text.length / 2),
    'not an object': 'null',
    'no report': JSON.stringify({ map: saved.map }),
    'another map': JSON.stringify({ map: 'other', report: wrong }),
    'another version': JSON.stringify({ map: saved.map, report: { ...wrong, bloatless: '0.0.1' } }),
  };
  for (const [name, content] of Object.entries(cases)) {
    writeFileSync(report, content);
    assert.deepEqual(await plugin.explain!(findings[1]!, ctx), expected, name);
  }
});

test('a saved report finds the same findings by number, id and package name', async () => {
  const { ctx, findings, report } = await measured();
  const map = loadMap(ctx.cacheDir)!;
  const fresh = analyze(map);
  const saved = JSON.parse(readFileSync(report, 'utf8')).report;
  for (const ref of [1, 2, '2', 3, 'chart.js', 'nope', ...findings.map((f) => f.id)]) {
    // JSON drops keys that are undefined, so compare both sides as JSON.
    assert.equal(JSON.stringify(explain(map, saved, ref)), JSON.stringify(explain(map, fresh, ref)), String(ref));
  }
  assert.equal(findFinding(saved, 'chart.js')!.finding.package, 'chart.js');
});

test('setup help names the steps for each framework', () => {
  const help = (deps: Record<string, string>, installed = false) => setupHelp(detectProject(project({ dependencies: deps })), installed);
  assert.match(help({ next: '16' }), /sonda\/next.*next build --webpack/);
  assert.match(help({ astro: '5' }), /sonda\/astro/);
  assert.match(help({ '@angular/core': '21' }), /outputPath .*sonda-angular/);
  assert.match(help({ '@sveltejs/kit': '2' }), /sonda\/sveltekit/);
  assert.match(help({ vite: '7' }), /add Sonda's plugin for your bundler/);
  assert.match(help({}, true), /^Check that Sonda is set up/);
});

test('the preset reads budgets, journeys, the build and the Sonda folder from package.json', () => {
  const config = preset(
    detectProject(
      project({
        bloatless: { budgets: { '/': '150 KB', '*': 200_000 }, build: 'vite build', dir: 'out', sonda: 'reports', journeys: [{ name: 'Open', steps: [{ action: 'click', selector: '#a' }] }] },
      }),
    ),
  );
  assert.deepEqual(config.app, { build: 'vite build', dir: 'out' });
  assert.equal(config.journeys!.length, 1);
  assert.deepEqual(config.plugins![0]!.budgets, [
    { metric: 'firstLoad', subject: '/', max: 150_000 },
    { metric: 'firstLoad', subject: '*', max: 200_000 },
  ]);
  assert.deepEqual(preset(detectProject(project({ bloatless: { dir: 'out' } }))).app, { dir: 'out' });
  assert.equal(preset(detectProject(project({}))).app, undefined);
  assert.throws(() => preset(detectProject(project({ bloatless: { budgets: { '/': 'huge' } } }))), /The budget for "\/" isn't a size bloatless understands: "huge"/);
});
