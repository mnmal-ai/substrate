/**
 * Chunk vectors (Todo #1527): a row scores by the best of its own vector and its chunks'. The same
 * cases run on the in-memory store always, and on Postgres when POSTGRES_URL is set.
 */

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EmbeddingsStore } from '../src/embeddings-store.js';
import { InMemoryEmbeddingsStore } from '../src/in-memory-embeddings-store.js';
import { PgEmbeddingsStore } from '../src/pg-embeddings-store.js';
import { putRows, truncateRows } from './_pg-rows.js';
import { applyEmbeddingsSchema } from './_recall-schema.js';

const POSTGRES_URL = process.env.POSTGRES_URL;
const NS = 'app';
const TYPE = 'Doc';
const MODEL = 'm:768';

/** Unit-length-ish vectors whose cosine falls as the seeds drift apart (cos of the seed gap). */
function vec(seed: number): Float32Array {
  return Float32Array.from({ length: 768 }, (_, i) => Math.sin(seed + i));
}

interface Harness {
  name: string;
  store: () => EmbeddingsStore;
  /** Makes rows exist, for a store that joins vectors to rows. */
  rows: (ids: string[]) => Promise<void>;
}

const harnesses: Harness[] = [];
let sql: ReturnType<typeof postgres> | undefined;
let mem: InMemoryEmbeddingsStore;
harnesses.push({ name: 'memory', store: () => mem, rows: async () => undefined });
if (POSTGRES_URL !== undefined) {
  harnesses.push({
    name: 'pg',
    store: () => new PgEmbeddingsStore({ sql: sql as ReturnType<typeof postgres> }),
    rows: async (ids) =>
      putRows(
        sql as ReturnType<typeof postgres>,
        ids.map((id) => ({ namespace: NS, type: TYPE, id, body: { id } }))
      )
  });
}

beforeAll(async () => {
  if (POSTGRES_URL === undefined) return;
  sql = postgres(POSTGRES_URL);
  await applyEmbeddingsSchema(sql);
});
afterAll(async () => {
  await sql?.end();
});
beforeEach(async () => {
  mem = new InMemoryEmbeddingsStore();
  if (sql !== undefined) {
    await sql`TRUNCATE TABLE embeddings CASCADE`;
    await truncateRows(sql);
  }
});

const knn = (store: EmbeddingsStore, k = 5, extra = {}) =>
  store.knnSearch({ namespace: NS, type: TYPE, model: MODEL, vector: vec(1), k, ...extra });
const ids = (hits: Array<{ row: Record<string, unknown> }>) => hits.map((h) => h.row.id);
const put = (
  store: EmbeddingsStore,
  id: string,
  vector: Float32Array,
  chunks?: Float32Array[],
  now?: Date
) =>
  store.upsert({
    rowNamespace: NS,
    rowType: TYPE,
    rowId: id,
    vector,
    model: MODEL,
    ...(chunks !== undefined ? { chunks } : {}),
    ...(now !== undefined ? { now } : {})
  });

describe.each(harnesses)('chunk vectors on $name', (h) => {
  it('finds a row by a chunk when its own vector is far, and keeps salience and the row vector', async () => {
    const store = h.store();
    await h.rows(['far', 'near']);
    await put(store, 'far', vec(10), [vec(1)]);
    await put(store, 'near', vec(1.3));
    const hits = await knn(store, 5, { returnVector: true });
    expect(ids(hits)).toEqual(['far', 'near']);
    expect(hits[0]?.score).toBeCloseTo(1, 4);
    expect(hits[0]?.salience).toBe(0);
    expect(hits[0]?.vector?.[0]).toBeCloseTo(vec(10)[0] as number, 4);
  });

  it('replaces a row`s chunks on upsert, and an older upsert leaves them', async () => {
    const store = h.store();
    await h.rows(['far', 'near']);
    await put(store, 'near', vec(1.3));
    await put(store, 'far', vec(10), [vec(1)], new Date('2026-01-02T00:00:00Z'));
    await put(store, 'far', vec(10), [], new Date('2026-01-01T00:00:00Z'));
    expect(ids(await knn(store))[0]).toBe('far');
    await put(store, 'far', vec(10), [], new Date('2026-01-03T00:00:00Z'));
    expect(ids(await knn(store))[0]).toBe('near');
  });

  it('drops chunks with the row`s vector on markUnindexable and delete', async () => {
    const store = h.store();
    await h.rows(['a', 'b']);
    await put(store, 'a', vec(10), [vec(1)]);
    await put(store, 'b', vec(10), [vec(1)]);
    await store.markUnindexable?.({ rowNamespace: NS, rowType: TYPE, rowId: 'a' });
    await store.delete({ rowNamespace: NS, rowType: TYPE, rowId: 'b' });
    expect(await knn(store)).toEqual([]);
  });

  it('returns k distinct rows when one row`s chunks crowd the nearest', async () => {
    const store = h.store();
    await h.rows(['many', 'b', 'c', 'd']);
    await put(
      store,
      'many',
      vec(10),
      Array.from({ length: 10 }, (_, j) => vec(1 + j * 0.001))
    );
    await put(store, 'b', vec(1.2));
    await put(store, 'c', vec(1.3));
    await put(store, 'd', vec(1.4));
    expect(ids(await knn(store, 3))).toEqual(['many', 'b', 'c']);
  });

  it('ignores chunks stored under another model', async () => {
    const store = h.store();
    await h.rows(['old']);
    await store.upsert({
      rowNamespace: NS,
      rowType: TYPE,
      rowId: 'old',
      vector: vec(10),
      chunks: [vec(1)],
      model: 'old:768'
    });
    expect(await knn(store)).toEqual([]);
  });

  it('fetchEmbeddings returns a row`s chunks only when asked', async () => {
    const store = h.store();
    await h.rows(['a']);
    await put(store, 'a', vec(10), [vec(1), vec(2)]);
    const ref = [{ namespace: NS, type: TYPE, id: 'a' }];
    const [plain] = await store.fetchEmbeddings(ref, MODEL);
    expect(plain).not.toHaveProperty('chunks');
    const [withChunks] = await store.fetchEmbeddings(ref, MODEL, { chunks: true });
    expect(withChunks?.chunks?.map((c) => c[0])).toEqual(
      [vec(1)[0], vec(2)[0]].map((x) => expect.closeTo(x as number, 4))
    );
  });
});

describe.skipIf(POSTGRES_URL === undefined)(
  'unfiltered knn on pg drops deleted rows after the scan',
  () => {
    it('still returns k live rows when the k nearest rows are deleted', async () => {
      const pg = new PgEmbeddingsStore({ sql: sql as ReturnType<typeof postgres> });
      const db = sql as ReturnType<typeof postgres>;
      const rowIds = ['d0', 'd1', 'd2', 'l0', 'l1', 'l2'];
      await putRows(
        db,
        rowIds.map((id) => ({
          namespace: NS,
          type: TYPE,
          id,
          body: { id },
          ...(id.startsWith('d') ? { deletedAt: new Date() } : {})
        }))
      );
      for (const [i, id] of rowIds.entries()) await put(pg, id, vec(1 + i * 0.05));
      expect(ids(await knn(pg, 3))).toEqual(['l0', 'l1', 'l2']);
      // A row filter keeps the join inside the scan, and still skips them.
      expect(
        ids(await knn(pg, 3, { rowFilter: { id: { in: ['d0', 'l0', 'l1', 'l2'] } } }))
      ).toEqual(['l0', 'l1', 'l2']);
    });
  }
);
