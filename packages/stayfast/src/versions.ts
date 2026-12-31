import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Brand } from './brand.ts';
import type { StayfastConfig } from './config.ts';
import type { MeasureContext, Measurement, MeasurementPlugin } from './contract.ts';
import { childEnv } from './env.ts';
import { addWorktree, gitInfo, ignoresFolder, removeWorktree, trackedFiles } from './git.ts';
import { detectProject, type Project } from './project.ts';
import { serve } from './browser.ts';

/** What every plugin measured on one version of the app. */
export interface VersionMeasurement {
  commit?: string;
  /** A copy of the built pages, for the Chrome check. */
  site?: string;
  results: Record<string, Measurement>;
  /** The folder each plugin wrote its artifacts to, for explain. */
  dirs: Record<string, string>;
}

export interface MeasureOptions {
  brand: Brand;
  config: StayfastConfig;
  /** Only these plugins. Defaults to the quick ones. */
  plugins?: MeasurementPlugin[];
  noCache?: boolean;
  onStatus?: (message: string) => void;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.output', '.svelte-kit', 'coverage', '.cache', '.turbo', '.vite', '.sonda']);
/** Paths that the walk over the source leaves out. */
const LEFT_OUT = /(^|\/)(\.|(node_modules|dist|build|out|coverage)\/)/;
const SITE_DIRS = ['dist', 'build', 'out', '.output/public', 'dist/browser', 'build/client'];

/** One folder per project, so projects that share a node_modules folder never overwrite or prune each other's results. */
export function cacheDir(root: string, brand: Brand): string {
  return join(root, 'node_modules', '.cache', brand.command, createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12));
}

export function quickPlugins(config: StayfastConfig, nightly = false): MeasurementPlugin[] {
  return config.plugins.filter((p) => nightly || p.schedule !== 'nightly');
}

/** These plugins, then each larger set of plugins that commands measure together and that includes them. */
function setsWith(config: StayfastConfig, plugins: MeasurementPlugin[]): MeasurementPlugin[][] {
  const sets = [plugins, quickPlugins(config), config.plugins].filter((set) => plugins.every((p) => set.includes(p)));
  return sets.filter((set, i) => i === 0 || set.length > sets[i - 1]!.length);
}

/** The newest measurement saved in these files, with only what these plugins measured. The first file is for exactly these plugins. */
function findSaved(files: string[], plugins: MeasurementPlugin[]): VersionMeasurement | undefined {
  const saved = files.filter((f) => existsSync(f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const only = <T>(byId: Record<string, T>) => Object.fromEntries(Object.entries(byId).filter(([id]) => plugins.some((p) => p.id === id)));
  for (const file of saved) {
    try {
      const m: VersionMeasurement = JSON.parse(readFileSync(file, 'utf8'));
      if (!m.site || existsSync(m.site)) return { ...m, results: only(m.results), dirs: only(m.dirs) };
    } catch (err) {
      // Another command's damaged file is no reason for this one to fail.
      if (file === files[0]) throw err;
    }
  }
  return undefined;
}

/** Variables that frameworks copy into the pages they build. */
const PUBLIC_ENV = /^(VITE|NEXT_PUBLIC|REACT_APP|VUE_APP|NUXT|GATSBY|PUBLIC|EXPO_PUBLIC|NG_APP)_/;

/** What a measurement depends on besides the app's files. */
function settingsKey(options: MeasureOptions, plugins: MeasurementPlugin[]): string {
  const env = Object.entries(process.env).filter(([name]) => PUBLIC_ENV.test(name)).sort();
  return JSON.stringify([options.brand.version, plugins.map((p) => p.id).sort(), options.config.app, env]);
}

/**
 * A cheap fingerprint of everything that changes a build: config files by content, source files by
 * size and modified time. Outputs are the full paths of files and folders that builds write.
 */
export function fingerprint(project: Project, extra: string, outputs = new Set<string>()): string {
  const hash = createHash('sha256');
  hash.update(`${extra}\n`);
  for (const f of project.configFiles) hash.update(f + '\n').update(readFileSync(f));
  // Links to folders are followed once each, so a link back up the tree doesn't loop.
  const seen = new Set<string>();
  const walk = (dir: string, real: string) => {
    seen.add(real);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const { name } = entry;
      const dot = name.startsWith('.');
      if (SKIP_DIRS.has(name) || name.endsWith('.tsbuildinfo') || (dot && !name.startsWith('.env'))) continue;
      const p = join(dir, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st || outputs.has(p)) continue;
      const target = entry.isSymbolicLink() ? realpathSync(p) : undefined;
      if (target) hash.update(`${p} -> ${target}\n`);
      if (!st.isDirectory()) hash.update(`${p}\n${st.size}\n${st.mtimeMs}\n`);
      else if (!dot && !(target && seen.has(target))) walk(p, target ?? join(real, name));
    }
  };
  walk(project.root, realpathSync(project.root));
  // Files git tracks count anyway, such as .swcrc and src/build/a.js, except for build output outside src.
  for (const path of trackedFiles(project.root).filter((f) => LEFT_OUT.test(f))) {
    const dirs = path.split('/').slice(0, -1);
    const skipped = dirs.findIndex((d) => SKIP_DIRS.has(d));
    if (skipped !== -1 && !dirs.slice(0, skipped).includes('src')) continue;
    const p = join(project.root, path);
    const st = statSync(p, { throwIfNoEntry: false });
    if (st?.isFile() && !outputs.has(p)) hash.update(`${p}\n${st.size}\n${st.mtimeMs}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Build scripts print their logs to stdout, which would corrupt --json output and the
 * MCP server's message stream. While a version is built and measured, stdout goes to stderr.
 */
async function withStdoutOnStderr<T>(run: () => Promise<T>): Promise<T> {
  const original = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  try {
    return await run();
  } finally {
    process.stdout.write = original;
  }
}

export function runBuild(project: Project, config: StayfastConfig): void {
  const command = config.app.build;
  if (!command && !project.scripts.build) {
    throw new Error('No "build" script in package.json, and no app.build in the config, so there is no way to build the app.');
  }
  const res = command
    ? spawnSync(command, { cwd: project.root, shell: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: childEnv({ NODE_ENV: 'production' }) })
    : spawnSync(project.packageManager, ['run', 'build'], { cwd: project.root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: childEnv({ NODE_ENV: 'production' }) });
  if (res.status !== 0) {
    const tail = (res.stderr || res.stdout || '').trim().split('\n').slice(-8).join('\n');
    throw new Error(`"${command ?? `${project.packageManager} run build`}" failed:\n${tail}`);
  }
}

/** The folder with the built pages: the configured one, or the first common one with an index.html written by this build. */
export function findSite(project: Project, config: StayfastConfig, since: number): string | undefined {
  if (config.app.dir) {
    const dir = join(project.root, config.app.dir);
    return existsSync(join(dir, 'index.html')) ? dir : undefined;
  }
  for (const d of SITE_DIRS) {
    const index = join(project.root, d, 'index.html');
    const st = statSync(index, { throwIfNoEntry: false });
    if (st && st.mtimeMs >= since) return join(project.root, d);
  }
  return undefined;
}

async function measureIn(
  project: Project,
  options: MeasureOptions,
  plugins: MeasurementPlugin[],
  role: 'reference' | 'candidate',
  artifactDir: string,
  siteCopy: string,
  commit?: string,
): Promise<VersionMeasurement> {
  const status = options.onStatus ?? (() => {});
  const { config } = options;
  for (const plugin of plugins) plugin.preflight?.(project.root);
  let build: MeasureContext['build'];
  let site: string | undefined;
  if (plugins.some((p) => p.needs.build || p.needs.app)) {
    status(commit ? `Building ${commit.slice(0, 7)} for comparison` : `Building with "${config.app.build ?? `${project.packageManager} run build`}"`);
    const startedAt = Date.now() - 1000;
    runBuild(project, config);
    const found = findSite(project, config, startedAt);
    if (found) {
      rmSync(siteCopy, { recursive: true, force: true });
      mkdirSync(siteCopy, { recursive: true });
      cpSync(found, siteCopy, { recursive: true });
      site = siteCopy;
    }
    build = { startedAt, ...(found ? { dir: found } : {}) };
  }

  const server = plugins.some((p) => p.needs.app) && site ? await serve(site) : undefined;
  if (plugins.some((p) => p.needs.app) && !server) {
    throw new Error('A plugin needs the running app, but the build has no index.html to serve. Set app.dir in the config to the folder with the built pages.');
  }
  const results: Record<string, Measurement> = {};
  const dirs: Record<string, string> = {};
  try {
    for (const plugin of plugins) {
      if (!plugin.measure) continue;
      const exact = plugin.metrics.every((m) => m.noise === 'exact');
      const pluginDir = join(artifactDir, plugin.id);
      mkdirSync(pluginDir, { recursive: true });
      dirs[plugin.id] = pluginDir;
      results[plugin.id] = await plugin.measure({
        root: project.root,
        version: { role, ...(commit ? { commit } : {}) },
        ...(build ? { build } : {}),
        ...(server ? { url: server.url } : {}),
        journeys: config.journeys,
        runs: exact ? 1 : 5,
        cacheDir: pluginDir,
        status,
      });
    }
  } finally {
    await server?.close();
  }
  return { ...(commit ? { commit } : {}), ...(site ? { site } : {}), results, dirs };
}

/** Measure the code as it is now. A second run with nothing changed comes from the cache. */
export async function measureCurrent(root: string, options: MeasureOptions): Promise<VersionMeasurement & { fromCache: boolean }> {
  return withStdoutOnStderr(async () => {
    const project = detectProject(root, options.brand.command);
    const plugins = options.plugins ?? quickPlugins(options.config);
    const cache = cacheDir(project.root, options.brand);
    const sets = setsWith(options.config, plugins);
    const outputs = new Set(sets.at(-1)!.flatMap((p) => p.outputs?.(project.root) ?? []));
    // Git has to ignore the folder with the built pages, in case app.dir names one with source in it.
    const { dir } = options.config.app;
    if (dir && ignoresFolder(project.root, dir)) outputs.add(resolve(project.root, dir));
    // Reading the source is the slow part, so it's done once for every set.
    const source = fingerprint(project, '', outputs);
    const keys = sets.map((set) => createHash('sha256').update(source + settingsKey(options, set)).digest('hex').slice(0, 16));
    const files = keys.map((k) => join(cache, `measure-${k}.json`));
    const cached = options.noCache ? undefined : findSaved(files, plugins);
    if (cached) return { ...cached, fromCache: true };
    const key = keys[0]!;
    // A copy per fingerprint, so a cached result never points at pages built from other code.
    const result = await measureIn(project, options, plugins, 'candidate', join(cache, 'artifacts', key), join(cache, 'artifacts', key, 'site'));
    mkdirSync(cache, { recursive: true });
    writeFileSync(files[0]!, JSON.stringify(result));
    // A clean checkout doubles as the reference for this commit.
    const git = gitInfo(project.root);
    if (git?.clean) saveReference(project.root, options, plugins, git.head, result);
    return { ...result, fromCache: false };
  });
}

/** Where a commit's measurement goes. Each set of settings has its own, so going back to earlier ones never mixes two builds. */
function referencePaths(root: string, options: MeasureOptions, plugins: MeasurementPlugin[], sha: string): { file: string; site: string; artifacts: string } {
  const cache = cacheDir(root, options.brand);
  const name = `${sha}-${createHash('sha256').update(settingsKey(options, plugins)).digest('hex').slice(0, 8)}`;
  return { file: join(cache, `base-${name}.json`), site: join(cache, `site-${name}`), artifacts: join(cache, 'artifacts', `base-${name}`) };
}

function saveReference(root: string, options: MeasureOptions, plugins: MeasurementPlugin[], sha: string, result: VersionMeasurement) {
  const { file, site } = referencePaths(root, options, plugins, sha);
  let copy: VersionMeasurement = { ...result, commit: sha };
  if (result.site && existsSync(result.site) && result.site !== site) {
    rmSync(site, { recursive: true, force: true });
    cpSync(result.site, site, { recursive: true });
    copy = { ...copy, site };
  }
  writeFileSync(file, JSON.stringify(copy));
}

/** Measure a commit: from the cache, or by building it in a temporary git worktree. */
export async function measureCommit(root: string, sha: string, options: MeasureOptions): Promise<VersionMeasurement> {
  return withStdoutOnStderr(async () => {
    const project = detectProject(root, options.brand.command);
    const plugins = options.plugins ?? quickPlugins(options.config);
    const paths = referencePaths(project.root, options, plugins, sha);
    const cached = options.noCache ? undefined : findSaved(setsWith(options.config, plugins).map((set) => referencePaths(project.root, options, set, sha).file), plugins);
    if (cached) return cached;
    const git = gitInfo(project.root);
    if (!git) throw new Error('Comparing with a commit needs a git repository.');
    const scratch = join(tmpdir(), `${options.brand.command}-${createHash('sha256').update(project.root).digest('hex').slice(0, 12)}`);
    const tree = join(scratch, sha.slice(0, 12));
    const cache = cacheDir(project.root, options.brand);
    mkdirSync(scratch, { recursive: true });
    addWorktree(git.top, tree, sha);
    try {
      // Reuse the installed dependencies rather than installing them again.
      const projectDir = git.sub ? join(tree, git.sub) : tree;
      linkIfMissing(join(project.root, 'node_modules'), join(projectDir, 'node_modules'));
      if (git.sub) linkIfMissing(join(git.top, 'node_modules'), join(tree, 'node_modules'));
      let result: VersionMeasurement;
      try {
        result = await measureIn(
          detectProject(projectDir, options.brand.command),
          options,
          plugins,
          'reference',
          paths.artifacts,
          paths.site,
          sha,
        );
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Couldn't measure ${sha.slice(0, 7)} to compare against: ${why}\n` +
            'If you added or removed packages, the installed dependencies may not match that commit. ' +
            `Running ${options.brand.command} on a clean checkout before you make changes saves a "before" measurement to compare against.`,
        );
      }
      mkdirSync(cache, { recursive: true });
      writeFileSync(paths.file, JSON.stringify(result));
      pruneOld(cache);
      return result;
    } finally {
      removeWorktree(git.top, tree);
    }
  });
}

/** Keep the three most recent reference sites. */
function pruneOld(cache: string) {
  const old = readdirSync(cache)
    .filter((n) => n.startsWith('site-'))
    .map((n) => join(cache, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(3);
  for (const p of old) rmSync(p, { recursive: true, force: true });
}

function linkIfMissing(target: string, path: string) {
  if (existsSync(target) && !existsSync(path)) symlinkSync(target, path, 'dir');
}
