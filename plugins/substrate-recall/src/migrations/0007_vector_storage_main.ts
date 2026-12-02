/**
 * Stores recall's vectors inline: `embeddings.embedding` and `embedding_chunks.embedding` get
 * STORAGE MAIN, and existing vectors are rewritten so they move out of TOAST.
 *
 * pgvector's default storage is EXTERNAL, so a 768-dimension vector (~3 KB) lived out of line and
 * every distance in a search fetched it from TOAST: on the fleet store a search read ~26,000
 * buffers for ~2,800 vectors. MAIN keeps a vector in its row unless the row cannot fit a page.
 *
 * Changing the storage only affects new values, and an UPDATE that sets a column to itself keeps
 * the old TOAST pointer, so each vector is rewritten through text (exact for float4). The space
 * the old values held is reclaimed by vacuum. Idempotent: a column already MAIN is left alone,
 * and so is a table that does not exist.
 */

import type { KernelMigration, KernelMigrationContext } from '@mnmal-ai/substrate-types';
import type postgres from 'postgres';

const TABLES = ['embeddings', 'embedding_chunks'] as const;

export function vectorStorageMainMigration(): KernelMigration {
  return {
    id: '0007_vector_storage_main',
    apply: async ({ sql }: KernelMigrationContext): Promise<void> => {
      if (sql === null) return;
      const s = sql as ReturnType<typeof postgres>;
      for (const table of TABLES) {
        const [col] = await s<{ storage: string }[]>`
          SELECT a.attstorage AS storage
          FROM pg_catalog.pg_attribute a
          WHERE a.attrelid = to_regclass(${table}) AND a.attname = 'embedding' AND NOT a.attisdropped
        `;
        if (col === undefined || col.storage === 'm') continue;
        await s.unsafe(`ALTER TABLE ${table} ALTER COLUMN embedding SET STORAGE MAIN`);
        await s.unsafe(
          `UPDATE ${table} SET embedding = (embedding::text)::vector WHERE embedding IS NOT NULL`
        );
      }
    },
    rollback: async ({ sql }: KernelMigrationContext): Promise<void> => {
      if (sql === null) return;
      const s = sql as ReturnType<typeof postgres>;
      for (const table of TABLES) {
        await s.unsafe(
          `ALTER TABLE IF EXISTS ${table} ALTER COLUMN embedding SET STORAGE EXTERNAL`
        );
      }
    }
  };
}
