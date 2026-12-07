import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { describe, expect, it } from 'vitest';
import { BLOCKS_NAME, blocksName, Gate, LIVE_PROPOSAL } from '../src/gate.js';
import { createNoopPubSub, createProposalsPlugin } from '../src/index.js';
import { isLiveProposal } from '../src/row-lock.js';
import { bootGated } from './_gate.js';

describe('Gate', () => {
  it('gates nothing by default', () => {
    const gate = new Gate({}, () => false);
    expect(gate.isGated('app')).toBe(false);
    expect(gate.gateNewNamespaces).toBe(false);
    expect(gate.approveCapability).toBe('substrate.approve');
    expect(gate.configured).toBe(false);
  });
  it('gates a listed namespace, every namespace for *, and one born gated', () => {
    expect(new Gate({ gatedNamespaces: ['app'] }, () => false).isGated('app')).toBe(true);
    expect(new Gate({ gatedNamespaces: ['app'] }, () => false).isGated('other')).toBe(false);
    expect(new Gate({ gatedNamespaces: ['*'] }, () => false).isGated('other')).toBe(true);
    expect(new Gate({}, (ns) => ns === 'born').isGated('born')).toBe(true);
  });
  it('never gates the control plane', () => {
    expect(new Gate({ gatedNamespaces: ['*'] }, () => true).isGated('_system_proposals')).toBe(
      false
    );
  });
  it('lists configured names that match no known namespace', () => {
    const gate = new Gate({ gatedNamespaces: ['*', 'app', 'ap'] }, () => false);
    expect(gate.unmatched(['app'])).toEqual(['ap']);
  });
  it('blocksName is false for archived, rejected and withdrawn rows', () => {
    expect(blocksName({ archived: false, status: 'awaiting' })).toBe(true);
    expect(blocksName({ archived: false })).toBe(true); // a row from before the gate
    expect(blocksName({ archived: true, status: 'applied' })).toBe(false);
    expect(blocksName({ archived: false, status: 'rejected' })).toBe(false);
    expect(blocksName({ archived: false, status: 'withdrawn' })).toBe(false);
  });
  it('BLOCKS_NAME selects exactly the rows blocksName holds a name for', async () => {
    const ds = new MemoryDataset({ namespace: 'app' });
    const statuses = [undefined, null, 'awaiting', 'applied', 'rejected', 'withdrawn'];
    const rows = [false, true].flatMap((archived) =>
      statuses.map((status) => ({
        typeName: 'X',
        archived,
        ...(status === undefined ? {} : { status })
      }))
    );
    const { ids } = await ds.write('TypeProposal', rows);
    const read = await ds.read('TypeProposal', { where: BLOCKS_NAME, limit: 100 });
    const want = ids.filter((_, i) => blocksName(rows[i] as Record<string, unknown>));
    expect(read.rows.map((r) => r.id).sort()).toEqual([...want].sort());
    expect(want).toHaveLength(4);
  });
  it('LIVE_PROPOSAL selects exactly the rows isLiveProposal holds live', async () => {
    const ds = new MemoryDataset({ namespace: 'app' });
    // A coined word's `earned` is never a live proposal status, in the predicate or the clause.
    const statuses = [undefined, null, 'awaiting', 'applied', 'rejected', 'withdrawn', 'earned'];
    const rows = [false, true].flatMap((applied) =>
      [false, true].flatMap((supersededByCode) =>
        [false, true].flatMap((archived) =>
          statuses.map((status) => ({
            typeName: 'X',
            applied,
            supersededByCode,
            archived,
            ...(status === undefined ? {} : { status })
          }))
        )
      )
    );
    const { ids } = await ds.write('TypeProposal', rows);
    const read = await ds.read('TypeProposal', { where: LIVE_PROPOSAL, limit: 100 });
    const want = ids.filter((_, i) => isLiveProposal(rows[i] as Record<string, unknown>));
    expect(read.rows.map((r) => r.id).sort()).toEqual([...want].sort());
    // Applied, not superseded, not archived, and no status, a null one or 'applied'.
    expect(want).toHaveLength(3);
  });
});

describe('gate configuration in the plugin', () => {
  it('refuses to construct with the gate on and the propose capability off', () => {
    expect(() =>
      createProposalsPlugin({
        ownedNamespaces: ['app'],
        pubsub: createNoopPubSub(),
        proposeCapability: '',
        gatedNamespaces: ['app']
      })
    ).toThrow(/gatedNamespaces.*proposeCapability/s);
  });
  it('refuses to construct with an empty approve capability, gated or not', () => {
    for (const gating of [{ gatedNamespaces: ['app'] }, { gateNewNamespaces: true }, {}]) {
      expect(() =>
        createProposalsPlugin({
          ownedNamespaces: ['app'],
          pubsub: createNoopPubSub(),
          approveCapability: '',
          ...gating
        })
      ).toThrow(/approveCapability/);
    }
  });
  it('warns once at start about a gated name that matches no namespace', async () => {
    const lines: string[] = [];
    await bootGated({ gatedNamespaces: ['ap'], log: (l) => lines.push(l) });
    expect(lines.filter((l) => l.includes("'ap'"))).toHaveLength(1);
  });
  it('reboots over the same datasets with an overridden config', async () => {
    const lines: string[] = [];
    const booted = await bootGated({ log: (l) => lines.push(l) });
    await booted.reboot({ gatedNamespaces: ['ap'], log: (l) => lines.push(l) });
    expect(lines.filter((l) => l.includes("'ap'"))).toHaveLength(1);
  });
});
