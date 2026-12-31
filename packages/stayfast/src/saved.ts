import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { uptime } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { childEnv } from './env.ts';
import type { GitInfo } from './git.ts';
import type { Project } from './project.ts';
import type { VerifyOptions, VerifyResult } from './verify.ts';
import { cacheDir, outputsOf, quickPlugins, SKIP_DIRS } from './versions.ts';

/**
 * The last verify that passed, kept for a review that comes straight after it. A test can depend on
 * things no key covers, such as a database, so a result is only used for a few minutes, only when
 * nothing in the repository was touched, and never after a verify that failed or didn't finish.
 */

/** What the key can't see, such as a database or the date, has this long to change unnoticed. */
const MAX_AGE = 5 * 60_000;

/** Reading more files than this outside node_modules would slow verify down, so nothing is saved for repositories that have them. */
const MAX_FILES = 200_000;

/** Variables that differ from one command to the next in the same terminal. */
const PER_COMMAND = new Set(['_', 'SHLVL', 'OLDPWD', 'npm_command', 'npm_lifecycle_event', 'npm_lifecycle_script']);

export interface SavedVerify {
  result: VerifyResult;
  finishedAt: number;
}

interface Saved extends Partial<SavedVerify> {
  /** The verify that wrote this file, so one that overlaps with another doesn't save over it. */
  run: string;
  settings?: string;
  files?: string;
  /** When the verify started and finished, by the clock of the disk that node_modules is on. */
  started?: number;
  finished?: number;
  booted?: number;
}

const FOLDER = 'folder';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const savedFile = (project: Project, options: VerifyOptions) => join(cacheDir(project.root, options.brand), 'verify.json');

/** What a result depends on besides files. */
function settingsKey(git: GitInfo, sha: string, options: VerifyOptions): string {
  const env = Object.entries(childEnv()).filter(([name]) => !PER_COMMAND.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  const checks = [options.tests, options.types, options.browser].map((on) => on !== false);
  const plugins = quickPlugins(options.config, options.nightly).map((p) => p.id);
  return sha256(JSON.stringify([options.brand.version, process.version, options.base ?? 'HEAD', sha, git.head, checks, plugins, options.config, env]));
}

interface Snapshot {
  files: Map<string, string>;
  /** The node_modules folders, which packagesUntouched reads instead. */
  modules: string[];
}

/**
 * The size and times of every file in the repository outside node_modules, including dotfiles and
 * what git ignores. The time a file's details last changed is there because, unlike the modified
 * time, a program can't set it back. Undefined when there's something it can't cover.
 */
function snapshot(top: string): Snapshot | undefined {
  const files = new Map<string, string>();
  const modules: string[] = [];
  const root = realpathSync(top);
  const details = (st: Stats) => `${st.size} ${st.mtimeMs} ${st.ctimeMs}`;
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const p = dir + sep + entry.name;
      if (entry.isDirectory()) {
        files.set(p, FOLDER);
        // Some builds write a node_modules folder of their own, such as .output/server/node_modules.
        if (entry.name === 'node_modules' && !looksWritten(within(root, dir))) modules.push(p);
        else if (!walk(p)) return false;
        continue;
      }
      let value = details(lstatSync(p));
      if (entry.isSymbolicLink()) {
        const target = statSync(p, { throwIfNoEntry: false });
        if (target?.isDirectory() && leavesRepo(p, root)) return false;
        value += target?.isDirectory() ? ' folder' : target ? ` ${details(target)}` : ' broken';
      }
      files.set(p, value);
      if (files.size > MAX_FILES) return false;
    }
    return true;
  };
  try {
    return walk(root) ? { files, modules } : undefined;
  } catch {
    return undefined; // A file went away while this was reading, or a folder can't be read.
  }
}

const within = (root: string, path: string) => relative(root, path).split(sep).join('/');

/** Whether a link to a folder leads out of the repository, as npm link makes them. That folder could hold anything. */
const leavesRepo = (link: string, root: string) => !`${realpathSync(link)}${sep}`.startsWith(`${root}${sep}`);

/**
 * Whether node_modules is as it was: no package has changed since the verify started, and nothing
 * in the folders tools keep there, such as .vite, since it finished. Only a review reads all these
 * files, because reading them twice in every verify would slow it down.
 */
function packagesUntouched(top: string, modules: string[], cache: string, started: number, finished: number): boolean {
  const root = realpathSync(top);
  const walk = (dir: string, inModules: boolean, limit: number): boolean => {
    // A folder's own time changes when something in it is added, renamed or removed.
    if (lstatSync(dir).ctimeMs > limit) return false;
    return readdirSync(dir, { withFileTypes: true }).every((entry) => {
      const p = dir + sep + entry.name; // join() would add a third to the time in a big node_modules.
      if (p === cache) return true;
      const max = inModules && entry.name.startsWith('.') ? finished : limit;
      if (entry.isDirectory()) return entry.name === 'node_modules' ? walk(p, true, started) : walk(p, false, max);
      if (lstatSync(p).ctimeMs > max) return false;
      if (!entry.isSymbolicLink()) return true;
      const target = statSync(p, { throwIfNoEntry: false });
      return !target || (target.isDirectory() ? !leavesRepo(p, root) : target.ctimeMs <= max);
    });
  };
  try {
    return modules.every((dir) => walk(dir, true, started));
  } catch {
    return false;
  }
}

/** When the computer started, going by its clock. It moves when the clock is changed, and then times can't be compared. */
const bootTime = () => Date.now() - uptime() * 1000;

const filesKey = (files: Map<string, string>) => sha256(JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : 1))));

/** Whether a file is one that builds and test runs write. */
function looksWritten(path: string): boolean {
  const names = path.split('/');
  return path.endsWith('.tsbuildinfo') || names.some((n) => SKIP_DIRS.has(n) || (n.startsWith('.') && !n.startsWith('.env')));
}

/** Whether everything that changed during a verify was written by its builds and tests, rather than edited. */
function onlyOutputs(before: Map<string, string>, after: Map<string, string>, top: string, outputs: Set<string>): boolean {
  // A folder that came or went only matters for the files in it.
  const fileAt = (files: Map<string, string>, p: string) => (files.get(p) === FOLDER ? undefined : files.get(p));
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => fileAt(before, p) !== fileAt(after, p));
  const root = realpathSync(top);
  const rest = changed
    .filter((p) => ![...outputs].some((o) => p === o || p.startsWith(`${o}${sep}`)))
    .map((p) => within(root, p));
  if (rest.length === 0) return true;
  if (!rest.every(looksWritten)) return false;
  // Git has to ignore them too, or src/build/a.js would pass for output. It never lists a file it tracks.
  const ignored = spawnSync('git', ['check-ignore', '-z', '--stdin'], { cwd: root, input: rest.join('\0'), encoding: 'utf8', env: childEnv(), maxBuffer: 1 << 30 });
  return ignored.status === 0 && ignored.stdout.split('\0').filter(Boolean).length === rest.length;
}

/** Call when a verify starts. It forgets the last result, and returns what to call with the new one. Saving never makes a verify fail. */
export function startSaving(project: Project, git: GitInfo, sha: string, options: VerifyOptions): (result: VerifyResult) => void {
  let save: ((result: VerifyResult) => void) | undefined;
  try {
    save = prepare(project, git, sha, options);
  } catch {}
  return (result) => {
    try {
      save?.(result);
    } catch {}
  };
}

function prepare(project: Project, git: GitInfo, sha: string, options: VerifyOptions): (result: VerifyResult) => void {
  const file = savedFile(project, options);
  const run = randomUUID();
  const write = (saved: Saved) => {
    writeFileSync(`${file}.${run}`, JSON.stringify(saved));
    renameSync(`${file}.${run}`, file);
  };
  // A failure also stops a verify that overlaps with this one from saving that the same code passed.
  const forget = () => rmSync(file, { force: true });
  // Making the folder now would change how the base commit is built, so a workspace without one is saved from its second verify on.
  if (!existsSync(join(project.root, 'node_modules'))) return (result) => (result.ok ? undefined : forget());
  mkdirSync(dirname(file), { recursive: true });
  write({ run });
  const clock = () => {
    writeFileSync(`${file}.${run}`, '');
    const { ctimeMs } = statSync(`${file}.${run}`);
    rmSync(`${file}.${run}`);
    return ctimeMs;
  };
  const started = clock();
  const booted = bootTime();
  // Without tests, a type check or Chrome, what's left to reuse is the measurements, which have their own cache.
  const worthIt = options.tests !== false || options.types !== false || options.browser !== false;
  const settings = settingsKey(git, sha, options);
  const before = worthIt ? snapshot(git.top) : undefined;

  return (result) => {
    if (!result.ok) return forget();
    // Chrome may start next time.
    if (!before || result.browser.note?.startsWith("Couldn't start Chrome")) return;
    const finished = clock();
    const after = snapshot(git.top);
    const outputs = new Set([...outputsOf(project, options.config, quickPlugins(options.config, options.nightly))].map(real));
    if (!after || !onlyOutputs(before.files, after.files, git.top, outputs) || read(file)?.run !== run) return;
    write({ run, settings, files: filesKey(after.files), started, finished, booted, finishedAt: Date.now(), result });
  };
}

/** The last verify's result, when a new one would check the same thing. */
export function savedVerify(project: Project, git: GitInfo, sha: string, options: VerifyOptions): SavedVerify | undefined {
  const file = savedFile(project, options);
  const saved = read(file);
  if (!saved?.result?.ok || !saved.finishedAt) return undefined;
  const age = Date.now() - saved.finishedAt;
  if (!(age >= 0 && age <= MAX_AGE) || saved.settings !== settingsKey(git, sha, options)) return undefined;
  const { started, finished, booted } = saved;
  if (!started || !finished || !booted || Math.abs(bootTime() - booted) > 1000) return undefined;
  const now = snapshot(git.top);
  if (!now || filesKey(now.files) !== saved.files) return undefined;
  if (!packagesUntouched(git.top, now.modules, realpathSync(dirname(file)), started, finished)) return undefined;
  return { result: saved.result, finishedAt: saved.finishedAt };
}

function read(file: string): Saved | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Saved;
  } catch {
    return undefined; // Missing or damaged.
  }
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
