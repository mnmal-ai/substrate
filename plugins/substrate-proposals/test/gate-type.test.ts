/**
 * In a gated namespace `propose_type` stores the proposal as `awaiting` and
 * stops; `approve_proposal` applies it, `reject_proposal` and
 * `withdraw_proposal` close it and free the name.
 */

import { randomUUID } from 'node:crypto';
import type { Engine } from '@mnmal-ai/substrate-core';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext, Row } from '@mnmal-ai/substrate-types';
import { describe, expect, it } from 'vitest';
import type { PubSub } from '../src/config.js';
import { ADMIN, APPROVER, as, bootGated, PROPOSER } from './_gate.js';

const GATED = { gatedNamespaces: ['app'] };
/** The plugin's clock where a test fixes it: every decision is stamped by it. */
const CLOCK = new Date('2026-06-01T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string' };
const ROW = {
  id: true,
  shortId: true,
  typeName: true,
  status: true,
  applied: true,
  archived: true,
  proposedBy: true,
  decidedBy: true,
  decidedAt: true,
  decisionReason: true,
  indexesJson: true
};

type Ctx = Partial<RequestContext>;

/** `app/propose_type` of `typeName` with one string field `t` (plus `extra`); the envelope. */
function sendPropose(
  engine: Engine,
  typeName: string,
  who: Ctx = PROPOSER,
  extra: Record<string, unknown> = {},
  ns = 'app'
) {
  return engine.mutate({
    ctx: who,
    frame: {
      [`${ns}/propose_type`]: { params: { typeName, fields: { t: STRING }, ...extra }, fields: ROW }
    }
  });
}

/** As {@link sendPropose}, expecting success; the reply row. */
async function propose(
  engine: Engine,
  typeName: string,
  who: Ctx = PROPOSER,
  extra: Record<string, unknown> = {}
): Promise<Row> {
  const env = await sendPropose(engine, typeName, who, extra);
  expect(env.errors).toBeUndefined();
  return env.data?.['app/propose_type'] as Row;
}

/** `app/<op>_proposal` with `params`; the envelope. */
function decide(
  engine: Engine,
  op: 'approve' | 'reject' | 'withdraw',
  who: Ctx,
  params: Record<string, unknown>
) {
  return engine.mutate({ ctx: who, frame: { [`app/${op}_proposal`]: { params, fields: ROW } } });
}

async function read(ds: MemoryDataset, id: unknown): Promise<Row> {
  const row = (await ds.read('TypeProposal', { id: id as string })).rows[0];
  if (row === undefined) throw new Error(`no TypeProposal ${String(id)}`);
  return row;
}

/** A pubsub that records every notification. */
function recording(): { pubsub: PubSub; notes: string[] } {
  const notes: string[] = [];
  return {
    notes,
    pubsub: {
      listen: async () => {},
      notify: async (channel, payload) => {
        notes.push(`${channel}:${payload}`);
      }
    }
  };
}

describe('a type proposal in a gated namespace', () => {
  it('a gated propose stores the proposal and changes nothing else', async () => {
    const { pubsub, notes } = recording();
    const { engine } = await bootGated({ ...GATED, pubsub });
    const before = engine.schemaFor('app').schemaVersion;
    const row = await propose(engine, 'Shipment');
    expect(row).toMatchObject({ status: 'awaiting', applied: false, proposedBy: 'agent' });
    expect(row.shortId).toBeDefined();
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
    expect(engine.schemaFor('app').schemaVersion).toBe(before);
    expect(notes).toEqual([]);
    const use = await engine.mutate({
      ctx: PROPOSER,
      frame: { 'app/createShipment': { params: { t: 'x' }, fields: { id: true } } }
    });
    expect(use.errors?.[0]?.code).toBe('unknown_name');
  });

  it('approval applies it and records who decided', async () => {
    const { pubsub, notes } = recording();
    const { engine } = await bootGated({ ...GATED, pubsub, now: () => CLOCK });
    const row = await propose(engine, 'Shipment');
    const env = await engine.mutate({
      ctx: APPROVER,
      frame: {
        'app/approve_proposal': {
          params: { id: row.id, reason: 'fine' },
          fields: {
            status: true,
            applied: true,
            decidedBy: true,
            decidedAt: true,
            decisionReason: true
          }
        }
      }
    });
    expect(env.errors).toBeUndefined();
    const approved = env.data?.['app/approve_proposal'] as Row;
    expect(approved).toMatchObject({
      status: 'applied',
      applied: true,
      decidedBy: 'owner',
      decidedAt: CLOCK,
      decisionReason: 'fine'
    });
    expect(engine.schemaFor('app').types.Shipment).toBeDefined();
    expect(notes).toEqual([`_substrate_proposals_app:${String(row.id)}`]);
    const use = await engine.mutate({
      ctx: PROPOSER,
      frame: { 'app/createShipment': { params: { t: 'x' }, fields: { id: true } } }
    });
    expect(use.errors).toBeUndefined();
  });

  it('an approved type matches an ungated one apart from the decision fields', async () => {
    const plain = await bootGated();
    const direct = await propose(plain.engine, 'Shipment');
    const gated = await bootGated(GATED);
    const row = await propose(gated.engine, 'Shipment');
    const env = await decide(gated.engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors).toBeUndefined();
    expect(gated.engine.schemaFor('app').types.Shipment).toEqual(
      plain.engine.schemaFor('app').types.Shipment
    );
    expect(gated.engine.schemaFor('app').schemaVersion).toBe(
      plain.engine.schemaFor('app').schemaVersion
    );
    const same = ['typeName', 'fieldsJson', 'applied', 'status', 'resultingSchemaVersion'];
    const pick = (r: Row) => Object.fromEntries(same.map((k) => [k, r[k]]));
    expect(pick(await read(gated.app, row.id))).toEqual(pick(await read(plain.app, direct.id)));
  });

  it('approval applies the declared order, indexes, size and actions from the row', async () => {
    const { engine } = await bootGated(GATED);
    const indexes = [{ fields: ['t'] }];
    const actions = { mark: { past: 'marked', set: { t: 'x' } } };
    const row = await propose(engine, 'Shipment', PROPOSER, {
      fields: { t: STRING, n: { kind: 'scalar', type: 'number' } },
      indexes,
      orderedBy: { n: 'asc' },
      expectedSize: 'large',
      actions
    });
    expect(engine.registryFor('app')?.get('Shipment')).toBeUndefined();
    const env = await decide(engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors).toBeUndefined();
    expect(engine.registryFor('app')?.get('Shipment')).toMatchObject({
      indexes,
      orderedBy: { n: 'asc' },
      expectedSize: 'large',
      actions
    });
  });

  it.each([
    [
      'holds both capabilities and admin',
      ['read', 'mutate', 'substrate.propose', 'substrate.approve', 'admin']
    ],
    [
      'holds approve alone besides propose',
      ['read', 'mutate', 'substrate.propose', 'substrate.approve']
    ]
  ])('the proposer cannot approve, whatever it holds (%s)', async (_n, caps) => {
    const { engine, app } = await bootGated(GATED);
    const both = as('agent', caps);
    const row = await propose(engine, 'Shipment', both);
    const env = await decide(engine, 'approve', both, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('self_approval');
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('approval and rejection need the approve capability', async () => {
    const { engine, app } = await bootGated(GATED);
    const other = as('other', ['read', 'mutate', 'substrate.propose']);
    const row = await propose(engine, 'Shipment', other);
    const approve = await decide(engine, 'approve', PROPOSER, { id: row.id });
    expect(approve.errors?.[0]?.code).toBe('policy_denied');
    const reject = await decide(engine, 'reject', PROPOSER, { id: row.id, reason: 'no' });
    expect(reject.errors?.[0]?.code).toBe('policy_denied');
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('reject needs a reason, records it, and frees the name', async () => {
    const { engine, app } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    for (const params of [{ id: row.id }, { id: row.id, reason: '  ' }]) {
      const env = await decide(engine, 'reject', APPROVER, params);
      expect(env.errors?.[0]?.code).toBe('reason_required');
    }
    expect((await read(app, row.id)).status).toBe('awaiting');

    const env = await decide(engine, 'reject', APPROVER, { id: row.id, reason: 'too broad' });
    expect(env.errors).toBeUndefined();
    const rejected = env.data?.['app/reject_proposal'] as Row;
    expect(rejected).toMatchObject({
      status: 'rejected',
      applied: false,
      archived: false,
      decisionReason: 'too broad',
      decidedBy: 'owner'
    });
    expect(rejected.decidedAt).toBeDefined();
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();

    const again = await propose(engine, 'Shipment');
    expect(again.status).toBe('awaiting');
    expect(again.id).not.toBe(row.id);
  });

  it('only the proposer can withdraw, and withdrawing frees the name', async () => {
    const { engine, app } = await bootGated({ ...GATED, now: () => CLOCK });
    const row = await propose(engine, 'Shipment');
    const other = as('other', ['read', 'mutate', 'substrate.propose']);
    const denied = await decide(engine, 'withdraw', other, { id: row.id });
    expect(denied.errors?.[0]?.code).toBe('not_proposer');
    // Withdrawing needs the propose capability, which the approver does not hold.
    const approver = await decide(engine, 'withdraw', APPROVER, { id: row.id });
    expect(approver.errors?.[0]?.code).toBe('policy_denied');
    expect((await read(app, row.id)).status).toBe('awaiting');

    const env = await decide(engine, 'withdraw', PROPOSER, { id: row.id });
    expect(env.errors).toBeUndefined();
    const withdrawn = env.data?.['app/withdraw_proposal'] as Row;
    // Stamped as every decision is: by the withdrawing key, on the plugin's clock; not archived.
    expect(withdrawn).toMatchObject({
      status: 'withdrawn',
      decidedBy: 'agent',
      decidedAt: CLOCK,
      archived: false
    });
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();

    const again = await propose(engine, 'Shipment');
    expect(again.status).toBe('awaiting');
  });

  it('a second proposal for an awaiting name is refused', async () => {
    const { engine } = await bootGated(GATED);
    await propose(engine, 'Shipment');
    const other = as('other', ['read', 'mutate', 'substrate.propose']);
    for (const who of [PROPOSER, other]) {
      const env = await sendPropose(engine, 'Shipment', who);
      expect(env.errors?.[0]?.code).toBe('type_already_proposed');
    }
  });

  it('a decided proposal cannot be decided again', async () => {
    const { engine } = await bootGated(GATED);
    const approved = await propose(engine, 'Approved');
    const rejected = await propose(engine, 'Rejected');
    const withdrawn = await propose(engine, 'Withdrawn');
    expect((await decide(engine, 'approve', APPROVER, { id: approved.id })).errors).toBeUndefined();
    expect(
      (await decide(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' })).errors
    ).toBeUndefined();
    expect(
      (await decide(engine, 'withdraw', PROPOSER, { id: withdrawn.id })).errors
    ).toBeUndefined();

    for (const row of [approved, rejected, withdrawn]) {
      const again = [
        await decide(engine, 'approve', APPROVER, { id: row.id }),
        await decide(engine, 'reject', APPROVER, { id: row.id, reason: 'no' }),
        await decide(engine, 'withdraw', PROPOSER, { id: row.id })
      ];
      expect(again.map((env) => env.errors?.[0]?.code)).toEqual([
        'not_awaiting',
        'not_awaiting',
        'not_awaiting'
      ]);
    }
    expect(engine.schemaFor('app').types.Rejected).toBeUndefined();
    expect(engine.schemaFor('app').types.Withdrawn).toBeUndefined();
  });

  it('approval is refused when the world moved, and the row stays awaiting', async () => {
    const { engine, app, reboot } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    // An applied definition of the same name, written past the engine, live after a restart.
    await app.write('TypeProposal', [
      {
        typeName: 'Shipment',
        fieldsJson: JSON.stringify({ u: STRING }),
        proposedBy: 'root',
        proposedAt: new Date(),
        proposedReason: '',
        applied: true,
        appliedAt: new Date(),
        resultingSchemaVersion: null,
        supersededByCode: false,
        archived: false,
        status: 'applied'
      }
    ]);
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Shipment).toBeDefined();
    const env = await decide(restarted, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('type_already_exists');
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('the approver needs no read where the crossRefs point; the proposer still does', async () => {
    const datasets = [
      new MemoryDataset({ namespace: 'app' }),
      new MemoryDataset({ namespace: 'other' }),
      new MemoryDataset({ namespace: '_system_proposals' })
    ];
    const { engine, app } = await bootGated(
      { ownedNamespaces: ['app', 'other'], gatedNamespaces: ['app'] },
      datasets
    );
    // `other` is not gated, so Carrier applies at once.
    const carrier = await sendPropose(engine, 'Carrier', PROPOSER, {}, 'other');
    expect(carrier.errors).toBeUndefined();
    const fields = { t: STRING, carrier: { kind: 'crossRef', ns: 'other', type: 'Carrier' } };
    const grantedIn = (id: string, app: string[]): Ctx => ({
      ...as(id, []),
      identity: { id, tokenId: id, grants: { app } }
    });

    const blind = grantedIn('blind', ['read', 'mutate', 'substrate.propose']);
    const refused = await sendPropose(engine, 'Shipment', blind, { fields });
    expect(refused.errors?.[0]?.message).toContain("you cannot read namespace 'other'");

    const row = await propose(engine, 'Shipment', PROPOSER, { fields });
    const approver = grantedIn('owner', ['read', 'mutate', 'substrate.approve']);
    const env = await decide(engine, 'approve', approver, { id: row.id });
    expect(env.errors).toBeUndefined();
    expect(engine.schemaFor('app').types.Shipment).toBeDefined();
    expect(await read(app, row.id)).toMatchObject({ status: 'applied', decidedBy: 'owner' });
  });

  it('approval is refused when a referenced type is gone, and the row stays awaiting', async () => {
    const { engine, app, reboot } = await bootGated(GATED);
    const carrier = await propose(engine, 'Carrier');
    expect((await decide(engine, 'approve', APPROVER, { id: carrier.id })).errors).toBeUndefined();
    const row = await propose(engine, 'Shipment', PROPOSER, {
      fields: { t: STRING, carrier: { kind: 'crossRef', ns: 'app', type: 'Carrier' } }
    });
    const archived = await engine.mutate({
      ctx: ADMIN,
      frame: {
        'app/updateTypeProposal': {
          params: { id: carrier.id, archived: true },
          fields: { id: true }
        }
      }
    });
    expect(archived.errors).toBeUndefined();
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Carrier).toBeUndefined();
    const env = await decide(restarted, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('invalid_field_spec');
    expect(restarted.schemaFor('app').types.Shipment).toBeUndefined();
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('a re-proposal after a rejection may declare indexes without substrate.index', async () => {
    const { engine } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    expect(
      (await decide(engine, 'reject', APPROVER, { id: row.id, reason: 'no' })).errors
    ).toBeUndefined();
    const indexes = [{ fields: ['t'] }];
    const again = await propose(engine, 'Shipment', PROPOSER, { indexes });
    expect(again).toMatchObject({ status: 'awaiting', indexesJson: JSON.stringify(indexes) });
  });

  it('propose_index is refused on an awaiting type', async () => {
    const { engine, app } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    const indexer = as('indexer', ['read', 'mutate', 'substrate.index']);
    const env = await engine.mutate({
      ctx: indexer,
      frame: {
        '_system_proposals/propose_index': {
          params: {
            namespace: 'app',
            type: 'Shipment',
            action: 'add',
            declaration: { fields: ['t'] },
            reason: 'test'
          },
          fields: { id: true }
        }
      }
    });
    expect(env.errors?.[0]?.code).toBe('unknown_type');
    const stored = await read(app, row.id);
    expect(stored.status).toBe('awaiting');
    expect(stored.indexesJson ?? null).toBeNull();
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
  });

  it('approve refuses a short id, an unknown id, and a row of another namespace', async () => {
    const datasets = [
      new MemoryDataset({ namespace: 'app' }),
      new MemoryDataset({ namespace: 'other' }),
      new MemoryDataset({ namespace: '_system_proposals' })
    ];
    const { engine, app } = await bootGated(
      { ownedNamespaces: ['app', 'other'], gatedNamespaces: ['app', 'other'] },
      datasets
    );
    const row = await propose(engine, 'Shipment');
    const elsewhere = await sendPropose(engine, 'Parcel', PROPOSER, {}, 'other');
    expect(elsewhere.errors).toBeUndefined();
    const foreign = elsewhere.data?.['other/propose_type'] as Row;

    const short = [row.shortId, `#${String(row.shortId)}`, String(row.shortId)];
    for (const id of short) {
      const env = await decide(engine, 'approve', APPROVER, { id });
      expect(env.errors?.[0]?.code).toBe('invalid_params');
    }
    for (const id of [randomUUID(), foreign.id]) {
      const env = await decide(engine, 'approve', APPROVER, { id });
      expect(env.errors?.[0]?.code).toBe('not_found');
    }
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
    expect(engine.schemaFor('app').types.Parcel).toBeUndefined();
    expect(engine.schemaFor('other').types.Parcel).toBeUndefined();
    expect((await read(app, row.id)).status).toBe('awaiting');
    expect((await read(datasets[1] as MemoryDataset, foreign.id)).status).toBe('awaiting');
  });

  it('two approvals of one row in one mutate array fail together', async () => {
    const { engine, app } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    const env = await engine.mutate({
      ctx: APPROVER,
      frame: {
        'app/approve_proposal': [
          { params: { id: row.id }, fields: { id: true } },
          { params: { id: row.id }, fields: { id: true } }
        ]
      }
    });
    expect(env.errors?.length).toBeGreaterThan(0);
    expect(env.errors?.map((e) => e.code)).toContain('not_awaiting');
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('is approvable after the proposer has lost its grants', async () => {
    const { engine, app, reboot } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    // A fresh engine: nothing of the proposer's request survives but its row.
    const restarted = await reboot();
    const env = await decide(restarted, 'approve', APPROVER, { id: row.id });
    expect(env.errors).toBeUndefined();
    expect(restarted.schemaFor('app').types.Shipment).toBeDefined();
    expect(await read(app, row.id)).toMatchObject({
      status: 'applied',
      applied: true,
      proposedBy: 'agent',
      decidedBy: 'owner'
    });
  });

  it('an archived awaiting row is closed: it cannot be approved, rejected or withdrawn', async () => {
    const { engine, app } = await bootGated(GATED);
    const first = await propose(engine, 'Shipment');
    const archived = await engine.mutate({
      ctx: ADMIN,
      frame: {
        'app/updateTypeProposal': { params: { id: first.id, archived: true }, fields: { id: true } }
      }
    });
    expect(archived.errors).toBeUndefined();
    // The archived row holds no name, so a second definition may wait beside it.
    const second = await propose(engine, 'Shipment', PROPOSER, {
      fields: { u: STRING }
    });
    expect(second.status).toBe('awaiting');

    const tries = [
      await decide(engine, 'approve', APPROVER, { id: first.id }),
      await decide(engine, 'reject', APPROVER, { id: first.id, reason: 'no' }),
      await decide(engine, 'withdraw', PROPOSER, { id: first.id })
    ];
    expect(tries.map((env) => env.errors?.[0]?.code)).toEqual([
      'not_awaiting',
      'not_awaiting',
      'not_awaiting'
    ]);
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
    expect(await read(app, first.id)).toMatchObject({
      status: 'awaiting',
      applied: false,
      archived: true
    });
  });

  it('refuses a reason that is not a string', async () => {
    const { engine, app } = await bootGated(GATED);
    const row = await propose(engine, 'Shipment');
    for (const op of ['approve', 'reject'] as const) {
      const env = await decide(engine, op, APPROVER, { id: row.id, reason: 42 });
      expect(env.errors?.[0]?.code).toBe('invalid_params');
    }
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('in an ungated namespace a proposal applies at once and cannot be approved', async () => {
    const { engine } = await bootGated();
    const row = await propose(engine, 'Shipment');
    expect(row).toMatchObject({ status: 'applied', applied: true });
    const env = await decide(engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('not_awaiting');
  });
});
