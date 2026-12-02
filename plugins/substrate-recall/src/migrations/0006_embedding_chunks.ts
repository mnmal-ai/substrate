/**
 * Creates `embedding_chunks`: the vectors of a long row's text windows (`chunkText`), beside the
 * row's own vector in `embeddings`. `knnSearch` scores a row by the best of the two; salience and
 * every other reader stay on `embeddings`.
 *
 * Takes the same dimension and HNSW settings as `embeddings`, so the two tables share a vector
 * space. `row_id` is `COLLATE "C"`, as `0005_row_id_collation` makes `embeddings.row_id`, and the
 * foreign key removes a row's chunks with its `embeddings` entry. Idempotent.
 */

import type { KernelMigration, KernelMigrationContext } from '@mnmal-ai/substrate-types';
import type postgres from 'postgres';
import {
  DEFAULT_DIM,
  DEFAULT_HNSW_EF_CONSTRUCTION,
  DEFAULT_HNSW_M,
  type EmbeddingsMigrationOptions
} from './0001_embeddings.js';

export function embeddingChunksMigration(opts: EmbeddingsMigrationOptions = {}): KernelMigration {
  const dimension = opts.dimension ?? DEFAULT_DIM;
  const hnswM = opts.hnswM ?? DEFAULT_HNSW_M;
  const hnswEfConstruction = opts.hnswEfConstruction ?? DEFAULT_HNSW_EF_CONSTRUCTION;
  for (const [name, value] of Object.entries({ dimension, hnswM, hnswEfConstruction })) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(
        `embeddingChunksMigration: ${name} must be a positive integer (got ${value})`
      );
    }
  }

  return {
    id: '0006_embedding_chunks',
    apply: async ({ sql }: KernelMigrationContext): Promise<void> => {
      if (sql === null) return;
      const s = sql as ReturnType<typeof postgres>;
      await s.unsafe(`
        CREATE TABLE IF NOT EXISTS embedding_chunks (
          row_namespace text                 NOT NULL,
          row_type      text                 NOT NULL,
          row_id        text COLLATE "C"     NOT NULL,
          chunk_no      int                  NOT NULL,
          embedding     vector(${dimension}) NOT NULL,
          model         text                 NOT NULL,
          PRIMARY KEY (row_namespace, row_type, row_id, chunk_no),
          FOREIGN KEY (row_namespace, row_type, row_id)
            REFERENCES embeddings (row_namespace, row_type, row_id) ON DELETE CASCADE
        )
      `);
      await s.unsafe(`
        CREATE INDEX IF NOT EXISTS embedding_chunks_hnsw
        ON embedding_chunks USING hnsw (embedding vector_cosine_ops)
        WITH (m = ${hnswM}, ef_construction = ${hnswEfConstruction})
      `);
    },
    rollback: async ({ sql }: KernelMigrationContext): Promise<void> => {
      if (sql === null) return;
      await (sql as ReturnType<typeof postgres>)`DROP TABLE IF EXISTS embedding_chunks`;
    }
  };
}
