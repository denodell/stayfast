import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { addWorktree, discardWorktree } from '../src/git.ts';
import { killTree, treeOf } from '../src/processes.ts';
import { cli, git } from './app.ts';

/**
 * An app whose build waits for a file called "go", so a test decides how long a build takes. Each
 * build adds its process ID to a list, and starts a helper in a process group of its own, as Chrome is.
 */
const BUILD = `import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
const shared = process.env.SHARED;
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
appendFileSync(shared + '/builds.log', process.pid + '\\n' + helper.pid + '\\n');
console.log('building');
while (!existsSync(shared + '/go')) await new Promise((r) => setTimeout(r, 10));
helper.kill();
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.html', '<h1>app</h1>');
`;

const CONFIG = `import { appendFileSync, existsSync } from 'node:fs';
const shared = process.env.SHARED;
appendFileSync(shared + '/workers.log', process.pid + '\\n');
export default {
  app: { build: 'node build.mjs' },
  plugins: [{
    id: 'p', name: 'P', needs: { build: true },
    metrics: [{ id: 'bytes', name: 'weight', unit: 'bytes', better: 'lower', noise: 'exact' }],
    measure() {
      if (existsSync(shared + '/crash')) process.kill(process.pid, 'SIGKILL');
      return { values: [{ metric: 'bytes', subject: { kind: 'page', key: '/', label: '/' }, samples: [100] }], findings: [], notes: ['x'.repeat(existsSync(shared + '/large') ? 5_000_000 : 1)] };
    },
  }],
};
`;

function makeApp(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'stayfast-worker-')), 'app');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), '{"name":"app","private":true,"type":"module"}');
  writeFileSync(join(dir, 'build.mjs'), BUILD);
  writeFileSync(join(dir, 'stayfast.config.mjs'), CONFIG);
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}

/** What the app and the test tell each other goes beside the app, because a new file in it means a new build. */
const shared = (dir: string, name = '') => join(dir, '..', name);
const readPids = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(Number) : []);
const pids = (dir: string, log = 'builds.log') => readPids(shared(dir, log));
const allow = (dir: string) => writeFileSync(shared(dir, 'go'), '');
const worktrees = (dir: string) => git(dir, 'worktree', 'list').stdout.trim().split('\n').length;

async function until(what: string, done: () => boolean): Promise<void> {
  for (const end = Date.now() + 60_000; !done(); ) {
    assert.ok(Date.now() < end, `Waited a minute until ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const stopped = (dir: string) => until('everything the build started has stopped', () => treeOf(...pids(dir)).length === 0);

const servers: ChildProcess[] = [];
after(() => servers.forEach((s) => s.kill()));

/** A client of a server that's running for this app. */
function connect(dir: string, args = [cli, 'mcp', dir]) {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', ...args], { env: { ...process.env, SHARED: shared(dir) } });
  servers.push(child);
  const replies = new Map<unknown, any>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    assert.ok(!replies.has(m.id), `two replies to ${m.id}`);
    replies.set(m.id, m);
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const closed = new Promise<{ code: number | null; signal: string | null }>((r) => child.on('close', (code, signal) => r({ code, signal })));
  const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  return {
    child,
    replies,
    closed,
    stderr: () => stderr,
    send,
    cancel: (requestId: unknown) => send({ method: 'notifications/cancelled', params: { requestId } }),
    call: (id: number, name: string, args: object = {}) => send({ id, method: 'tools/call', params: { name, arguments: args } }),
    reply: async (id: number) => {
      await until(`request ${id} is answered. ${stderr}`, () => replies.has(id));
      return replies.get(id);
    },
  };
}

test('the server answers while a build runs, and runs every call in one worker', async () => {
  const dir = makeApp();
  const client = connect(dir);
  client.call(1, 'check');
  await until('the build starts', () => pids(dir).length > 0);
  // The build can't finish until these are answered.
  client.send({ id: 2, method: 'ping' });
  client.send({ id: 3, method: 'tools/list' });
  client.send({ id: 4, method: 'initialize', params: {} });
  assert.deepEqual((await client.reply(2)).result, {});
  assert.equal((await client.reply(3)).result.tools.length, 4);
  assert.equal((await client.reply(4)).result.serverInfo.name, 'stayfast');
  assert.equal(client.replies.has(1), false);
  allow(dir);
  assert.equal((await client.reply(1)).result.isError, false);
  client.call(5, 'check');
  client.call(6, 'nope');
  assert.deepEqual((await client.reply(5)).result, client.replies.get(1).result);
  assert.equal((await client.reply(6)).error.code, -32602);
  assert.equal(pids(dir).length, 2, 'one build and its helper');
  assert.equal(new Set(pids(dir, 'workers.log')).size, 1, 'one worker for every call');
  assert.notEqual(pids(dir, 'workers.log')[0], client.child.pid);
  client.child.stdin.end();
  assert.deepEqual(await client.closed, { code: 0, signal: null });
  await until('the worker exits', () => treeOf(...pids(dir, 'workers.log')).length === 0);
});

test('a cancelled call stops the build and removes its worktree, and gets no reply', async () => {
  const dir = makeApp();
  writeFileSync(join(dir, 'edit.txt'), 'changed');
  const client = connect(dir);
  client.call(1, 'verify');
  client.call(2, 'check');
  client.call(3, 'check');
  await until('the build of the last commit starts', () => pids(dir).length > 0);
  assert.equal(worktrees(dir), 2);
  client.cancel(2);
  client.cancel('unknown');
  client.cancel(1);
  // The next call in line gets a new worker, and only starts when nothing is left of the last one.
  await until('the next build starts', () => pids(dir).length > 2);
  assert.deepEqual(treeOf(...pids(dir).slice(0, 2)), []);
  assert.equal(worktrees(dir), 1);
  allow(dir);
  assert.equal((await client.reply(3)).result.isError, false);
  client.call(4, 'verify');
  assert.equal((await client.reply(4)).result.structuredContent.ok, true);
  assert.equal(client.replies.has(1), false);
  assert.equal(client.replies.has(2), false);
  assert.equal(pids(dir).length, 6, 'the call that was waiting never built');
  client.child.stdin.end();
  await client.closed;
});

for (const [how, leave, end] of [
  ['closes stdin', (c: ChildProcess) => c.stdin!.end(), { code: 0, signal: null }],
  ['stops the server', (c: ChildProcess) => c.kill('SIGTERM'), { code: null, signal: 'SIGTERM' }],
] as const) {
  test(`a client that ${how} during a call stops the build and removes its worktree`, async () => {
    const dir = makeApp();
    writeFileSync(join(dir, 'edit.txt'), 'changed');
    const client = connect(dir);
    client.call(1, 'verify');
    client.call(2, 'check');
    await until('the build starts', () => pids(dir).length > 0);
    leave(client.child);
    assert.deepEqual(await client.closed, end);
    assert.deepEqual(treeOf(...pids(dir)), []);
    assert.equal(worktrees(dir), 1);
    assert.equal(pids(dir).length, 2, 'the waiting call never built');
    assert.equal(client.replies.size, 0);
    assert.match(client.stderr(), /The client disconnected/);
  });
}

test('a client that stops reading ends the server', async () => {
  const dir = makeApp();
  const client = connect(dir);
  client.child.stdout!.destroy();
  client.child.stderr!.destroy();
  client.call(1, 'check');
  await until('the build starts', () => pids(dir).length > 0);
  client.send({ id: 2, method: 'ping' });
  await client.closed;
  await stopped(dir);
});

test('when the server is killed outright, the worker stops at its next step and removes the worktree', async () => {
  const dir = makeApp();
  writeFileSync(join(dir, 'edit.txt'), 'changed');
  const client = connect(dir);
  client.call(1, 'verify');
  await until('the build of the last commit starts', () => pids(dir).length > 0);
  client.child.kill('SIGKILL');
  await new Promise((r) => client.child.on('exit', r));
  allow(dir);
  await until('the worker exits', () => treeOf(...pids(dir, 'workers.log')).length === 0);
  assert.equal(worktrees(dir), 1);
  assert.equal(pids(dir).length, 2, 'it never built the changes');
});

test('a worker that crashes is reported as a failed call, and the next call works', async () => {
  const dir = makeApp();
  allow(dir);
  writeFileSync(shared(dir, 'crash'), '');
  const client = connect(dir);
  client.call(1, 'check');
  const { result } = await client.reply(1);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^check didn't finish: the process running it stopped \(SIGKILL\)/);
  rmSync(shared(dir, 'crash'));
  // Large enough to be sent to the server in many pieces.
  writeFileSync(shared(dir, 'large'), '');
  client.call(2, 'check');
  assert.equal((await client.reply(2)).result.structuredContent.results.p.notes[0].length, 5_000_000);
  client.child.stdin.end();
  await client.closed;
});

test('cancelling a call whose reply is already on its way never fails the next one', async () => {
  const dir = makeApp();
  const client = connect(dir);
  client.call(1, 'check');
  await until('the build starts', () => pids(dir).length > 0);
  // While the server is paused, first the cancellation and then the reply queue up for it.
  client.child.kill('SIGSTOP');
  client.cancel(1);
  client.call(2, 'nope');
  allow(dir);
  const cache = join(dir, 'node_modules/.cache/stayfast');
  await until('the check is saved', () => existsSync(cache) && readdirSync(cache, { recursive: true }).some((f) => /base-[^/]*\.json$/.test(String(f))));
  await new Promise((r) => setTimeout(r, 300));
  client.child.kill('SIGCONT');
  assert.equal((await client.reply(2)).error?.code, -32602, JSON.stringify(client.replies.get(2)));
  assert.equal(client.replies.has(1), false);
  client.child.stdin.end();
  await client.closed;
});

test('any command that calls serveStdio gets a worker, and one that can\'t start again runs calls itself', async () => {
  for (const again of [true, false]) {
    const dir = makeApp();
    allow(dir);
    const entry = join(mkdtempSync(join(tmpdir(), 'stayfast-preset-')), 'mcp.mjs');
    writeFileSync(
      entry,
      `import { STAYFAST, serveStdio } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/index.ts')).href)};
if (${!again} && process.env.STAYFAST_MCP_WORKER) process.exit(3);
const hello = { name: 'hello', usage: 'hello', title: 'Hello', description: 'Says hello.', run: async () => ({ text: 'hello from ' + process.pid + ' ' + process.env.STAYFAST_MCP_WORKER }) };
serveStdio({ brand: { ...STAYFAST, name: 'Other' }, tagline: 'Other.', commands: [hello] }, process.argv[2]);
`,
    );
    const client = connect(dir, [entry, dir]);
    client.call(1, 'hello');
    client.call(2, 'check');
    const text: string = (await client.reply(1)).result.content[0].text;
    assert.equal(text !== `hello from ${client.child.pid} undefined`, again, text);
    assert.match(text, / undefined$/, 'commands a tool runs never see the variable');
    assert.equal((await client.reply(2)).result.isError, false);
    assert.equal(/Couldn't start a second process/.test(client.stderr()), !again, client.stderr());
    client.child.stdin.end();
    assert.deepEqual(await client.closed, { code: 0, signal: null });
  }
});

test('stopping a process also stops one that ignores being asked, and one whose parent has ended', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-tree-'));
  const log = join(dir, 'pids');
  const deaf = `process.on('SIGTERM', () => {}); require('node:fs').appendFileSync(${JSON.stringify(log)}, process.pid + '\\n'); setInterval(() => {}, 1000)`;
  const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(deaf)}], { stdio: 'ignore' }).unref(); setTimeout(() => process.exit(), 300)`;
  const root = spawn(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(parent)}], { stdio: 'ignore' }); ${deaf}`], { detached: true, stdio: 'ignore' });
  const found = () => readPids(log);
  await until('only the two that ignore SIGTERM are left', () => found().length === 2 && treeOf(root.pid!).length === 2);
  if (process.platform === 'linux' && spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,state=']).status === 0) {
    // The same list read the way other platforms do.
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      assert.deepEqual(treeOf(root.pid!).sort(), found().sort());
    } finally {
      Object.defineProperty(process, 'platform', { value: 'linux' });
    }
  }
  await killTree(root.pid!);
  await until('both have stopped', () => treeOf(root.pid!, ...found()).length === 0);
});

test('a worktree left by a git that was killed can be deleted, or made again', async () => {
  const dir = makeApp();
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const path = join(mkdtempSync(join(tmpdir(), 'stayfast-tree-')), 'tree');
  const admin = () => readdirSync(join(dir, '.git/worktrees')).map((n) => join(dir, '.git/worktrees', n));
  addWorktree(dir, path, sha);
  // Git holds this lock while it checks the files out.
  writeFileSync(join(admin()[0]!, 'locked'), 'initializing');
  addWorktree(dir, path, sha);
  assert.ok(existsSync(join(path, 'build.mjs')));
  writeFileSync(join(admin()[0]!, 'locked'), 'initializing');
  rmSync(join(path, '.git'));
  await discardWorktree({ top: dir, path });
  assert.equal(existsSync(path), false);
  assert.equal(worktrees(dir), 1);
});
