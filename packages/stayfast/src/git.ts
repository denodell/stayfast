import { execFile, spawnSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { relative } from 'node:path';
import { childEnv } from './env.ts';

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: childEnv() });
  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() };
}

export interface GitInfo {
  /** The repository's top folder. */
  top: string;
  /** The project folder relative to the top, '' when they're the same. */
  sub: string;
  head: string;
  /** True when there are no uncommitted changes under the project folder. */
  clean: boolean;
}

export function gitInfo(dir: string): GitInfo | undefined {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return undefined;
  const head = git(dir, ['rev-parse', 'HEAD']);
  if (!head.ok) return undefined;
  const status = git(dir, ['status', '--porcelain', '--untracked-files=normal', '--', '.']);
  return {
    top: top.out,
    sub: relative(top.out, dir).split('\\').join('/'),
    head: head.out,
    clean: status.ok && status.out === '',
  };
}

export function resolveRef(dir: string, ref: string): string | undefined {
  const r = git(dir, ['rev-parse', '--verify', `${ref}^{commit}`]);
  return r.ok ? r.out : undefined;
}

export interface Worktree {
  /** The repository it belongs to. */
  top: string;
  path: string;
}

/** The temporary worktrees this process has checked out. */
const worktrees = new Map<string, Worktree>();
let onWorktrees = (_open: Worktree[]) => {};

/** Hear about each temporary worktree before it's made, so another process can delete it if this one is killed. */
export function watchWorktrees(listener: (open: Worktree[]) => void): void {
  onWorktrees = listener;
}

export function addWorktree(top: string, path: string, sha: string): void {
  worktrees.set(path, { top, path });
  onWorktrees([...worktrees.values()]);
  // Forced twice, because git locks a worktree while making it, and it stays locked if git is killed.
  git(top, ['worktree', 'remove', '--force', '--force', path]);
  const r = git(top, ['worktree', 'add', '--detach', '--force', path, sha]);
  if (!r.ok) throw new Error(`Couldn't check out ${sha.slice(0, 7)} to build it: ${r.err}`);
}

export function removeWorktree(top: string, path: string): void {
  git(top, ['worktree', 'remove', '--force', path]);
  git(top, ['worktree', 'prune']);
  worktrees.delete(path);
  onWorktrees([...worktrees.values()]);
}

/** Delete a worktree left by a process that was killed, however far it got. */
export async function discardWorktree({ top, path }: Worktree): Promise<void> {
  const run = (...args: string[]) => new Promise<boolean>((done) => execFile('git', ['worktree', ...args], { cwd: top, env: childEnv(), windowsHide: true }, (err) => done(!err)));
  if (!(await run('remove', '--force', '--force', path))) {
    await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    await run('unlock', path);
  }
  await run('prune');
}

/** The files git tracks in a folder, relative to it. None without a repository. */
export function trackedFiles(dir: string): string[] {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8', env: childEnv(), maxBuffer: 1 << 30 });
  return res.status === 0 ? res.stdout.split('\0').filter(Boolean) : [];
}

/** Whether git ignores everything in a folder. No when it ignores the project too, since that says nothing about the folder. */
export function ignoresFolder(root: string, folder: string): boolean {
  const res = spawnSync('git', ['check-ignore', 'package.json', `${folder}/`], { cwd: root, encoding: 'utf8', env: childEnv() });
  return res.stdout === `${folder}/\n`;
}
