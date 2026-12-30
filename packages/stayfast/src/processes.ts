import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

/** Long enough for git to delete its lock files. */
const GRACE = 1000;

interface Row {
  pid: number;
  parent: number;
  group: number;
}

/** Every running process, or an empty list when it can't be read. Processes that ended and are waiting to be collected don't count. */
function processes(): Row[] {
  if (process.platform === 'linux' && existsSync('/proc/self/stat')) {
    // Small container images have no ps, or one that can't list groups.
    const rows: Row[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const [state, parent, group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (state !== 'Z') rows.push({ pid: Number(name), parent: Number(parent), group: Number(group) });
      } catch {
        // It ended while the list was being read.
      }
    }
    return rows;
  }
  const { stdout } = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,state='], { encoding: 'utf8' });
  return (stdout ?? '').split('\n').flatMap((line) => {
    const [pid, parent, group, state] = line.trim().split(/\s+/);
    return pid && state && !state.startsWith('Z') ? [{ pid: Number(pid), parent: Number(parent), group: Number(group) }] : [];
  });
}

/**
 * The given processes, what they started, and what those started in turn, if still running. Going by
 * parent finds Chrome, which gets a process group of its own. Going by group finds a process whose
 * parent already ended.
 */
export function treeOf(...roots: number[]): number[] {
  const rows = processes();
  const tree = new Set(roots);
  for (let size = 0; size !== tree.size; ) {
    size = tree.size;
    for (const r of rows) if (tree.has(r.parent) || roots.includes(r.group)) tree.add(r.pid);
  }
  return rows.map((r) => r.pid).filter((pid) => tree.has(pid));
}

export function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // It already ended.
  }
}

/**
 * Stop a process and everything it started. The process itself stops at once, so it can't go on to
 * its next step. The others are asked first, because a git killed midway leaves the repository locked.
 */
export async function killTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>((done) => execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => done()));
    return;
  }
  // Paused first, so nothing new starts while the list is made.
  signal(pid, 'SIGSTOP');
  const started = treeOf(pid).filter((p) => p !== pid);
  for (const p of started) signal(p, 'SIGTERM');
  signal(pid, 'SIGKILL');
  for (const end = Date.now() + GRACE; Date.now() < end; ) {
    if (treeOf(pid, ...started).length === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  for (const p of treeOf(pid, ...started)) signal(p, 'SIGKILL');
}
