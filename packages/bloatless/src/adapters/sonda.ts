import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { list } from '../format.ts';
import type { ChunkNode, EntryNode, ImportEdge, ModuleMap, ModuleNode } from '../types.ts';
import { brotliOptions, findInlineData, inlinedFiles, measureFile, moduleNode, normalizeId, pageNameFromHtml } from './shared.ts';
import { SizeStore } from './sizes.ts';

// Reads Sonda's JSON report (https://sonda.dev/features/json-report) for frameworks bloatless can't build itself.

interface SondaReport {
  metadata: { version: string; integration: string; brotli?: boolean; gzip?: boolean };
  resources: {
    kind: 'filesystem' | 'sourcemap' | 'asset' | 'chunk';
    name: string;
    type: string;
    uncompressed: number;
    gzip?: number;
    brotli?: number;
    parent?: string | string[] | null;
  }[];
  connections: { kind: 'entrypoint' | 'import' | 'require' | 'dynamic-import' | 'sourcemap'; source: string; target: string }[];
}

/** Node compresses on four threads unless UV_THREADPOOL_SIZE says otherwise. */
const THREADS = 4;

/** The newest Sonda JSON report in a folder, or the file itself. When the browser and server builds each have a report, the browser one is measured. */
export function findSondaReport(root: string, path: string, since = 0): string | undefined {
  const abs = resolve(root, path);
  if (!existsSync(abs)) return undefined;
  if (statSync(abs).isFile()) return abs;
  const reports = readdirSync(abs)
    .filter((f) => f.endsWith('.json'))
    .map((f) => join(abs, f))
    .filter((f) => statSync(f).mtimeMs >= since)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const client = reports.find((f) => /client/.test(basename(f)));
  if (client) return client;
  const unnamed = reports.filter((f) => !/(server|nodejs|edge)/.test(basename(f)));
  if (unnamed.length > 1) {
    // "vite build && vite build --ssr" writes two reports with nothing in their names to tell them apart.
    const parsed = unnamed.map(readReport);
    const server = serverScripts(root, parsed.filter((r) => r !== undefined));
    const browser = parsed.findIndex((r) => r && scriptsIn(r).some((s) => !server.has(s)));
    if (browser !== -1) return unnamed[browser];
  }
  return unnamed[0] ?? reports[0];
}

/** Every report a build has written to the folder, or the file itself, and the HTML version beside each. */
export function sondaReports(root: string, path: string): string[] {
  const abs = resolve(root, path);
  const stat = statSync(abs, { throwIfNoEntry: false });
  if (!stat) return [];
  const files = stat.isFile() ? [abs] : readdirSync(abs).filter((f) => f.endsWith('.json')).map((f) => join(abs, f));
  return files.filter(isReport).flatMap((f) => [f, f.replace(/\.json$/, '.html')]);
}

/** Goes by how the file starts, since a folder can hold hundreds of large reports, or be given as "." with other files in it. */
function isReport(path: string): boolean {
  let file: number | undefined;
  try {
    file = openSync(path, 'r');
    const start = Buffer.alloc(300);
    readSync(file, start);
    return /^\s*\{\s*"metadata"\s*:\s*\{\s*"version"\s*:.*"integration"\s*:/s.test(start.toString());
  } catch {
    return false;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function readReport(path: string): SondaReport | undefined {
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(report.resources) && Array.isArray(report.connections) ? report : undefined;
  } catch {
    return undefined;
  }
}

const scriptsIn = (report: SondaReport) => report.resources.filter((r) => r.kind === 'asset' && r.type === 'script').map((r) => r.name);

/**
 * The scripts that run on the server. Sonda puts every Vite environment in one report without
 * saying which script came from which, so this goes by the folder each one was written to.
 */
function serverScripts(root: string, reports: SondaReport[]): Set<string> {
  const scripts = reports.flatMap(scriptsIn);
  const pageFolders = reports
    .flatMap((r) => r.connections)
    .filter((c) => c.kind === 'entrypoint' && /\.html?$/.test(c.target))
    .map((c) => findUp(dirname(resolve(root, c.source)), 'index.html', root))
    // The project's own folder has the source index.html, not the built one.
    .filter((d) => d !== undefined && resolve(d) !== resolve(root));
  const besidePages = pageFolders.length ? scripts.filter((s) => pageFolders.some((d) => resolve(root, s).startsWith(d + sep))) : scripts;
  const depth = sharedFolder(besidePages).length;
  const browser = new Set(besidePages.filter((s) => !/^(server|ssr)$/.test(folders(s)[depth] ?? '')));
  return new Set(scripts.filter((s) => !browser.has(s)));
}

const folders = (file: string) => file.split('/').slice(0, -1);

function sharedFolder(files: string[]): string[] {
  const [first = [], ...rest] = files.map(folders);
  const end = first.findIndex((part, i) => rest.some((f) => f[i] !== part));
  return end === -1 ? first : first.slice(0, end);
}

/** The module map for a Sonda report, with the size of every file. */
export function sondaAdapter(root: string, reportPath: string): ModuleMap {
  const { map, scripts } = mapFromReport(root, reportPath);
  for (const s of scripts) measureScript(s);
  return map;
}

/**
 * The module map for a check. Only files on some page's first load are measured, because no result uses the
 * size of the others, and compressing those would take most of a check. They're marked `unmeasured`.
 */
export async function firstLoadMap(root: string, reportPath: string, sizes = new SizeStore()): Promise<ModuleMap> {
  const { map, scripts } = mapFromReport(root, reportPath);
  const firstLoad = new Set(map.entries.flatMap((e) => e.initialChunks));
  const toMeasure: Script[] = [];
  for (const s of scripts) {
    if (firstLoad.has(s.chunk.file)) toMeasure.push(s);
    else s.chunk.unmeasured = true;
  }
  // The biggest first, so it isn't still going when the rest are done. A worker holds one file in memory at a time.
  const queue = toMeasure.sort((a, b) => b.chunk.rawBytes - a.chunk.rawBytes).values();
  const worker = async () => {
    for (const s of queue) await measureOnThreads(s, sizes);
  };
  await Promise.all(Array.from({ length: Math.min(THREADS, availableParallelism()) }, worker));
  return map;
}

/** A script the build wrote. Until it's measured, its chunk has the sizes in Sonda's report. */
interface Script {
  chunk: ChunkNode;
  /** The file, if it's still there. */
  path?: string;
  /** Sonda only measures brotli when its brotli option is set. */
  hasBrotli: boolean;
}

function measureScript({ chunk, path, hasBrotli }: Script): void {
  if (!path) return;
  if (!hasBrotli) Object.assign(chunk, measureFile(path));
  const inlineData = findInlineData(readFileSync(path, 'utf8'));
  if (inlineData.length) chunk.inlineData = inlineData;
}

/** The same as measureScript, but it uses the sizes from earlier checks, and compresses the rest on other threads. */
async function measureOnThreads({ chunk, path, hasBrotli }: Script, sizes: SizeStore): Promise<void> {
  if (!path) return;
  const file = readFileSync(path);
  const inlined = inlinedFiles(file.toString());
  const [compressedBytes, ...inlinedSizes] = await Promise.all([
    hasBrotli ? chunk.compressedBytes : sizes.of(file, brotliOptions(file.length)),
    ...inlined.map(({ data }) => sizes.of(data, brotliOptions())),
  ]);
  if (!hasBrotli) Object.assign(chunk, { rawBytes: file.length, compressedBytes });
  if (inlined.length) chunk.inlineData = inlined.map(({ mime, data }, i) => ({ mime, rawBytes: data.length, compressedBytes: inlinedSizes[i]! }));
}

function mapFromReport(root: string, reportPath: string): { map: ModuleMap; scripts: Script[] } {
  let report: SondaReport;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (err) {
    throw new Error(`Couldn't read the Sonda report ${reportPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(report.resources) || !Array.isArray(report.connections)) {
    throw new Error(`${reportPath} doesn't look like a Sonda JSON report. Set format: 'json' in Sonda's options.`);
  }
  // Older versions leave imports out of webpack reports (filipsobol/sonda#358) and shared chunks out of esbuild and Angular ones.
  const [major = 0, minor = 0] = String(report.metadata?.version).split('.').map(Number);
  if (!(major > 0 || minor >= 15)) {
    throw new Error(`Bloatless needs Sonda 0.15.0 or later, and this report was made with ${report.metadata?.version ?? 'an older version'}. Update the sonda package and build again.`);
  }

  // Sonda's paths are relative to the folder the build ran in, which is the project root.
  const id = (name: string) => normalizeId(resolve(root, name), root);
  const modules = new Map<string, ModuleNode>();
  const add = (name: string) => {
    const i = id(name);
    if (!modules.has(i)) modules.set(i, moduleNode(i, root));
    return i;
  };

  const allScripts = new Set(scriptsIn(report));
  const server = serverScripts(root, [report]);
  const assets = report.resources.filter((r) => r.kind === 'asset' && r.type === 'script' && !server.has(r.name));
  const assetNames = new Set(assets.map((a) => a.name));
  for (const r of report.resources) if (r.kind === 'filesystem') add(r.name);

  let imports: ImportEdge[] = [];
  const seen = new Set<string>();
  for (const c of report.connections) {
    if (c.kind !== 'import' && c.kind !== 'require' && c.kind !== 'dynamic-import') continue;
    if (allScripts.has(c.source) || allScripts.has(c.target)) continue;
    const from = add(c.source);
    const to = add(c.target);
    const dynamic = c.kind === 'dynamic-import';
    const key = `${from}\n${to}\n${dynamic}`;
    if (from === to || seen.has(key)) continue;
    seen.add(key);
    imports.push({ from, to, dynamic });
  }

  // esbuild reads the source maps packages ship, so sizes come under a package's original files, while imports go to the file that was bundled.
  const bundledAs = new Map<string, string[]>();
  for (const c of report.connections) if (c.kind === 'sourcemap') bundledAs.set(c.target, [...(bundledAs.get(c.target) ?? []), c.source]);

  const chunks: ChunkNode[] = assets.map((a) => {
    const moduleBytes: Record<string, number> = {};
    for (const r of report.resources) {
      if (r.kind !== 'chunk') continue;
      const parents = Array.isArray(r.parent) ? r.parent : [r.parent];
      if (!parents.includes(a.name)) continue;
      const files = bundledAs.get(r.name) ?? [r.name];
      for (const file of files) moduleBytes[add(file)] = (moduleBytes[add(file)] ?? 0) + r.uncompressed / files.length;
    }
    return { file: a.name, moduleBytes, rawBytes: a.uncompressed, compressedBytes: a.brotli || (a.gzip ?? a.uncompressed) };
  });

  const scripts = chunks.map((chunk, i): Script => {
    const path = resolve(root, chunk.file);
    return { chunk, hasBrotli: Boolean(assets[i]!.brotli), ...(existsSync(path) ? { path } : {}) };
  });

  if (server.size > 0) {
    // Server code often imports normally what the browser loads lazily, which would look like a broken lazy load.
    const inBrowser = new Set(chunks.flatMap((c) => Object.keys(c.moduleBytes)));
    for (const c of report.connections) if (c.kind === 'entrypoint' && assetNames.has(c.source)) inBrowser.add(id(c.target));
    const out = new Map<string, string[]>();
    for (const e of imports) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
    // A Set visits what's added to it while it's being looped over.
    for (const from of inBrowser) for (const to of out.get(from) ?? []) inBrowser.add(to);
    imports = imports.filter((e) => inBrowser.has(e.from));
    for (const m of modules.keys()) if (!inBrowser.has(m)) modules.delete(m);
  }

  // Sonda marks lazy chunks as entry points too.
  const lazyTargets = new Set(imports.filter((e) => e.dynamic).map((e) => e.to));
  const staticOut = new Map<string, string[]>();
  for (const e of imports) if (!e.dynamic) staticOut.set(e.from, [...(staticOut.get(e.from) ?? []), e.to]);
  const chunkOf = new Map<string, string[]>();
  for (const c of chunks) for (const m of Object.keys(c.moduleBytes)) chunkOf.set(m, [...(chunkOf.get(m) ?? []), c.file]);

  const entries: EntryNode[] = [];
  for (const c of report.connections) {
    if (c.kind !== 'entrypoint' || !assetNames.has(c.source)) continue;
    const target = id(c.target);
    if (lazyTargets.has(target)) continue;
    const entryChunk = chunks.find((ch) => ch.file === c.source)!;
    const imported = imports.filter((e) => e.from === target && !e.dynamic).map((e) => e.to);
    let starts = /\.html?$/.test(target) ? imported : [target];
    if (imported.length === 0 && !(target in entryChunk.moduleBytes)) starts = rootsOf(entryChunk, imports);
    const reach = new Set(starts);
    const queue = [...starts];
    while (queue.length) for (const to of staticOut.get(queue.pop()!) ?? []) if (!reach.has(to)) (reach.add(to), queue.push(to));
    const initial = new Set([c.source]);
    for (const m of reach) for (const f of chunkOf.get(m) ?? []) initial.add(f);
    entries.push({ name: pageName(c.source, target), modules: starts, initialChunks: [...initial] });
  }
  const top = sharedFolder([...allScripts]).length + 1;
  const serverFolders = [...new Set([...server].map((s) => s.split('/').slice(0, top).join('/')))].sort();
  if (entries.length === 0) throw new Error('The Sonda report has no entry points.');

  const htmlDir = assets.map((a) => resolve(root, a.name)).map((p) => findUp(dirname(p), 'index.html', root)).find(Boolean);
  const map: ModuleMap = {
    version: 1,
    bundler: report.metadata?.integration ?? 'unknown',
    root,
    modules: [...modules.values()],
    imports,
    chunks,
    entries,
    hasImportGraph: imports.length > 0,
    notes: server.size > 0 ? [`Left out ${list(serverFolders)}, which ${serverFolders.length === 1 ? 'looks' : 'look'} like server code.`] : [],
    ...(htmlDir ? { outDir: htmlDir } : {}),
  };
  return { map, scripts };
}

/** "/" for index.html, or the entry's name from its file, such as main from dist/main.3f2a.js. */
function pageName(file: string, target: string): string {
  if (/\.html?$/.test(target)) return pageNameFromHtml(target.replace(/^(?:.*\/)?(?:src|public|app)\//, ''));
  const base = file.split('/').pop()!.split('.')[0]!.replace(/-[A-Z0-9]{8}$/, '');
  return /^\d+$/.test(base) ? target : base;
}

/** Modules in a chunk that nothing else in the chunk imports: where the code starts. */
function rootsOf(chunk: ChunkNode, imports: ImportEdge[]): string[] {
  const inChunk = new Set(Object.keys(chunk.moduleBytes));
  const imported = new Set(imports.filter((e) => inChunk.has(e.from) && inChunk.has(e.to)).map((e) => e.to));
  return [...inChunk].filter((m) => !imported.has(m) && !m.includes('node_modules/'));
}

function findUp(dir: string, file: string, stop: string): string | undefined {
  for (let d = dir; d.startsWith(stop); d = dirname(d)) {
    if (existsSync(join(d, file))) return d;
    if (d === stop) break;
  }
  return undefined;
}
