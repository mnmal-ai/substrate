/**
 * The sweep's retention stage: rows past a type's window are hard-deleted,
 * in batches, and rows inside it, tombstones and other types stay.
 */
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import type { NamespaceDefinition } from '@mnmal-ai/substrate-types';
import { afterEach, describe, expect, it } from 'vitest';
import { retentionBatch, runRetentionPurge } from '../src/retention-purge.js';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-06-01T00:00:00Z');
const daysAgo = (n: number): string => new Date(NOW - n * DAY_MS).toISOString();

const def = {
  namespace: 'app',
  types: {
    Read: {
      fields: { readAt: { kind: 'scalar', type: 'date', indexed: true } },
      retention: { field: 'readAt', days: 90 }
    },
    Kept: { fields: { readAt: { kind: 'scalar', type: 'date' } } }
  }
} as unknown as NamespaceDefinition;

describe('runRetentionPurge', () => {
  afterEach(() => {
    retentionBatch.size = 10_000;
    retentionBatch.maxPerType = 100;
  });

  it('hard-deletes only rows past the window, a batch at a time', async () => {
    retentionBatch.size = 2;
    const ds = new MemoryDataset({ namespace: 'app' });
    await ds.write(
      'Read',
      [200, 150, 120, 100, 91, 89, 30, 1].map((age) => ({ id: `r${age}`, readAt: daysAgo(age) }))
    );
    await ds.write('Kept', [{ id: 'old', readAt: daysAgo(400) }]);

    const purged = await runRetentionPurge([def], () => ds, NOW);

    expect(purged).toEqual({ 'app/Read': 5 });
    const left = await ds.read('Read', { includeDeleted: true });
    expect(left.rows.map((r) => r.id).sort()).toEqual(['r1', 'r30', 'r89']);
    expect((await ds.read('Kept', {})).rows).toHaveLength(1);
  });

  it('stops at the per-cycle batch budget and carries on next cycle', async () => {
    retentionBatch.size = 2;
    retentionBatch.maxPerType = 1;
    const ds = new MemoryDataset({ namespace: 'app' });
    await ds.write(
      'Read',
      [200, 150, 120].map((age) => ({ id: `r${age}`, readAt: daysAgo(age) }))
    );

    // Oldest first.
    expect(await runRetentionPurge([def], () => ds, NOW)).toEqual({ 'app/Read': 2 });
    expect((await ds.read('Read', {})).rows.map((r) => r.id)).toEqual(['r120']);
    expect(await runRetentionPurge([def], () => ds, NOW)).toEqual({ 'app/Read': 1 });
    expect(await runRetentionPurge([def], () => ds, NOW)).toEqual({});
  });
});
