/**
 * Migration 0007: recall's vector columns use STORAGE MAIN, and vectors written before it move
 * out of TOAST, unchanged. pg-gated.
 */

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { embeddingsMigration } from '../src/migrations/0001_embeddings.js';
import { embeddingsNullableVectorMigration } from '../src/migrations/0004_embeddings_nullable_vector.js';
import { rowIdCollationMigration } from '../src/migrations/0005_row_id_collation.js';
import { embeddingChunksMigration } from '../src/migrations/0006_embedding_chunks.js';
import { vectorStorageMainMigration } from '../src/migrations/0007_vector_storage_main.js';

const POSTGRES_URL = process.env.POSTGRES_URL;

describe.skipIf(POSTGRES_URL === undefined)('0007_vector_storage_main', () => {
  let sql: ReturnType<typeof postgres>;
  const ctx = () => ({ sql, metric: () => {}, layout: null });
  const vec = (seed: number) =>
    `[${Array.from({ length: 768 }, (_, i) => Math.sin(seed + i)).join(',')}]`;
  const storageOf = async (table: string) =>
    (
      await sql`SELECT attstorage AS s FROM pg_attribute
        WHERE attrelid = to_regclass(${table}) AND attname = 'embedding'`
    )[0]?.s;
  const toastBytes = async (table: string) =>
    Number(
      (
        await sql`SELECT coalesce(pg_relation_size(nullif(reltoastrelid, 0)), 0) AS b
          FROM pg_class WHERE oid = to_regclass(${table})`
      )[0]?.b ?? 0
    );

  beforeAll(() => {
    sql = postgres(POSTGRES_URL as string, { onnotice: () => {} });
  });
  afterAll(async () => {
    await sql.end();
  });
  beforeEach(async () => {
    await sql`DROP TABLE IF EXISTS embedding_chunks, embeddings CASCADE`;
    for (const m of [
      embeddingsMigration(),
      embeddingsNullableVectorMigration(),
      rowIdCollationMigration(),
      embeddingChunksMigration()
    ]) {
      await m.apply(ctx());
    }
    for (let i = 0; i < 40; i++) {
      await sql.unsafe(
        `INSERT INTO embeddings (row_namespace, row_type, row_id, embedding, model)
         VALUES ('ns', 'T', 'r${i}', '${vec(i)}', 'm')`
      );
      await sql.unsafe(
        `INSERT INTO embedding_chunks (row_namespace, row_type, row_id, chunk_no, embedding, model)
         VALUES ('ns', 'T', 'r${i}', 0, '${vec(i + 100)}', 'm')`
      );
    }
    await sql.unsafe(
      `INSERT INTO embeddings (row_namespace, row_type, row_id, embedding, model) VALUES ('ns', 'T', 'marker', NULL, 'unindexable')`
    );
  });

  it('moves existing vectors inline, unchanged, on both tables', async () => {
    expect(await storageOf('embeddings')).toBe('e');
    expect(await toastBytes('embeddings')).toBeGreaterThan(0);
    const before = await sql`SELECT row_id, embedding::text AS v FROM embeddings ORDER BY row_id`;
    await vectorStorageMainMigration().apply(ctx());
    expect(await storageOf('embeddings')).toBe('m');
    expect(await storageOf('embedding_chunks')).toBe('m');
    const after = await sql`SELECT row_id, embedding::text AS v FROM embeddings ORDER BY row_id`;
    expect(after).toEqual(before);
    // VACUUM FULL keeps each value as it is stored, so what is left in TOAST is what still lives there.
    await sql`VACUUM FULL embeddings`;
    await sql`VACUUM FULL embedding_chunks`;
    expect(await toastBytes('embeddings')).toBe(0);
    expect(await toastBytes('embedding_chunks')).toBe(0);
  });

  it('is a no-op the second time', async () => {
    await vectorStorageMainMigration().apply(ctx());
    const once = await sql`SELECT xmin::text AS x FROM embeddings ORDER BY row_id`;
    await vectorStorageMainMigration().apply(ctx());
    expect(await sql`SELECT xmin::text AS x FROM embeddings ORDER BY row_id`).toEqual(once);
  });

  it('leaves a store with no recall tables alone', async () => {
    await sql`DROP TABLE IF EXISTS embedding_chunks, embeddings CASCADE`;
    await expect(vectorStorageMainMigration().apply(ctx())).resolves.toBeUndefined();
  });
});
