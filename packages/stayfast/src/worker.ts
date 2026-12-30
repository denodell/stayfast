import { fork, type ChildProcess } from 'node:child_process';
import { discardWorktree, removeWorktree, watchWorktrees, type Worktree } from './git.ts';
import { killTree, signal, treeOf } from './processes.ts';

/**
 * Builds, tests and compression block the process they run in. The MCP server runs its tool calls
 * in a second process, the worker, so it can keep answering, and can stop a call by stopping the worker.
 *
 * A preset's runtime holds functions, which can't be sent to another process. So the worker is
 * the same command started again, and WORKER tells serveStdio which half to be.
 */
export const WORKER = 'STAYFAST_MCP_WORKER';

/** How long the worker has to start. A command that does other work first may never get to serveStdio. */
const START_TIMEOUT = 15_000;

export interface Message {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: any;
}

type FromWorker = { ready: true } | { worktrees: Worktree[] } | { reply: string };

export type Handler = (message: Message) => Promise<object | undefined>;

/** The folder to serve when this process is the worker, or undefined in the server itself. */
export function workerFolder(): string | undefined {
  const folder = process.env[WORKER];
  // A build or test can start an MCP server of its own, which isn't this worker.
  delete process.env[WORKER];
  return process.send ? folder : undefined;
}

/** Throws once the server is gone, so a call nobody is waiting for stops at its next step. */
export function stopWithServer(): () => void {
  const server = process.ppid;
  return () => {
    if (process.ppid !== server) throw new Error('The MCP server stopped.');
  };
}

/** The worker's half: answer the tool calls the server sends. */
export function runWorker(handle: Handler): void {
  let open: Worktree[] = [];
  // The callback keeps a server that has just gone from being an error. "disconnect" handles it.
  const send = (m: FromWorker) => void process.send!(m, undefined, undefined, () => {});
  const leave = () => {
    for (const pid of treeOf(process.pid)) if (pid !== process.pid) signal(pid, 'SIGTERM');
    for (const w of open) removeWorktree(w.top, w.path);
    process.exit(0);
  };
  if (!process.connected) leave();
  watchWorktrees((worktrees) => {
    open = worktrees;
    send({ worktrees });
  });
  process.on('disconnect', leave);
  // Sent as text, so the server passes a large result on without reading it.
  process.on('message', (m: Message) => void handle(m).then((reply) => send({ reply: JSON.stringify(reply) })));
  send({ ready: true });
}

interface Worker {
  /** Resolves to the reply as JSON, or to undefined when the worker ended first. */
  call(message: Message): Promise<string | undefined>;
  /** Stop the call in progress, and everything it started. */
  stop(): Promise<void>;
  /** Let an idle worker exit. */
  release(): void;
  /** How it ended, such as "SIGKILL" or "exit code 1". */
  ending(): string;
}

/** Start this command again as the worker. Undefined when that doesn't work. */
function startWorker(folder: string): Promise<Worker | undefined> {
  const entry = process.argv[1];
  if (!entry) return Promise.resolve(undefined);
  return new Promise((started) => {
    let child: ChildProcess;
    try {
      child = fork(entry, process.argv.slice(2), {
        env: { ...process.env, [WORKER]: folder },
        // Whatever a build prints goes to stderr, because stdout is for replies.
        stdio: ['ignore', 2, 2, 'ipc'],
        serialization: 'advanced',
        // Its own process group, so what it started can be found even after it ends. On Windows this would open a console window.
        detached: process.platform !== 'win32',
      });
    } catch {
      started(undefined);
      return;
    }
    let worktrees: Worktree[] = [];
    let answer: ((reply?: string) => void) | undefined;
    let how = '';
    let stopping: Promise<void> | undefined;
    const ended = new Promise<void>((done) => {
      child.once('error', () => done());
      // Not "exit", which can come before the last messages.
      child.once('close', (code, sig) => {
        how = sig ?? `exit code ${code}`;
        done();
      });
    });
    const stop = () =>
      (stopping ??= (async () => {
        if (child.pid) await killTree(child.pid);
        child.kill('SIGKILL');
        await ended;
        for (const w of worktrees) await discardWorktree(w);
      })());
    const timer = setTimeout(() => void stop(), START_TIMEOUT);
    ended.then(() => {
      clearTimeout(timer);
      started(undefined);
      answer?.();
    });
    child.on('message', (m: FromWorker) => {
      if ('worktrees' in m) worktrees = m.worktrees;
      else if ('reply' in m) answer?.(m.reply);
      else {
        clearTimeout(timer);
        started({
          call: (message) =>
            new Promise((done) => {
              answer = done;
              if (how || !child.connected) done(undefined);
              else child.send(message, (err) => err && done(undefined));
            }),
          stop,
          release: () => child.connected && child.disconnect(),
          ending: () => how,
        });
      }
    });
  });
}

const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

interface Call {
  message: Message;
  cancelled: boolean;
  done: (reply?: string) => void;
}

export interface ToolCalls {
  /** Resolves to the reply as JSON, or to undefined when the call was cancelled. */
  run(message: Message): Promise<string | undefined>;
  cancel(id: unknown): void;
  /** Cancel every call and stop the worker. */
  close(): Promise<void>;
}

/** Runs tool calls one at a time, in a worker when one can be started and with `handle` in this process when not. */
export function toolCalls(folder: string, handle: Handler): ToolCalls {
  const calls = new Set<Call>();
  let last: Promise<void> = Promise.resolve();
  // Started by the first tool call, so a server that's never asked to measure costs no extra memory.
  let starting: Promise<Worker | undefined> | undefined;
  let running: { call: Call; worker: Worker } | undefined;

  const inProcess = async (message: Message) => JSON.stringify(await handle(message));

  async function answer(call: Call): Promise<string | undefined> {
    if (call.cancelled) return undefined;
    const worker = await (starting ??= startWorker(folder).then((w) => {
      if (!w) {
        process.stderr.write("Couldn't start a second process for tool calls, so the server can't answer while one runs.\n");
        for (const s of SIGNALS) process.off(s, onSignal);
      }
      return w;
    }));
    if (call.cancelled) return undefined;
    if (!worker) return inProcess(call.message);
    running = { call, worker };
    const reply = await worker.call(call.message);
    running = undefined;
    // A call can be cancelled just as its reply arrives, and by then its worker is being stopped.
    if (reply !== undefined && !call.cancelled) return reply;
    // Stopped or crashed. Wait until what it left is gone, because the next call uses the same folders.
    starting = undefined;
    await worker.stop();
    const text = `${call.message.params?.name} didn't finish: the process running it stopped (${worker.ending()}). It may have run out of memory.`;
    return JSON.stringify({ jsonrpc: '2.0', id: call.message.id, result: { content: [{ type: 'text', text }], isError: true } });
  }

  function cancel(call: Call): void {
    call.cancelled = true;
    call.done();
    if (running?.call === call) void running.worker.stop();
  }

  async function close(): Promise<void> {
    if (calls.size) process.stderr.write('The client disconnected, so the tool calls in progress were stopped.\n');
    for (const call of calls) cancel(call);
    await last;
    (await starting)?.release();
  }

  // The worker has its own process group, so Ctrl-C and a client that kills the server only reach this process.
  const onSignal = (name: NodeJS.Signals) => {
    for (const s of SIGNALS) process.off(s, onSignal);
    void close().then(() => process.kill(process.pid, name));
  };
  for (const s of SIGNALS) process.on(s, onSignal);

  return {
    run: (message) =>
      new Promise((resolve) => {
        const call: Call = { message, cancelled: false, done: resolve };
        calls.add(call);
        last = last.then(async () => {
          const reply = await answer(call);
          calls.delete(call);
          call.done(reply);
        });
      }),
    cancel(id) {
      for (const call of calls) if (call.message.id === id) cancel(call);
    },
    close,
  };
}
