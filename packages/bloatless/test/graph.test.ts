import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defeatedLazyLoads, eagerPackages } from '../src/checks/lazy.ts';
import { BuildGraph, type Page } from '../src/graph.ts';
import type { ModuleMap, ModuleNode } from '../src/types.ts';

type Blocked = (from: string, to: string) => boolean;

/** dropIfBlocked the slow, obvious way: walk the whole page again without the blocked imports, and see what's missing. */
function plainDrop(page: Page, blocked: Blocked) {
  const after = page.reach(blocked);
  const modules = [...page.reach()].filter((id) => !after.has(id) && page.shares.has(id));
  return { bytes: modules.reduce((sum, id) => sum + page.shares.get(id)!, 0), modules };
}

/** The same numbers every run, so a failure can be repeated. */
function random(seed: number) {
  return (below: number) => (seed = (seed * 48271) % 2147483647) % below;
}

/** A tangle of app files and packages: import cycles, packages inside packages, and sometimes several entry modules. */
function tangledApp(seed: number): ModuleMap {
  const r = random(seed);
  const modules: ModuleNode[] = [];
  for (let i = 3 + r(15); i > 0; i--) modules.push({ id: `src/m${i}.js` });
  const dirs: string[] = [];
  for (let i = 2 + r(12); i > 0; i--) {
    const inside = dirs.length && r(3) === 0 ? `${dirs[r(dirs.length)]}/` : '';
    const name = `pkg-${r(20)}`;
    const dir = `${inside}node_modules/${name}`;
    if (dirs.includes(dir)) continue;
    dirs.push(dir);
    for (let m = 1 + r(5); m > 0; m--) modules.push({ id: `${dir}/m${m}.js`, package: { name, version: '1.0.0', dir } });
  }
  const pick = () => modules[r(modules.length)]!.id;
  // A few imports lead to files the bundler didn't list.
  const imports = Array.from({ length: Math.floor(modules.length * (1 + r(20) / 10)) }, () => ({
    from: pick(),
    to: r(40) === 0 ? `node_modules/pkg-${r(20)}/unlisted.js` : pick(),
    dynamic: r(5) === 0,
  }));
  const chunks = ['a.js', 'b.js'].map((file) => {
    const moduleBytes = Object.fromEntries(modules.filter(() => r(3) > 0).map((m) => [m.id, 5_000 + r(90_000)]));
    const rawBytes = Object.values(moduleBytes).reduce((a, b) => a + b, 0);
    return { file, moduleBytes, rawBytes, compressedBytes: Math.round(rawBytes / 3) };
  });
  const entries = ['/', '/other'].map((name) => ({
    name,
    modules: Array.from({ length: 1 + (r(3) === 0 ? r(4) : 0) }, pick),
    initialChunks: ['a.js', 'b.js'],
  }));
  return { version: 1, bundler: 'test', root: '/project', modules, imports, chunks, entries, hasImportGraph: true, notes: [] };
}

test('what a package or lazy file would save is exactly what a fresh walk of the page finds missing', () => {
  let dropped = 0;
  let findings = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const map = tangledApp(seed);
    const graph = new BuildGraph(map);
    for (const entry of map.entries) {
      const page = graph.page(entry);
      for (const { id } of map.modules) {
        const blocked: Blocked = (_from, to) => to === id;
        const want = plainDrop(page, blocked);
        assert.deepEqual(page.dropIfBlocked(blocked, [id]), want, `seed ${seed}, page ${page.name}, ${id}`);
        assert.deepEqual(page.dropIfBlocked(blocked), want, `seed ${seed}, page ${page.name}, ${id}, no targets`);
        dropped += want.modules.length;
      }

      const plain = graph.page(entry);
      plain.dropIfBlocked = (blocked) => plainDrop(plain, blocked);
      for (const check of [eagerPackages, defeatedLazyLoads]) {
        const found = check(page);
        assert.deepEqual(found, check(plain), `seed ${seed}, page ${page.name}, ${check.name}`);
        findings += found.length;
      }
    }
  }
  // Guards against the random apps turning into ones with nothing to find.
  assert.ok(dropped > 1_000 && findings > 500, `${dropped} modules, ${findings} findings`);
});

test('the work for a page grows with its size, not with its size times its packages', () => {
  const count = 200;
  const modules: ModuleNode[] = [{ id: 'src/main.js' }];
  const imports: ModuleMap['imports'] = [];
  for (let i = 0; i < count; i++) {
    const name = `pkg-${i}`;
    const dir = `node_modules/${name}`;
    const file = (n: number) => `${dir}/m${n}.js`;
    for (let n = 0; n < 5; n++) modules.push({ id: file(n), package: { name, version: '1.0.0', dir } });
    imports.push({ from: 'src/main.js', to: file(0), dynamic: false }, { from: 'src/main.js', to: file(1), dynamic: true });
    for (let n = 1; n < 5; n++) imports.push({ from: file(n - 1), to: file(n), dynamic: false }, { from: file(n), to: file(n - 1), dynamic: false });
    // Every package also uses the first one, and the first uses the last, so they're all in one big cycle.
    if (i) imports.push({ from: file(4), to: 'node_modules/pkg-0/m0.js', dynamic: false });
  }
  imports.push({ from: 'node_modules/pkg-0/m4.js', to: `node_modules/pkg-${count - 1}/m0.js`, dynamic: false });
  const bytes = modules.length * 10_000;
  const map: ModuleMap = {
    version: 1,
    bundler: 'test',
    root: '/project',
    modules,
    imports,
    chunks: [{ file: 'main.js', moduleBytes: Object.fromEntries(modules.map((m) => [m.id, 10_000])), rawBytes: bytes, compressedBytes: bytes }],
    entries: [{ name: '/', modules: ['src/main.js'], initialChunks: ['main.js'] }],
    hasImportGraph: true,
    notes: [],
  };

  const graph = new BuildGraph(map);
  const page = graph.page(map.entries[0]!);
  let lookups = 0;
  for (const edges of [graph.staticOut, graph.staticIn]) {
    const get = edges.get.bind(edges);
    edges.get = (id) => (lookups++, get(id));
  }
  let importsChecked = 0;
  const drop = page.dropIfBlocked.bind(page);
  page.dropIfBlocked = (blocked, targets) => drop((from, to) => (importsChecked++, blocked(from, to)), targets);

  assert.equal(eagerPackages(page).length, count);
  assert.equal(defeatedLazyLoads(page).length, count);
  // One walk of the page per package would be over 200,000 of each.
  assert.ok(lookups < modules.length * 10, `looked up ${lookups} modules' imports, of ${modules.length} modules`);
  assert.ok(importsChecked < imports.length * 10, `checked ${importsChecked} imports, of ${imports.length}`);
});
