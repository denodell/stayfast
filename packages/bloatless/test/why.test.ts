import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

const report = {
  metadata: { version: '0.15.0', integration: 'vite', brotli: true },
  resources: [
    { kind: 'asset', name: 'dist/index.js', type: 'script', uncompressed: 9000, brotli: 3000 },
    { kind: 'chunk', name: 'src/main.js', type: 'script', uncompressed: 1000, parent: 'dist/index.js' },
    { kind: 'chunk', name: 'node_modules/big/index.js', type: 'script', uncompressed: 8000, parent: 'dist/index.js' },
  ],
  connections: [
    { kind: 'entrypoint', source: 'dist/index.js', target: 'index.html' },
    { kind: 'import', source: 'index.html', target: 'src/main.js' },
    { kind: 'import', source: 'src/main.js', target: 'node_modules/big/index.js' },
  ],
};

test('why uses what check measured with other plugins, and on its own measures only the bundle', () => {
  const parent = mkdtempSync(join(tmpdir(), 'bloatless-why-'));
  const dir = join(parent, 'app');
  const log = join(parent, 'log.txt');
  const append = (word: string) => `appendFileSync(${JSON.stringify(log)}, '${word} ')`;
  mkdirSync(join(dir, 'src'), { recursive: true });
  const files = {
    'package.json': JSON.stringify({ name: 'app', type: 'module', scripts: { build: 'node build.mjs' }, devDependencies: { sonda: '0.15.0' } }),
    'src/main.js': "import 'big';",
    'build.mjs': `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('.sonda', { recursive: true });
writeFileSync('.sonda/sonda_0.json', ${JSON.stringify(JSON.stringify(report))});
${append('build')};`,
    'stayfast.config.mjs': `import { appendFileSync } from 'node:fs';
import { bloatless } from ${JSON.stringify(join(src, 'plugin.ts'))};
const slow = { id: 'slow', name: 'Slow', metrics: [], needs: { build: true }, measure() { ${append('slow')}; return { values: [], findings: [] }; } };
export default { plugins: [bloatless(), slow] };`,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const run = (...args: string[]) => {
    writeFileSync(log, '');
    const res = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(src, 'cli.ts'), ...args, dir], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(res.status, 0, res.stderr);
    return { out: res.stdout, work: readFileSync(log, 'utf8').trim() };
  };

  const alone = run('why', 'big');
  assert.match(alone.out, /src\/main\.js\n\s+-> big/);
  assert.equal(alone.work, 'build');

  writeFileSync(join(dir, 'src/main.js'), "import 'big'; // edited");
  assert.equal(run('--json').work, 'build slow');
  assert.deepEqual(run('why', 'big'), { out: alone.out, work: '' });
});
