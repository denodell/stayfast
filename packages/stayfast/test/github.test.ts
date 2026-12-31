import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import { ensureCommit, github, LIMITS } from '../src/ci.ts';
import { postIssues } from '../src/issues.ts';
import { git, makeApp, setApp, stayfast } from './app.ts';

interface FakeApi {
  env: NodeJS.ProcessEnv;
  /** Each request, such as "GET 2" for page 2 of a list, or "POST". */
  calls: string[];
  /** The most requests waiting for an answer at the same time. */
  peak: number;
  /** The requests waiting now. One the client cancels stops waiting. */
  waiting: number;
}

/** Serve a fake GitHub API while `run` runs. `answer` gets the request and its page, 0 when it asks for none. */
async function withApi(answer: (req: IncomingMessage, res: ServerResponse, page: number) => unknown, run: (api: FakeApi) => Promise<void>) {
  const api: FakeApi = { env: {}, calls: [], peak: 0, waiting: 0 };
  const server = createServer((req, res) => {
    const page = Number(new URL(req.url!, 'http://x').searchParams.get('page') ?? 0);
    api.calls.push(`${req.method}${page ? ` ${page}` : ''}`);
    api.peak = Math.max(api.peak, ++api.waiting);
    res.on('close', () => api.waiting--);
    req.resume().on('end', () => answer(req, res, page));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  api.env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'den/app', GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  try {
    await run(api);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Answer a list request the way GitHub does, with `total` items and a Link header when there's more than one page. */
function sendPage(res: ServerResponse, page: number, total: number, item: (i: number) => object, links: 'last' | 'next' | 'none' = 'last') {
  const last = Math.ceil(total / 100);
  const url = (n: number) => `<https://github.test/list?per_page=100&page=${n}>`;
  if (page < last && links !== 'none') res.setHeader('link', `${url(page + 1)}; rel="next"${links === 'last' ? `, ${url(last)}; rel="last"` : ''}`);
  res.end(JSON.stringify(Array.from({ length: Math.max(0, Math.min(100, total - (page - 1) * 100)) }, (_, i) => item((page - 1) * 100 + i))));
}

async function readAll(env: NodeJS.ProcessEnv, stopAt?: number): Promise<number[]> {
  const ids: number[] = [];
  for await (const batch of github(STAYFAST, env, 'issues: write').pages('/list')) {
    ids.push(...batch.map((x) => x.id));
    if (stopAt !== undefined && ids.includes(stopAt)) break;
  }
  return ids;
}

/** Run with shorter time limits, and no wait between tries unless one is given. */
async function withLimits(limits: Partial<typeof LIMITS>, run: () => Promise<void>) {
  const before = { ...LIMITS };
  Object.assign(LIMITS, { retrySeconds: 0, ...limits });
  try {
    await run();
  } finally {
    Object.assign(LIMITS, before);
  }
}

const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

test('pages load a few at a time once the first says how many there are, and stay in order', async () => {
  // The later a page is in its batch, the sooner it's answered.
  await withApi((_, res, page) => setTimeout(() => sendPage(res, page, 950, (id) => ({ id })), page === 1 ? 0 : 150 - page * 10), async (api) => {
    assert.deepEqual(await readAll(api.env), upTo(950));
    assert.deepEqual(api.calls.map((c) => Number(c.slice(4))).sort((a, b) => a - b), upTo(10).map((n) => n + 1));
    assert.equal(api.peak, 5);
  });
  await withApi((_, res, page) => sendPage(res, page, 5000, (id) => ({ id })), async (api) => {
    assert.equal((await readAll(api.env)).length, 1000, 'only the first ten pages are read');
    assert.equal(api.calls.length, 10);
  });
});

test('pages load one at a time when GitHub doesn\'t say how many there are', async () => {
  for (const links of ['none', 'next'] as const) {
    await withApi((_, res, page) => sendPage(res, page, 250, (id) => ({ id }), links), async (api) => {
      assert.deepEqual(await readAll(api.env), upTo(250));
      assert.deepEqual(api.calls, ['GET 1', 'GET 2', 'GET 3']);
      assert.equal(api.peak, 1);
    });
  }
  await withApi((_, res, page) => sendPage(res, page, 100, (id) => ({ id })), async (api) => {
    assert.equal((await readAll(api.env)).length, 100);
    assert.deepEqual(api.calls, ['GET 1', 'GET 2'], 'a full page with no Link header might not be the last');
  });
});

test('finding what it wants on one page doesn\'t wait for the pages after it, or fail when they do', async () => {
  // Page 2 is answered once pages 2 to 6 have all been asked for. Page 3 fails, and the rest never get an answer.
  const replies = new Map<number, ServerResponse>();
  const answer = (_: IncomingMessage, res: ServerResponse, page: number) => {
    if (page === 1) return sendPage(res, page, 900, (id) => ({ id }));
    if (replies.set(page, res).size < 5) return;
    replies.get(3)!.writeHead(500).end();
    sendPage(replies.get(2)!, 2, 900, (id) => ({ id }));
  };
  await withApi(answer, async (api) => {
    assert.equal((await readAll(api.env, 150)).length, 200);
    // Otherwise they'd keep the process running until they timed out.
    for (let i = 0; i < 100 && api.waiting; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(api.waiting, 0, 'pages 4 to 6 are canceled');
  });
  await withApi((_, res, page) => (page === 3 ? res.writeHead(500).end() : sendPage(res, page, 900, (id) => ({ id }))), async (api) => {
    await withLimits({}, () => assert.rejects(readAll(api.env), /GitHub API GET \/list\?per_page=100&page=3 returned 500\./));
  });
});

test('an open issue on a later page is found, with the pages before it loading together', async () => {
  const issue = { key: 'field:x', title: 'Slow', body: '' };
  const item = (i: number) => ({ html_url: `https://github.test/issues/${i}`, labels: [{ name: 'stayfast' }], body: i >= 740 ? '<!-- stayfast-issue: field:x -->' : null });
  await withApi((_, res, page) => setTimeout(() => sendPage(res, page, 800, item), 20), async (api) => {
    const issues = [{ ...issue }];
    await postIssues(STAYFAST, api.env, issues, () => {});
    assert.deepEqual(issues, [{ ...issue, url: 'https://github.test/issues/740', existing: true }]);
    assert.equal(api.calls.length, 8);
    assert.equal(api.peak, 5);
  });
});

test('ci updates its comment wherever it is, and reads no further than page 1 when it\'s there', async () => {
  const dir = makeApp();
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  setApp(dir, 'page / 3100\npage /about 2000\nextra chart\nextra moment\n');
  git(dir, 'commit', '-qam', 'heavier');
  const event = join(tmpdir(), `stayfast-pr-${process.pid}.json`);
  writeFileSync(event, JSON.stringify({ pull_request: { number: 7, base: { sha: base }, body: '' } }));
  const ci = async (mine: number, patched: string[]) => {
    let calls: string[] = [];
    await withApi(
      (req, res, page) => {
        if (page) return sendPage(res, page, 1000, (id) => ({ id, body: id === mine ? '<!-- stayfast -->\nold' : 'hello' }));
        patched.push(`${req.method} ${req.url}`);
        res.end('{"html_url":"https://github.test/comment"}');
      },
      async (api) => {
        const run = await stayfast(['ci', '--comment', dir], { ...api.env, GITHUB_EVENT_PATH: event });
        assert.equal(run.code, 0, run.stderr);
        assert.match(run.stderr + run.stdout, /https:\/\/github\.test\/comment/);
        calls = api.calls;
      },
    );
    return calls;
  };
  try {
    const patched: string[] = [];
    assert.deepEqual(await ci(42, patched), ['GET 1', 'PATCH']);
    assert.equal((await ci(950, patched)).length, 11);
    assert.equal((await ci(-1, patched)).length, 11);
    assert.deepEqual(patched, ['PATCH /repos/den/app/issues/comments/42', 'PATCH /repos/den/app/issues/comments/950', 'POST /repos/den/app/issues/7/comments']);
  } finally {
    rmSync(event, { force: true });
  }
});

test('a request that GitHub never answers, or stops answering, times out and says what to do', async () => {
  await withLimits({ apiSilenceSeconds: 0.2 }, async () => {
    for (const start of [undefined, '[{"id":1']) {
      await withApi((_, res) => start && res.write(start), async (api) => {
        const call = github(STAYFAST, api.env, 'issues: write');
        await assert.rejects(call('GET', '/list'), /^Error: GitHub API GET \/list timed out: nothing arrived for 0\.2 seconds\. Check the connection and githubstatus\.com, then run it again\.$/);
        await assert.rejects(call('POST', '/issues', {}), /GitHub API POST \/issues timed out/);
      });
    }
  });
});

test('a slow reply that keeps arriving never times out', async () => {
  await withLimits({ apiSilenceSeconds: 0.5 }, async () => {
    const text = JSON.stringify([{ id: 'é'.repeat(5) }]);
    const bytes = Buffer.from(text);
    await withApi(
      async (_, res) => {
        // One byte at a time, so letters are split too, over about twice the limit.
        for (const byte of bytes) {
          res.write(Buffer.of(byte));
          await new Promise((r) => setTimeout(r, 1000 / bytes.length));
        }
        res.end();
      },
      async (api) => assert.deepEqual(await github(STAYFAST, api.env, 'issues: write')('GET', '/list'), JSON.parse(text)),
    );
  });
});

/** A shallow clone whose origin is `url`, and the commit it's missing. */
function shallowApp(url: string) {
  const dir = makeApp();
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  setApp(dir, 'page / 3100\n');
  git(dir, 'commit', '-qam', 'change');
  const clone = join(dir, '..', 'clone');
  git(dir, 'clone', '-q', '--depth=1', `file://${dir}`, clone);
  git(clone, 'remote', 'set-url', 'origin', url);
  return { dir, clone, base };
}

test('fetching the base commit times out when the server goes silent, and says what to do', async () => {
  // ensureCommit blocks this process, so the silent server runs in its own.
  const server = spawn(process.execPath, ['-e', 'require("net").createServer(() => {}).listen(0, "127.0.0.1", function () { console.log(this.address().port) })'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((r) => server.stdout.once('data', (d) => r(Number(d))));
  try {
    const { clone, base } = shallowApp(`http://127.0.0.1:${port}/app.git`);
    git(clone, 'config', 'http.proxy', '');
    await withLimits({ gitSilenceSeconds: 1 }, async () => {
      assert.throws(() => ensureCommit(clone, base, () => {}), new RegExp(`Couldn't fetch the base commit ${base.slice(0, 7)}: git fetch timed out\\. Check the connection to the origin remote, .*fetch-depth: 0 in actions/checkout\\.\n.*too slow`));
    });
    await withLimits({ gitTotalSeconds: 0.3 }, async () => {
      assert.throws(() => ensureCommit(clone, base, () => {}), /git fetch was still running after 0\.005 minutes\. Check the connection/);
    });
  } finally {
    server.kill();
  }
});

test('the base commit is fetched when it\'s missing, and git\'s own reason is given when it can\'t be', () => {
  const { dir, clone, base } = shallowApp('/nowhere');
  assert.throws(() => ensureCommit(clone, base, () => {}), /Couldn't fetch the base commit [0-9a-f]{7}: fatal: '\/nowhere' does not appear to be a git repository/);
  git(clone, 'remote', 'set-url', 'origin', `file://${dir}`);
  const said: string[] = [];
  ensureCommit(clone, base, (m) => said.push(m));
  ensureCommit(clone, base, (m) => said.push(m));
  assert.deepEqual(said, [`Fetching ${base.slice(0, 7)}`]);
});

const failures: Record<string, (res: ServerResponse) => unknown> = {
  'a dropped connection': (res) => res.destroy(),
  'a connection dropped halfway': (res) => {
    res.writeHead(200, { 'content-length': 1000 }).write('[{"id":');
    setTimeout(() => res.destroy(), 20);
  },
  'a 502': (res) => res.writeHead(502).end('<html>'),
  silence: () => {},
};

test('a read that fails in a way that may pass gets two more tries', async () => {
  await withLimits({ apiSilenceSeconds: 0.2 }, async () => {
    for (const [what, fail] of Object.entries(failures)) {
      let failing = 2;
      await withApi((_, res) => (failing-- > 0 ? fail(res) : res.end('[1]')), async (api) => {
        assert.deepEqual(await github(STAYFAST, api.env, 'issues: write')('GET', '/list'), [1], what);
        assert.equal(api.calls.length, 3, what);
      });
      await withApi((_, res) => fail(res), async (api) => {
        await assert.rejects(github(STAYFAST, api.env, 'issues: write')('GET', '/list'), what);
        assert.equal(api.calls.length, 3, what);
      });
    }
  });
});

test('a write is never sent twice, however it fails', async () => {
  await withLimits({ apiSilenceSeconds: 0.2 }, async () => {
    for (const [what, fail] of Object.entries(failures)) {
      for (const method of ['POST', 'PATCH']) {
        await withApi((_, res) => fail(res), async (api) => {
          await assert.rejects(github(STAYFAST, api.env, 'issues: write')(method, '/issues', { title: 'x' }), what);
          assert.deepEqual(api.calls, [method], what);
        });
      }
    }
  });
});

test('a read that would fail the same way again isn\'t repeated', async () => {
  await withLimits({}, async () => {
    for (const answer of [403, 404, 422, 'not json']) {
      await withApi((_, res) => (typeof answer === 'number' ? res.writeHead(answer).end('{}') : res.end(answer)), async (api) => {
        await assert.rejects(github(STAYFAST, api.env, 'issues: write')('GET', '/list'), typeof answer === 'number' ? new RegExp(`returned ${answer}`) : SyntaxError);
        assert.equal(api.calls.length, 1);
      });
    }
    await assert.rejects(github(STAYFAST, { GITHUB_API_URL: 'nope' }, 'issues: write')('GET', '/list'), /Failed to parse URL/);
  });
});

test('fetching the base commit gets one more try after a dropped connection, and none when it can\'t work', async () => {
  const { dir, clone, base } = shallowApp('host:/app');
  git(clone, 'remote', 'set-url', 'origin', `host:${dir}`);
  git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  // Stands in for ssh: logs the try, says what `error` says while there are failures left, then connects.
  const ssh = join(dir, '..', 'ssh.sh');
  const log = join(dir, '..', 'tries');
  const tries = (failing: number, error: string) => {
    writeFileSync(log, '');
    writeFileSync(ssh, `echo try >> '${log}'\nif [ $(wc -l < '${log}') -le ${failing} ]; then echo '${error}' >&2; exit 255; fi\nshift\neval "$@"\n`);
    return () => readFileSync(log, 'utf8').split('\n').length - 1;
  };
  git(clone, 'config', 'core.sshCommand', `sh '${ssh}'`);
  git(clone, 'config', 'ssh.variant', 'simple');
  await withLimits({}, async () => {
    let count = tries(9, 'Connection reset by peer');
    assert.throws(() => ensureCommit(clone, base, () => {}), /Couldn't fetch the base commit [0-9a-f]{7}: Connection reset by peer/);
    assert.equal(count(), 2);
    count = tries(9, 'Permission denied (publickey).');
    assert.throws(() => ensureCommit(clone, base, () => {}), /Permission denied/);
    assert.equal(count(), 1);
    count = tries(1, 'Connection reset by peer');
    ensureCommit(clone, base, () => {});
    assert.equal(count(), 2);
    assert.equal(git(clone, 'cat-file', '-t', base).stdout.trim(), 'commit');
  });
});
