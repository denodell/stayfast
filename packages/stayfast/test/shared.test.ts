import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MeasureContext, MeasurementPlugin } from '../src/contract.ts';
import { cacheDir, measureCommit, measureCurrent, type MeasureOptions } from '../src/versions.ts';
import { git } from './app.ts';

test('a plugin gets one folder to share between every version of a project, and is told about --no-cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stayfast-shared-'));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), '{"name":"app"}');
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'first']]) git(root, ...args);

  const seen: MeasureContext[] = [];
  const plugin: MeasurementPlugin = {
    id: 'weight',
    name: 'Weight',
    metrics: [],
    needs: {},
    async measure(ctx) {
      seen.push(ctx);
      return { values: [], findings: [] };
    },
  };
  const brand = { name: 'Test', command: 'test', configKey: 'test', homepage: '', version: '1' };
  const options: MeasureOptions = { brand, config: { app: {}, reference: 'fresh', journeys: [], plugins: [plugin] } };
  await measureCommit(root, git(root, 'rev-parse', 'HEAD').stdout.trim(), options);
  writeFileSync(join(root, 'a.js'), '1');
  await measureCurrent(root, options);
  await measureCurrent(root, { ...options, noCache: true });

  assert.equal(seen.length, 3);
  assert.notEqual(seen[0]!.root, root, 'the commit is measured in a worktree');
  const shared = join(cacheDir(root, brand), 'shared', 'weight');
  assert.deepEqual(seen.map((c) => c.sharedDir), [shared, shared, shared]);
  assert.deepEqual(seen.map((c) => c.fresh), [undefined, undefined, true]);
});
