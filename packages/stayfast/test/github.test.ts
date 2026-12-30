import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import { github } from '../src/ci.ts';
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
    await assert.rejects(readAll(api.env), /GitHub API GET \/list\?per_page=100&page=3 returned 500\./);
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
