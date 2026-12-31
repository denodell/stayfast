import type { ChunkNode, EntryNode, ModuleMap, ModuleNode } from './types.ts';

/**
 * Share each chunk's compressed size out across its modules, in proportion to
 * their uncompressed bytes. Compression doesn't split neatly per module, so
 * module figures are estimates; chunk and page totals stay exact.
 */
export function compressedShares(chunks: ChunkNode[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of chunks) {
    const total = Object.values(c.moduleBytes).reduce((a, b) => a + b, 0);
    if (total === 0) continue;
    // Inlined data: URLs aren't module code, so they don't count toward any module's share.
    const inline = (c.inlineData ?? []).reduce((a, d) => a + d.compressedBytes, 0);
    const available = Math.max(0, c.compressedBytes - inline);
    for (const [id, n] of Object.entries(c.moduleBytes)) {
      out.set(id, (out.get(id) ?? 0) + (n / total) * available);
    }
  }
  return out;
}

export class BuildGraph {
  readonly map: ModuleMap;
  readonly modules: Map<string, ModuleNode>;
  readonly staticOut = new Map<string, string[]>();
  readonly dynamicOut = new Map<string, string[]>();
  readonly staticIn = new Map<string, string[]>();
  readonly dynamicIn = new Map<string, string[]>();
  readonly chunksByFile: Map<string, ChunkNode>;
  /** Only the last page's, as keeping hundreds of pages' takes gigabytes. */
  routes?: Routes;

  constructor(map: ModuleMap) {
    this.map = map;
    this.modules = new Map(map.modules.map((m) => [m.id, m]));
    this.chunksByFile = new Map(map.chunks.map((c) => [c.file, c]));
    for (const e of map.imports) {
      push(e.dynamic ? this.dynamicOut : this.staticOut, e.from, e.to);
      push(e.dynamic ? this.dynamicIn : this.staticIn, e.to, e.from);
    }
  }

  page(entry: EntryNode): Page {
    return new Page(this, entry);
  }

  /** Every chunk no page loads up front. */
  lazyChunks(): ChunkNode[] {
    const initial = new Set(this.map.entries.flatMap((e) => e.initialChunks));
    return this.map.chunks.filter((c) => !initial.has(c.file));
  }
}

export class Page {
  readonly graph: BuildGraph;
  readonly entry: EntryNode;
  readonly chunks: ChunkNode[];
  /** Estimated compressed bytes per module on this page's first load. */
  readonly shares: Map<string, number>;
  readonly compressedBytes: number;
  readonly rawBytes: number;
  private reachCache?: Set<string>;

  constructor(graph: BuildGraph, entry: EntryNode) {
    this.graph = graph;
    this.entry = entry;
    this.chunks = entry.initialChunks
      .map((f) => graph.chunksByFile.get(f))
      .filter((c): c is ChunkNode => Boolean(c));
    this.shares = compressedShares(this.chunks);
    this.compressedBytes = this.chunks.reduce((a, c) => a + c.compressedBytes, 0);
    this.rawBytes = this.chunks.reduce((a, c) => a + c.rawBytes, 0);
  }

  get name(): string {
    return this.entry.name;
  }

  get hasGraph(): boolean {
    return this.graph.map.hasImportGraph && this.entry.modules.length > 0;
  }

  private get routes(): Routes {
    if (this.graph.routes?.page !== this) this.graph.routes = new Routes(this);
    return this.graph.routes;
  }

  /** Modules reachable from this page's entry through normal (non-lazy) imports. */
  reach(blocked?: (from: string, to: string) => boolean): Set<string> {
    if (!blocked && this.reachCache) return this.reachCache;
    const seen = new Set<string>(this.entry.modules);
    const queue = [...this.entry.modules];
    while (queue.length) {
      const from = queue.pop()!;
      for (const to of this.graph.staticOut.get(from) ?? []) {
        if (seen.has(to) || blocked?.(from, to)) continue;
        seen.add(to);
        queue.push(to);
      }
    }
    if (!blocked) this.reachCache = seen;
    return seen;
  }

  /**
   * How much leaves the first load if the given imports stopped being normal
   * imports: everything that can only be reached through them.
   *
   * `targets` are the modules those imports lead to. A module can only leave if
   * its shortest path from the entry goes through one of them, so naming them
   * saves walking the rest of the page.
   */
  dropIfBlocked(
    blocked: (from: string, to: string) => boolean,
    targets: Iterable<string> = this.reach(),
  ): { bytes: number; modules: string[] } {
    const { routes } = this;
    const { ids, number, imports } = routes;
    const AT_RISK = 1;
    const STAYS = 2;
    const state = new Uint8Array(ids.length);

    const atRisk: number[] = [];
    const risk = (n: number) => {
      if (state[n]) return;
      state[n] = AT_RISK;
      atRisk.push(n);
    };
    for (const id of targets) if (number.has(id)) risk(number.get(id)!);
    for (let i = 0; i < atRisk.length; i++) for (const n of routes.foundThrough(atRisk[i]!)) risk(n);

    // What stays: an entry, a module something outside still imports, and everything those import.
    const stays: number[] = [];
    const stay = (n: number) => {
      state[n] = STAYS;
      stays.push(n);
    };
    for (const id of this.entry.modules) if (state[number.get(id)!] === AT_RISK) stay(number.get(id)!);
    for (const n of atRisk) {
      if (state[n] === AT_RISK && routes.importers(n).some((from) => !state[from] && !blocked(ids[from]!, ids[n]!))) stay(n);
    }
    for (let i = 0; i < stays.length; i++) {
      const from = stays[i]!;
      for (const to of imports[from]!) if (state[to] === AT_RISK && !blocked(ids[from]!, ids[to]!)) stay(to);
    }

    // Add up in the order reach() found them, so the total rounds the same whatever the targets were.
    const modules: string[] = [];
    let bytes = 0;
    for (const n of Uint32Array.from(atRisk).sort()) {
      const share = state[n] === AT_RISK ? this.shares.get(ids[n]!) : undefined;
      if (share === undefined) continue;
      modules.push(ids[n]!);
      bytes += share;
    }
    return { bytes, modules };
  }

  /**
   * The shortest chain of imports from this page's entry to a matching module.
   * Normal imports only, unless `allowDynamic` is set.
   */
  path(match: (id: string) => boolean, allowDynamic = false): { chain: string[]; dynamicAt: Set<number> } | null {
    const prev = new Map<string, { from: string; dynamic: boolean } | null>();
    const queue: string[] = [];
    for (const e of this.entry.modules) {
      prev.set(e, null);
      queue.push(e);
    }
    let found: string | undefined;
    for (let i = 0; i < queue.length && !found; i++) {
      const from = queue[i]!;
      if (match(from)) {
        found = from;
        break;
      }
      const next: [string, boolean][] = (this.graph.staticOut.get(from) ?? []).map((t) => [t, false]);
      if (allowDynamic) next.push(...(this.graph.dynamicOut.get(from) ?? []).map((t): [string, boolean] => [t, true]));
      for (const [to, dynamic] of next) {
        if (prev.has(to)) continue;
        prev.set(to, { from, dynamic });
        queue.push(to);
      }
    }
    if (!found) return null;
    const chain: string[] = [];
    const dynamicHops: boolean[] = [];
    for (let cur: string | undefined = found; cur !== undefined; ) {
      chain.unshift(cur);
      const p = prev.get(cur);
      if (!p) break;
      dynamicHops.unshift(p.dynamic);
      cur = p.from;
    }
    const dynamicAt = new Set<number>();
    dynamicHops.forEach((d, i) => d && dynamicAt.add(i + 1));
    return { chain, dynamicAt };
  }
}

/** A page's modules as numbers, in the order reach() finds them, and the shortest path from the entry to each. */
class Routes {
  readonly page: Page;
  readonly ids: string[];
  readonly number: Map<string, number>;
  readonly imports: number[][];
  private readonly importersCache: number[][];
  /** Nearest the entry first, which puts the modules found through the same one next to each other. */
  private readonly nearest: number[];
  private readonly foundFrom: Uint32Array;
  private readonly foundTo: Uint32Array;

  constructor(page: Page) {
    this.page = page;
    this.ids = [...page.reach()];
    this.number = new Map(this.ids.map((id, n) => [id, n]));
    this.imports = this.ids.map((id) => (page.graph.staticOut.get(id) ?? []).map((to) => this.number.get(to)!));

    this.importersCache = new Array(this.ids.length);

    this.nearest = [...new Set(page.entry.modules)].map((id) => this.number.get(id)!);
    this.foundFrom = new Uint32Array(this.ids.length);
    this.foundTo = new Uint32Array(this.ids.length);
    const seen = new Uint8Array(this.ids.length);
    for (const n of this.nearest) seen[n] = 1;
    for (let i = 0; i < this.nearest.length; i++) {
      const from = this.nearest[i]!;
      this.foundFrom[from] = this.nearest.length;
      for (const to of this.imports[from]!) {
        if (seen[to]) continue;
        seen[to] = 1;
        this.nearest.push(to);
      }
      this.foundTo[from] = this.nearest.length;
    }
  }

  /** The modules whose shortest path has this one just before them. */
  foundThrough(n: number): number[] {
    return this.nearest.slice(this.foundFrom[n], this.foundTo[n]);
  }

  /** The modules on this page that import this one. */
  importers(n: number): number[] {
    return (this.importersCache[n] ??= (this.page.graph.staticIn.get(this.ids[n]!) ?? [])
      .map((id) => this.number.get(id))
      .filter((from) => from !== undefined));
  }
}

function push(m: Map<string, string[]>, k: string, v: string) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}
