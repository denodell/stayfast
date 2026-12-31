import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { commentMarker, type Brand } from './brand.ts';
import type { StayfastConfig } from './config.ts';
import { childEnv } from './env.ts';
import { resolveRef } from './git.ts';
import { detectProject } from './project.ts';
import { formatDelta, formatValue, median } from './units.ts';
import { verify, type VerifyResult } from './verify.ts';
import { measureCurrent, quickPlugins } from './versions.ts';

export interface CiOptions {
  brand: Brand;
  config: StayfastConfig;
  /** Post or update a comment on the pull request. Needs GITHUB_TOKEN. */
  comment?: boolean;
  /** Compare against this commit instead of the pull request's base. */
  base?: string;
  env?: NodeJS.ProcessEnv;
  onStatus?: (message: string) => void;
}

export interface CiResult {
  markdown: string;
  /** 1 when something went over budget or got worse and the pull request gives no reason. */
  exitCode: number;
  /** The reason from a line in the pull request description, if there is one. */
  reason?: string;
  commentUrl?: string;
}

interface PullRequest {
  number: number;
  baseSha: string;
  body: string;
}

function pullRequestFrom(env: NodeJS.ProcessEnv): PullRequest | undefined {
  if (!env.GITHUB_EVENT_PATH) return undefined;
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    if (!pr?.base?.sha) return undefined;
    return { number: pr.number, baseSha: pr.base.sha, body: pr.body ?? '' };
  } catch {
    return undefined;
  }
}

/** A line such as "Bloatless: the chart has to render in the hero" allows a regression, with its reason. */
export function reasonFrom(brand: Brand, body: string): string | undefined {
  const m = new RegExp(`^\\s*${brand.name}:\\s*(.+?)\\s*$`, 'im').exec(body);
  return m?.[1] || undefined;
}

/**
 * The GitHub Action's work: compare the pull request with its base, write a summary,
 * keep one comment up to date, and fail when something goes over budget without a reason.
 */
export async function runCi(dir: string, options: CiOptions): Promise<CiResult> {
  const { brand } = options;
  const env = options.env ?? process.env;
  const status = options.onStatus ?? (() => {});
  const project = detectProject(dir, brand.command);
  const pr = pullRequestFrom(env);
  const base = options.base ?? pr?.baseSha;
  const reason = pr ? reasonFrom(brand, pr.body) : undefined;

  let markdown: string;
  let failing = 0;
  if (base) {
    ensureCommit(project.root, base, status);
    const result = await verify(project.root, { brand, config: options.config, base, tests: false, types: false, browser: false, onStatus: status });
    markdown = formatMarkdown(brand, result, reason);
    failing = result.metrics.filter((m) => m.overBudget).length;
  } else {
    // Not a pull request: report this commit's values against their budgets.
    const plugins = quickPlugins(options.config);
    const now = await measureCurrent(project.root, { brand, config: options.config, plugins, onStatus: status });
    const rows: string[] = [];
    for (const plugin of plugins) {
      for (const v of now.results[plugin.id]?.values ?? []) {
        const def = plugin.metrics.find((m) => m.id === v.metric)!;
        const value = median(v.samples);
        const budget = plugin.budgets?.find((b) => b.metric === def.id && b.subject === v.subject.key) ?? plugin.budgets?.find((b) => b.metric === def.id && b.subject === '*');
        const over = budget !== undefined && (def.better === 'lower' ? value > budget.max : value < budget.max);
        if (over) failing++;
        rows.push(`| ${def.name} | \`${v.subject.label}\` | ${formatValue(value, def.unit)} | ${budget === undefined ? '' : over ? `**over ${formatValue(budget.max, def.unit)}**` : formatValue(budget.max, def.unit)} |`);
      }
    }
    markdown = [commentMarker(brand), `### ${brand.name}`, '', '| Measurement | Page | Now | Budget |', '| --- | --- | ---: | ---: |', ...rows, '', footer(brand)].join('\n');
  }

  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + '\n');

  let commentUrl: string | undefined;
  if (options.comment && pr) {
    if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) status('Skipping the comment: GITHUB_TOKEN or GITHUB_REPOSITORY is missing');
    else commentUrl = await upsertComment(brand, env, pr.number, markdown);
  }
  return { markdown, exitCode: failing > 0 && !reason ? 1 : 0, ...(reason ? { reason } : {}), ...(commentUrl ? { commentUrl } : {}) };
}

/**
 * How long to wait before giving up. The silences start again whenever something arrives, so a slow
 * connection that's still working never reaches them, however big the reply. Tests shorten them.
 */
export const LIMITS = {
  /** GitHub ends an API request that takes it more than 10 seconds. */
  apiSilenceSeconds: 30,
  /** A server can be quiet for a while before it sends a big commit. */
  gitSilenceSeconds: 300,
  /** Git only notices silence over HTTP. This ends a fetch that hangs over SSH. */
  gitTotalSeconds: 3600,
  /** The wait before trying again. It doubles for the next try. */
  retrySeconds: 1,
};

const API_TRIES = 3;
/** A silent fetch takes five minutes to fail, so it only gets one more try. */
const GIT_TRIES = 2;
/** What git says about a dropped connection, a timeout or a 5xx. */
const TRANSIENT_GIT_ERROR = /too slow|timed out|timeout|RPC failed|disconnect|early EOF|empty reply|could not resolve host|failed to connect|couldn't connect|connection (reset|refused|closed)|returned error: 5\d\d/i;

/** actions/checkout fetches one commit by default, so fetch the base if it's missing. */
export function ensureCommit(root: string, sha: string, status: (m: string) => void) {
  if (resolveRef(root, sha)) return;
  status(`Fetching ${sha.slice(0, 7)}`);
  const silence = ['-c', 'http.lowSpeedLimit=1', '-c', `http.lowSpeedTime=${LIMITS.gitSilenceSeconds}`];
  let stderr = '';
  let tooLong = false;
  for (let n = 1; n <= GIT_TRIES; n++) {
    const res = spawnSync('git', [...silence, 'fetch', '--no-tags', '--depth=1', 'origin', sha], { cwd: root, encoding: 'utf8', env: childEnv(), timeout: LIMITS.gitTotalSeconds * 1000 });
    if (res.status === 0 && resolveRef(root, sha)) return;
    stderr = (res.stderr ?? '').trim();
    tooLong = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    if (tooLong || !TRANSIENT_GIT_ERROR.test(stderr)) break;
    if (n < GIT_TRIES) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LIMITS.retrySeconds * 1000);
  }
  const why =
    tooLong || /too slow|timed out|timeout/i.test(stderr)
      ? `git fetch ${tooLong ? `was still running after ${LIMITS.gitTotalSeconds / 60} minutes` : 'timed out'}. Check the connection to the origin remote, then run it again. If it keeps happening, fetch the commit first, such as with fetch-depth: 0 in actions/checkout.\n${stderr}`.trim()
      : stderr;
  throw new Error(`Couldn't fetch the base commit ${sha.slice(0, 7)}: ${why}`);
}

function footer(brand: Brand): string {
  return `<sub>[${brand.name}](${brand.homepage}) ${brand.version}</sub>`;
}

/** The pull request comment. Only subjects that changed are listed, so it stays short on big apps. */
export function formatMarkdown(brand: Brand, result: VerifyResult, reason?: string): string {
  const lines = [commentMarker(brand), `### ${brand.name}`, ''];
  const changed = result.metrics.filter((m) => m.before === undefined || m.after === undefined || m.worse || m.better || m.overBudget);
  if (changed.length === 0) {
    lines.push('No measured change.');
  } else {
    const hasBudgets = changed.some((m) => m.budget !== undefined);
    lines.push(`| Measurement | Page | Before | After | Change |${hasBudgets ? ' Budget |' : ''}`, `| --- | --- | ---: | ---: | ---: |${hasBudgets ? ' ---: |' : ''}`);
    for (const m of changed) {
      const u = m.metric.unit;
      const before = m.before === undefined ? 'new' : formatValue(m.before, u);
      const after = m.after === undefined ? 'removed' : formatValue(m.after, u);
      const change = m.before === undefined || m.after === undefined ? '' : formatDelta(m.delta, u, '−');
      const budget = !hasBudgets ? '' : m.budget === undefined ? ' |' : m.overBudget ? ` **over ${formatValue(m.budget, u)}** |` : ` ${formatValue(m.budget, u)} |`;
      lines.push(`| ${m.metric.name} | \`${m.subject.label}\` | ${before} | ${after} | ${change} |${budget}`);
    }
    const unchanged = result.metrics.length - changed.length;
    if (unchanged > 0) lines.push('', `${unchanged} other measurement${unchanged === 1 ? '' : 's'} didn't change.`);
  }

  const over = result.metrics.filter((m) => m.overBudget);
  if (over.length) {
    lines.push('');
    for (const m of over) {
      const what = m.wasOver ? `was already over its ${formatValue(m.budget!, m.metric.unit)} budget and got worse` : `went over its ${formatValue(m.budget!, m.metric.unit)} budget`;
      lines.push(`**${m.metric.name} on \`${m.subject.label}\` ${what}**, at ${formatValue(m.after!, m.metric.unit)}.`);
    }
    lines.push(
      '',
      reason
        ? `Allowed by the pull request description: “${reason}”`
        : `To allow it, add a line to the pull request description that starts with \`${brand.name}:\` and gives the reason.`,
    );
  }

  if (result.added.length) {
    lines.push('', '**New in this pull request**');
    for (const f of result.added) lines.push(`- ${f.finding.title}`);
  }
  if (result.fixed.length) {
    lines.push('', '**Fixed in this pull request**');
    for (const f of result.fixed) lines.push(`- ${f.finding.title}`);
  }
  lines.push('', footer(brand));
  return lines.join('\n');
}

/** A failure that may not happen again. */
class TransientError extends Error {}

/** fetch throws a TypeError for a dropped connection, and also for a bad URL, which will never work. */
const isTransient = (err: unknown) => err instanceof TransientError || (err instanceof TypeError && !!(err.cause as NodeJS.ErrnoException | undefined)?.code && !/URL/.test(err.message));

const MAX_PAGES = 10;
/** GitHub asks clients to go easy on requests at the same time, so only a few. */
const PAGES_AT_ONCE = 5;

/** A GitHub REST API caller. `permission` names what the workflow needs when GitHub answers 403. */
export function github(brand: Brand, env: NodeJS.ProcessEnv, permission: string) {
  const api = (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  const headers = {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': `${brand.command}/${brand.version}`,
    'x-github-api-version': '2022-11-28',
  };
  const send = async (method: string, path: string, payload?: object, signal?: AbortSignal): Promise<{ data: any; link: string }> => {
    const silence = new AbortController();
    const timer = setTimeout(() => silence.abort(), LIMITS.apiSilenceSeconds * 1000);
    try {
      const res = await fetch(`${api}${path}`, { method, headers, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.any([silence.signal, ...(signal ? [signal] : [])]) });
      if (!res.ok) {
        const hint = res.status === 403 ? ` The workflow needs "${permission}" permission.` : '';
        throw new (res.status >= 500 ? TransientError : Error)(`GitHub API ${method} ${path} returned ${res.status}.${hint}`);
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of res.body ?? []) {
        timer.refresh();
        chunks.push(chunk);
      }
      return { data: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))), link: res.headers.get('link') ?? '' };
    } catch (err) {
      if (!silence.signal.aborted) throw err;
      throw new TransientError(`GitHub API ${method} ${path} timed out: nothing arrived for ${LIMITS.apiSilenceSeconds} seconds. Check the connection and githubstatus.com, then run it again.`);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Only reads get another try. A write that seemed to fail may have gone through, and would post twice. */
  const request: typeof send = async (method, path, payload, signal) => {
    for (let n = 1; ; n++) {
      try {
        return await send(method, path, payload, signal);
      } catch (err) {
        if (method !== 'GET' || n === API_TRIES || !isTransient(err)) throw err;
        await sleep(LIMITS.retrySeconds * 1000 * 2 ** (n - 1), undefined, { signal });
      }
    }
  };
  const call = async (method: string, path: string, payload?: object): Promise<any> => (await request(method, path, payload)).data;

  /**
   * A list's pages in order, up to MAX_PAGES. When the first reply's Link header says how many there are,
   * the rest load PAGES_AT_ONCE at a time. Without that, each page loads after the one before.
   * Leaving the loop early cancels the pages still loading.
   */
  async function* pages(path: string): AsyncGenerator<any[]> {
    const stop = new AbortController();
    const get = (page: number) => request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, undefined, stop.signal);
    try {
      const first = await get(1);
      yield first.data;
      const last = Number(/[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.link)?.[1]) || undefined;
      const end = Math.min(last ?? MAX_PAGES, MAX_PAGES);
      let more = last !== undefined || first.data.length === 100;
      for (let page = 2; page <= end && more; ) {
        const batch = Array.from({ length: last ? Math.min(PAGES_AT_ONCE, end - page + 1) : 1 }, (_, i) => get(page + i));
        // A page that fails is reported when its turn comes, and not at all if the loop has ended by then.
        for (const reply of batch) reply.catch(() => {});
        for (const reply of batch) {
          const { data } = await reply;
          yield data;
          more = last !== undefined || data.length === 100;
        }
        page += batch.length;
      }
    } finally {
      stop.abort();
    }
  }
  return Object.assign(call, { pages });
}

/** Update the comment posted before, or post a new one. */
async function upsertComment(brand: Brand, env: NodeJS.ProcessEnv, issue: number, body: string): Promise<string> {
  const repo = env.GITHUB_REPOSITORY!;
  const call = github(brand, env, 'pull-requests: write');
  const marker = commentMarker(brand);
  let existing: any;
  for await (const comments of call.pages(`/repos/${repo}/issues/${issue}/comments`)) {
    existing = comments.find((c) => typeof c.body === 'string' && c.body.startsWith(marker));
    if (existing) break;
  }
  const saved = existing
    ? await call('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body })
    : await call('POST', `/repos/${repo}/issues/${issue}/comments`, { body });
  return saved.html_url;
}
