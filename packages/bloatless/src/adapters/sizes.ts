import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliSize, type brotliOptions } from './shared.ts';

const FILE = 'brotli-sizes.json';
/** About 500 KB of JSON, and enough for several versions of a very large app. */
const LIMIT = 10_000;

/** Compressed sizes by content, saved between checks so only what changed is compressed again. */
export class SizeStore {
  private readonly dir: string | undefined;
  private readonly saved: Map<string, number>;
  /** The sizes this check needed, saved or new. */
  private readonly used = new Map<string, number>();
  private changed = false;

  /** Without a folder, or with `fresh`, every size is measured. */
  constructor(dir?: string, fresh = false) {
    this.dir = dir;
    this.saved = dir && !fresh ? read(join(dir, FILE)) : new Map();
  }

  async of(data: Buffer, options: ReturnType<typeof brotliOptions>): Promise<number> {
    // Another version of brotli, or other settings, can give another size.
    const key = createHash('sha256').update(`${process.versions.brotli} ${JSON.stringify(options)}\n`).update(data).digest('hex').slice(0, 32);
    let size = this.used.get(key) ?? this.saved.get(key);
    if (size === undefined) {
      size = await brotliSize(data, options);
      this.changed = true;
    }
    this.used.set(key, size);
    return size;
  }

  save(): void {
    if (!this.dir || !this.changed) return;
    const file = join(this.dir, FILE);
    // Written to the side and renamed, so a run that's killed or another one at the same time never leaves half a file.
    const partial = `${file}.${process.pid}-${randomBytes(3).toString('hex')}.tmp`;
    try {
      mkdirSync(this.dir, { recursive: true });
      removeAbandoned(this.dir);
      // Read again, because another run may have saved since. The most recently used go last, and the oldest are dropped.
      const sizes = read(file);
      for (const [key, size] of this.used) {
        sizes.delete(key);
        sizes.set(key, size);
      }
      writeFileSync(partial, JSON.stringify([...sizes].slice(-LIMIT)));
      renameSync(partial, file);
    } catch {
      // This check's sizes are right without it. The next one compresses these files again.
    }
  }
}

/** A missing or damaged file counts as empty, and so does a damaged entry. */
function read(file: string): Map<string, number> {
  try {
    const entries: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return new Map(Array.isArray(entries) ? entries.filter(isEntry) : []);
  } catch {
    return new Map();
  }
}

const isEntry = (e: unknown): e is [string, number] => Array.isArray(e) && typeof e[0] === 'string' && Number.isInteger(e[1]) && e[1] > 0;

/** Delete files left by runs that couldn't finish saving. */
function removeAbandoned(dir: string): void {
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.tmp'))) {
    const path = join(dir, name);
    const written = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (written < Date.now() - 3_600_000) rmSync(path, { force: true });
  }
}
