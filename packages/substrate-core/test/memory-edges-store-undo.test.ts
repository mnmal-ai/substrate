import type { EdgeWriteInput } from '@mnmal-ai/substrate-types';
import { describe, expect, it, vi } from 'vitest';
import { MemoryEdgesStore } from '../src/memory-edges-store.js';

const edge = (from: string, to: string, toType = 'Project'): EdgeWriteInput => ({
  from: { ns: 'n', type: 'Todo', id: from },
  to: { ns: 'n', type: toType, id: to },
  fieldName: 'project',
  policy: 'restrict'
});
const mkStore = () => new MemoryEdgesStore({ now: () => new Date('2026-01-01T00:00:00Z') });

describe('MemoryEdgesStore.withTransaction undo log', () => {
  it('copies no edge the transaction does not touch', async () => {
    const store = mkStore();
    for (let i = 0; i < 1000; i++) await store.write(edge(`t${i}`, 'p'));
    const set = vi.spyOn(Map.prototype, 'set');
    let calls: number;
    try {
      await store.withTransaction(async () => {});
      calls = set.mock.calls.length;
    } finally {
      set.mockRestore();
    }
    expect(calls).toBeLessThan(100);
  });

  it('undoes writes, updates, tombstones and drops, in reverse', async () => {
    const store = mkStore();
    const a = await store.write(edge('a', 'p'));
    const b = await store.write(edge('b', 'u', 'User'));
    const c = await store.write(edge('c', 'p'));
    const before = await store.readNextBatch(null, 100);

    await expect(
      store.withTransaction(async (tx) => {
        await tx.update({ id: b.id, blocked: true });
        await tx.write(edge('d', 'p'));
        await tx.tombstone(a.id);
        await tx.dropEdgesByType('n', 'Project');
        await tx.tombstone(b.id);
        await tx.write(edge('e', 'p'));
        await tx.dropEdgesByNamespace('n');
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');

    expect(await store.readNextBatch(null, 100)).toEqual(before);
    const ids = async (type: string, id: string) =>
      (await store.findEdgesTo({ ns: 'n', type, id })).map((e) => e.id);
    expect(await ids('Project', 'p')).toEqual([a.id, c.id]);
    expect(await ids('User', 'u')).toEqual([b.id]);
    expect(await store.findEdgesFrom({ ns: 'n', type: 'Todo', id: 'd' })).toEqual([]);
  });
});
