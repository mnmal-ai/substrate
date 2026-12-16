/**
 * In-memory EdgesStore. Spec: §4.6.
 *
 * Single process-scoped table, monotonic string ids (lexicographically sortable).
 * Tombstones are terminal; update is narrow (only lastSweptAt / blocked) and
 * runtime-checks the patch shape because strict types alone can't prevent
 * callers casting through `any`.
 */

import { randomUUID } from 'node:crypto';
import type {
  CanDeleteResult,
  Edge,
  EdgePatch,
  EdgeRef,
  EdgesStore,
  EdgeWriteInput
} from '@mnmal-ai/substrate-types';

export interface MemoryEdgesStoreOptions {
  now: () => Date;
}

const MUTABLE_PATCH_FIELDS = new Set(['id', 'lastSweptAt', 'blocked']);

// Type-tagged so string "5" and number 5 hash distinctly — this is the strict
// `id` equality the ref-keyed indexes and the batched-lookup Set rely on.
const refKey = (r: EdgeRef): string => `${r.ns}\u0000${r.type}\u0000${typeof r.id}\u0000${r.id}`;

export class MemoryEdgesStore implements EdgesStore {
  private edges: Map<string, Edge> = new Map();
  // Secondary indexes for the ref-keyed lookups: refKey(edge.to) /
  // refKey(edge.from) → edge ids. Tombstoned edges stay indexed (lookups filter
  // deletedAt); only dropEdges* or a tx rollback prunes them. The cold admin /
  // sweep reads stay full scans.
  readonly #toIndex: Map<string, Set<string>> = new Map();
  readonly #fromIndex: Map<string, Set<string>> = new Map();
  private readonly now: () => Date;
  private counter = 0;
  // Non-null while a tx is open: one step per change, run in reverse on
  // rollback. A nested `withTransaction` joins it — the outermost tx owns the
  // rollback point.
  #undo: Array<() => void> | null = null;

  /**
   * Memory-backed edges stores cannot enlist into any dataset's substrate
   * transaction — they own their own single Map with no shared storage
   * identity. Each instance advertises a unique id so the engine can
   * distinguish instances and fall back to its nested-tx path.
   */
  readonly txScopeId: string = `memory-edges:${randomUUID()}`;

  constructor(options: MemoryEdgesStoreOptions) {
    this.now = options.now;
  }

  /**
   * Generate a lexicographically-monotonic id. Real deployments use ULIDs; for
   * the reference in-memory store we just need "sortable + monotonic within a
   * process," which `ts-counter` delivers without pulling a dependency.
   */
  private nextId(): string {
    const ts = Date.now().toString(16).padStart(12, '0');
    const c = (this.counter++).toString(16).padStart(10, '0');
    return `${ts}-${c}`;
  }

  #bucket(index: Map<string, Set<string>>, key: string): Set<string> {
    let set = index.get(key);
    if (set === undefined) {
      set = new Set<string>();
      index.set(key, set);
    }
    return set;
  }

  #indexAdd(edge: Edge): void {
    this.#bucket(this.#toIndex, refKey(edge.to)).add(edge.id);
    this.#bucket(this.#fromIndex, refKey(edge.from)).add(edge.id);
  }

  #indexRemove(edge: Edge): void {
    this.#unindex(this.#toIndex, refKey(edge.to), edge.id);
    this.#unindex(this.#fromIndex, refKey(edge.from), edge.id);
  }

  #unindex(index: Map<string, Set<string>>, key: string, id: string): void {
    const ids = index.get(key);
    ids?.delete(id);
    if (ids?.size === 0) index.delete(key);
  }

  /**
   * Stores a changed edge, recording how to undo it. A stored edge is always
   * replaced, never changed in place: the undo log holds the old one.
   */
  #replace(prior: Edge, next: Edge): void {
    this.edges.set(prior.id, next);
    this.#undo?.push(() => this.edges.set(prior.id, prior));
  }

  /** Records the whole map before a drop, which reads every edge anyway. */
  #undoDrop(): void {
    if (this.#undo === null) return;
    const before = new Map(this.edges);
    this.#undo.push(() => {
      this.edges = before;
      this.#rebuildIndexes();
    });
  }

  /** Rebuild both indexes from `this.edges`. Used to undo a drop, which swaps
   * the edges map back to its copy from before. O(N) on the exceptional path. */
  #rebuildIndexes(): void {
    this.#toIndex.clear();
    this.#fromIndex.clear();
    for (const edge of this.edges.values()) this.#indexAdd(edge);
  }

  /**
   * Every read hands out a COPY, so a later `tombstone` / `update` cannot
   * rewrite a result the caller already holds (e.g. `canDelete`'s `blockedBy`
   * inside a `RestrictViolation`). Shallow is sufficient: `from` / `to` are
   * never mutated in place.
   */
  #copy(e: Edge): Edge {
    return { ...e };
  }

  /** Live (non-tombstoned) edges whose indexed ref equals `key`. */
  #liveByIndex(index: Map<string, Set<string>>, key: string): Edge[] {
    const ids = index.get(key);
    if (ids === undefined) return [];
    const out: Edge[] = [];
    for (const id of ids) {
      const e = this.edges.get(id);
      if (e !== undefined && e.deletedAt === undefined) out.push(this.#copy(e));
    }
    return out;
  }

  async write(input: EdgeWriteInput): Promise<Edge> {
    const edge: Edge = {
      id: this.nextId(),
      from: input.from,
      to: input.to,
      fieldName: input.fieldName,
      policy: input.policy,
      createdAt: this.now()
    };
    this.edges.set(edge.id, edge);
    this.#indexAdd(edge);
    this.#undo?.push(() => {
      this.edges.delete(edge.id);
      this.#indexRemove(edge);
    });
    return this.#copy(edge);
  }

  async writeMany(inputs: readonly EdgeWriteInput[]): Promise<Edge[]> {
    const out: Edge[] = [];
    for (const input of inputs) out.push(await this.write(input));
    return out;
  }

  async tombstoneMany(ids: readonly string[], at?: Date): Promise<void> {
    const stamp = at ?? this.now();
    for (const id of ids) await this.tombstone(id, stamp);
  }

  async tombstone(id: string, at?: Date): Promise<void> {
    const existing = this.edges.get(id);
    if (!existing) return;
    if (existing.deletedAt !== undefined) return;
    this.#replace(existing, { ...existing, deletedAt: at ?? this.now() });
  }

  async update(patch: EdgePatch): Promise<void> {
    for (const key of Object.keys(patch)) {
      if (!MUTABLE_PATCH_FIELDS.has(key)) {
        throw new Error(`EdgesStore.update: field '${key}' is immutable`);
      }
    }

    const existing = this.edges.get(patch.id);
    if (!existing) return;

    const next = { ...existing };
    if (patch.lastSweptAt !== undefined) next.lastSweptAt = patch.lastSweptAt;
    if (patch.blocked !== undefined) next.blocked = patch.blocked;
    this.#replace(existing, next);
  }

  async readNextBatch(
    cursorId: string | null,
    size: number
  ): Promise<{ edges: Edge[]; lastId: string | null }> {
    const sorted = [...this.edges.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    );
    const start = cursorId === null ? 0 : sorted.findIndex((e) => e.id > cursorId);
    const slice = start < 0 ? [] : sorted.slice(start, start + size);
    const last = slice[slice.length - 1];
    return { edges: slice.map((e) => this.#copy(e)), lastId: last ? last.id : null };
  }

  async findEdgesTo(ref: EdgeRef): Promise<Edge[]> {
    return this.#liveByIndex(this.#toIndex, refKey(ref));
  }

  async findEdgesToMany(refs: readonly EdgeRef[]): Promise<Edge[]> {
    return this.#liveByManyIndex(this.#toIndex, refs);
  }

  /** Live edges whose indexed ref matches ANY of `refs`, each edge once. */
  #liveByManyIndex(index: Map<string, Set<string>>, refs: readonly EdgeRef[]): Edge[] {
    const seen = new Set<string>();
    const out: Edge[] = [];
    for (const ref of refs) {
      const ids = index.get(refKey(ref));
      if (ids === undefined) continue;
      for (const id of ids) {
        if (seen.has(id)) continue;
        const e = this.edges.get(id);
        if (e !== undefined && e.deletedAt === undefined) {
          seen.add(id);
          out.push(this.#copy(e));
        }
      }
    }
    return out;
  }

  async findEdgesFrom(ref: EdgeRef): Promise<Edge[]> {
    return this.#liveByIndex(this.#fromIndex, refKey(ref));
  }

  async findEdgesFromMany(refs: readonly EdgeRef[]): Promise<Edge[]> {
    return this.#liveByManyIndex(this.#fromIndex, refs);
  }

  async canDelete(ref: EdgeRef): Promise<CanDeleteResult> {
    const blockedBy: Edge[] = [];
    for (const e of this.#liveByIndex(this.#toIndex, refKey(ref))) {
      if (e.policy === 'restrict') blockedBy.push(e);
    }
    return blockedBy.length === 0 ? { ok: true } : { ok: false, blockedBy };
  }

  async findBlocked(): Promise<Edge[]> {
    const out: Edge[] = [];
    for (const e of this.edges.values()) {
      if (e.deletedAt !== undefined) continue;
      if (e.blocked === true) out.push(this.#copy(e));
    }
    return out;
  }

  async findEdgesTouchingNamespace(namespace: string, limit: number): Promise<Edge[]> {
    const out: Edge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.deletedAt !== undefined) continue;
      if (edge.from.ns === namespace || edge.to.ns === namespace) {
        out.push(this.#copy(edge));
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async findEdgesTouchingType(namespace: string, type: string, limit: number): Promise<Edge[]> {
    const out: Edge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.deletedAt !== undefined) continue;
      const fromMatch = edge.from.ns === namespace && edge.from.type === type;
      const toMatch = edge.to.ns === namespace && edge.to.type === type;
      if (fromMatch || toMatch) {
        out.push(this.#copy(edge));
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async namespacesLinkedTo(namespace: string, type?: string): Promise<string[]> {
    const out = new Set<string>();
    for (const edge of this.edges.values()) {
      const fromMatch =
        edge.from.ns === namespace && (type === undefined || edge.from.type === type);
      const toMatch = edge.to.ns === namespace && (type === undefined || edge.to.type === type);
      if (fromMatch) out.add(edge.to.ns);
      if (toMatch) out.add(edge.from.ns);
    }
    out.delete(namespace);
    return [...out].sort();
  }

  async dropEdgesByNamespace(namespace: string, within?: readonly string[]): Promise<number> {
    const allowed = within === undefined ? null : new Set([namespace, ...within]);
    let count = 0;
    this.#undoDrop();
    for (const id of Array.from(this.edges.keys())) {
      const edge = this.edges.get(id);
      if (edge === undefined) continue;
      const fromMatch = edge.from.ns === namespace;
      const toMatch = edge.to.ns === namespace;
      if (farEndAllowed(edge, fromMatch, toMatch, allowed)) {
        this.edges.delete(id);
        this.#indexRemove(edge);
        count++;
      }
    }
    return count;
  }

  async dropEdgesByType(
    namespace: string,
    type: string,
    within?: readonly string[]
  ): Promise<number> {
    const allowed = within === undefined ? null : new Set([namespace, ...within]);
    let count = 0;
    this.#undoDrop();
    for (const id of Array.from(this.edges.keys())) {
      const edge = this.edges.get(id);
      if (edge === undefined) continue;
      const fromMatch = edge.from.ns === namespace && edge.from.type === type;
      const toMatch = edge.to.ns === namespace && edge.to.type === type;
      if (farEndAllowed(edge, fromMatch, toMatch, allowed)) {
        this.edges.delete(id);
        this.#indexRemove(edge);
        count++;
      }
    }
    return count;
  }

  /**
   * All-or-nothing writes. Spec §4.6, G1 §5.3.
   *
   * The memory store holds a single `edges` Map; tx routing goes through
   * `this`. Each change records how to undo it, and on throw those steps run in
   * reverse, so a transaction costs what it touches, not the size of the store.
   */
  async withTransaction<T>(fn: (tx: EdgesStore) => Promise<T>): Promise<T> {
    if (this.#undo !== null) {
      // Flattened re-entry: outer tx owns the rollback point. A throw here
      // unwinds to the outer `withTransaction` which performs the rollback.
      return fn(this);
    }

    const undo: Array<() => void> = [];
    this.#undo = undo;
    try {
      return await fn(this);
    } catch (err) {
      // Closed first, so undoing records nothing.
      this.#undo = null;
      for (const step of undo.reverse()) step();
      throw err;
    } finally {
      this.#undo = null;
    }
  }
}

/** Does a touching edge's far end fall in `allowed` (null: any)? */
function farEndAllowed(
  edge: Edge,
  fromMatch: boolean,
  toMatch: boolean,
  allowed: ReadonlySet<string> | null
): boolean {
  if (allowed === null) return fromMatch || toMatch;
  return (fromMatch && allowed.has(edge.to.ns)) || (toMatch && allowed.has(edge.from.ns));
}
