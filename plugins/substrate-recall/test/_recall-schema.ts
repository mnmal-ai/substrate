/**
 * Recall's embeddings tables as a booted store has them: migrations 0001, 0004, 0005, 0006 and 0007.
 * Idempotent, so every pg-gated suite can call it from its own setup whatever order files run in.
 */

import type postgres from 'postgres';
import { embeddingsMigration } from '../src/migrations/0001_embeddings.js';
import { embeddingsNullableVectorMigration } from '../src/migrations/0004_embeddings_nullable_vector.js';
import { rowIdCollationMigration } from '../src/migrations/0005_row_id_collation.js';
import { embeddingChunksMigration } from '../src/migrations/0006_embedding_chunks.js';
import { vectorStorageMainMigration } from '../src/migrations/0007_vector_storage_main.js';

export async function applyEmbeddingsSchema(sql: ReturnType<typeof postgres>): Promise<void> {
  for (const m of [
    embeddingsMigration(),
    embeddingsNullableVectorMigration(),
    rowIdCollationMigration(),
    embeddingChunksMigration(),
    vectorStorageMainMigration()
  ]) {
    await m.apply({ sql, metric: () => {}, layout: null });
  }
}
