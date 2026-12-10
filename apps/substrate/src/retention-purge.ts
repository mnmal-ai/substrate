/**
 * The sweep's retention stage: hard-deletes the live rows of each type that
 * declares `retention` once its retention field is older than the window.
 * No tombstone is written and no write event fires.
 */

import type { Dataset, NamespaceDefinition } from '@mnmal-ai/substrate-types';

const MS_PER_DAY = 86_400_000;

/**
 * Rows per read-and-purge batch, and batches per type per cycle. The second
 * bounds how long one cycle holds the sweep lock when a type has a backlog;
 * the next cycle carries on. A test seam.
 */
export const retentionBatch = { size: 10_000, maxPerType: 100 };

/** Rows purged per `<namespace>/<Type>`, for the types that lost any. */
export async function runRetentionPurge(
  nsDefs: Iterable<NamespaceDefinition>,
  datasetFor: (namespace: string) => Dataset | undefined,
  now: number = Date.now()
): Promise<Record<string, number>> {
  const purged: Record<string, number> = {};
  for (const def of nsDefs) {
    const dataset = datasetFor(def.namespace);
    if (dataset === undefined) continue;
    for (const [type, typeDef] of Object.entries(def.types ?? {})) {
      const retention = typeDef.retention;
      if (retention === undefined) continue;
      const cutoff = new Date(now - retention.days * MS_PER_DAY).toISOString();
      let total = 0;
      for (let batch = 0; batch < retentionBatch.maxPerType; batch++) {
        // Oldest first, so the read follows the retention field's index.
        const { rows } = await dataset.read(type, {
          where: { [retention.field]: { lt: cutoff } },
          orderBy: [{ [retention.field]: 'asc' }],
          limit: retentionBatch.size
        });
        if (rows.length === 0) break;
        total += (
          await dataset.purge(
            type,
            rows.map((r) => r.id)
          )
        ).deleted;
        if (rows.length < retentionBatch.size) break;
      }
      if (total > 0) purged[`${def.namespace}/${type}`] = total;
    }
  }
  return purged;
}
