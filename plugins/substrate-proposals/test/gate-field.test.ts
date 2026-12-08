/**
 * In a gated namespace `propose_field` stores the proposal as `awaiting` and
 * stops, a value map included: nothing is rewritten until `approve_proposal`
 * rewrites the stored values and applies the field. `reject_proposal` and
 * `withdraw_proposal` close it and free the field.
 */

import type { Engine } from '@mnmal-ai/substrate-core';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { columnName } from '@mnmal-ai/substrate-dataset-pg';
import type { RequestContext, Row } from '@mnmal-ai/substrate-types';
import { describe, expect, it } from 'vitest';
import type { ProposalsPluginConfig, PubSub } from '../src/config.js';
import { ProposalError } from '../src/errors.js';
import { assertValueMapShape } from '../src/value-map-shape.js';
import { APPROVER, as, bootGated, PROPOSER } from './_gate.js';

const GATED = { gatedNamespaces: ['app'] };
const T0 = new Date('2026-05-06T00:00:00Z');
const VOCAB = ['open', 'doing', 'done'];
const STATUS = { kind: 'scalar', type: 'string', enum: VOCAB };
const NARROW = { kind: 'scalar', type: 'string', enum: ['open', 'done'] };
const OWNER = { kind: 'scalar', type: 'string' };
const ROW = {
  id: true,
  shortId: true,
  fieldName: true,
  status: true,
  applied: true,
  archived: true,
  proposedBy: true,
  decidedBy: true,
  decidedAt: true,
  decisionReason: true,
  valueMapJson: true,
  migration: true
};

type Ctx = Partial<RequestContext>;

/** A stored proposal row of `over`'s kind, applied, as boot replays it. */
function applied(over: Record<string, unknown>): Record<string, unknown> {
  return {
    proposedBy: 'root',
    proposedAt: T0,
    proposedReason: 'seed',
    applied: true,
    appliedAt: T0,
    resultingSchemaVersion: null,
    supersededByCode: false,
    archived: false,
    status: 'applied',
    ...over
  };
}

/** Boots with `app` holding an applied type Task (`status` over VOCAB) and one stored Task per value. */
async function boot(config: Partial<ProposalsPluginConfig>, more: MemoryDataset[] = []) {
  const app = new MemoryDataset({ namespace: 'app' });
  await app.write('TypeProposal', [
    applied({ id: 'task', typeName: 'Task', fieldsJson: JSON.stringify({ status: STATUS }) })
  ]);
  await app.write(
    'Task',
    VOCAB.map((status) => ({ status }))
  );
  return bootGated(config, [app, ...more, new MemoryDataset({ namespace: '_system_proposals' })]);
}

/** `app/propose_field` on Task with `params`; the envelope. */
function sendField(engine: Engine, params: Record<string, unknown>, who: Ctx = PROPOSER) {
  return engine.mutate({
    ctx: who,
    frame: {
      'app/propose_field': {
        params: { targetType: 'Task', proposedReason: 'r', ...params },
        fields: ROW
      }
    }
  });
}

/** As {@link sendField}, expecting success; the reply row. */
async function proposeField(
  engine: Engine,
  params: Record<string, unknown>,
  who: Ctx = PROPOSER
): Promise<Row> {
  const env = await sendField(engine, params, who);
  expect(env.errors).toBeUndefined();
  return env.data?.['app/propose_field'] as Row;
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
  const row = (await ds.read('FieldProposal', { id: id as string })).rows[0];
  if (row === undefined) throw new Error(`no FieldProposal ${String(id)}`);
  return row;
}

/** The stored Task statuses, sorted. */
async function statuses(ds: MemoryDataset): Promise<unknown[]> {
  return (await ds.read('Task', {})).rows.map((r) => r.status).sort();
}

/** The live vocabulary of Task.status. */
function vocabulary(engine: Engine): unknown {
  const status = engine.registryFor('app')?.get('Task')?.fields.status;
  return status?.kind === 'scalar' ? status.enum : undefined;
}

/** The live fields of Task. */
function fieldsOf(engine: Engine): Record<string, unknown> | undefined {
  return engine.registryFor('app')?.get('Task')?.fields;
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

describe("a new field whose column could be another field's", () => {
  const S = { kind: 'scalar', type: 'string', nullable: true };

  it("is refused when it has storage's hashed form, is too long, or differs from a sibling only by case", async () => {
    const { engine } = await boot({});
    await proposeField(engine, { fieldName: 'dueDate', fieldSpec: S });
    // The column storage derives for dueDate, less its prefix.
    for (const fieldName of [
      columnName('dueDate').slice(2),
      'x'.repeat(61),
      'duedate',
      'DUEDATE'
    ]) {
      const env = await sendField(engine, { fieldName, fieldSpec: S });
      expect(env.errors?.[0]?.code, fieldName).toBe('invalid_params');
      expect(fieldsOf(engine)?.[fieldName], fieldName).toBeUndefined();
    }
    expect((await proposeField(engine, { fieldName: 'due_date', fieldSpec: S })).applied).toBe(
      true
    );
  });

  it('is refused at approval when the clashing sibling arrived while it waited', async () => {
    const { engine } = await boot(GATED);
    const waiting = await proposeField(engine, { fieldName: 'dueDate', fieldSpec: S });
    const other = await proposeField(engine, { fieldName: 'duedate', fieldSpec: S });
    expect((await decide(engine, 'approve', APPROVER, { id: other.id })).errors).toBeUndefined();
    const late = await decide(engine, 'approve', APPROVER, { id: waiting.id });
    expect(late.errors?.[0]?.code).toBe('invalid_params');
    expect(fieldsOf(engine)?.dueDate).toBeUndefined();
  });
});

describe('a field proposal in a gated namespace', () => {
  it('a gated new field waits and the type is unchanged', async () => {
    const { pubsub, notes } = recording();
    const { engine } = await boot({ ...GATED, pubsub });
    const before = engine.schemaFor('app').schemaVersion;
    const row = await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    expect(row).toMatchObject({ status: 'awaiting', applied: false, proposedBy: 'agent' });
    expect(row.shortId).toBeDefined();
    expect(fieldsOf(engine)?.owner).toBeUndefined();
    expect(engine.schemaFor('app').schemaVersion).toBe(before);
    expect(notes).toEqual([]);
  });

  it('approval adds the field, as an ungated proposal would', async () => {
    const { pubsub, notes } = recording();
    const { engine, app } = await boot({ ...GATED, pubsub });
    const row = await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    const env = await decide(engine, 'approve', APPROVER, { id: row.id, reason: 'fine' });
    expect(env.errors).toBeUndefined();
    expect(env.data?.['app/approve_proposal']).toMatchObject({
      status: 'applied',
      applied: true,
      decidedBy: 'owner',
      decisionReason: 'fine'
    });
    expect(fieldsOf(engine)?.owner).toBeDefined();
    expect(notes).toEqual([`_substrate_proposals_app:${String(row.id)}`]);
    expect(await read(app, row.id)).toMatchObject({ status: 'applied', decidedBy: 'owner' });

    const plain = await boot({});
    await proposeField(plain.engine, { fieldName: 'owner', fieldSpec: OWNER });
    expect(engine.schemaFor('app').types.Task).toEqual(plain.engine.schemaFor('app').types.Task);
  });

  it('a second proposal for an awaiting field is refused', async () => {
    const { engine } = await boot(GATED);
    await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    const other = as('other', ['read', 'mutate', 'substrate.propose']);
    const tries: Array<[Ctx, unknown]> = [
      [PROPOSER, OWNER],
      [other, { kind: 'scalar', type: 'number' }]
    ];
    for (const [who, fieldSpec] of tries) {
      const env = await sendField(engine, { fieldName: 'owner', fieldSpec }, who);
      expect(env.errors?.[0]?.code).toBe('field_already_proposed');
    }
  });

  it('a narrowing while a proposal for the field is awaiting is refused', async () => {
    const { engine } = await boot(GATED);
    await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    // Without a map the field's own refusal would be destructive_change_required; the awaiting one comes first.
    for (const extra of [{ valueMap: { doing: 'done' } }, {}]) {
      const env = await sendField(engine, { fieldName: 'status', fieldSpec: NARROW, ...extra });
      expect(env.errors?.[0]?.code).toBe('field_already_proposed');
    }
  });

  it('an applied proposal for the field does not hold it: a later narrowing waits', async () => {
    const { engine } = await boot(GATED);
    const wide = { kind: 'scalar', type: 'string', enum: ['a', 'b'] };
    const first = await proposeField(engine, { fieldName: 'level', fieldSpec: wide });
    expect((await decide(engine, 'approve', APPROVER, { id: first.id })).errors).toBeUndefined();
    const same = await proposeField(engine, { fieldName: 'level', fieldSpec: wide });
    expect(same).toMatchObject({ id: first.id, status: 'applied' });
    const narrowed = await proposeField(engine, {
      fieldName: 'level',
      fieldSpec: { ...wide, enum: ['a'] },
      valueMap: { b: 'a' }
    });
    expect(narrowed.status).toBe('awaiting');
  });

  it('a same-spec proposal returns the row that applied the field, not a rejected or awaiting one', async () => {
    const { engine } = await boot(GATED);
    const wide = { kind: 'scalar', type: 'string', enum: ['a', 'b'] };
    const narrow = {
      fieldName: 'level',
      fieldSpec: { ...wide, enum: ['a'] },
      valueMap: { b: 'a' }
    };
    const rejected = await proposeField(engine, { fieldName: 'level', fieldSpec: wide });
    expect(
      (await decide(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' })).errors
    ).toBeUndefined();
    const approved = await proposeField(engine, { fieldName: 'level', fieldSpec: wide });
    expect((await decide(engine, 'approve', APPROVER, { id: approved.id })).errors).toBeUndefined();
    // Newer rows for the field that did not make it so: a rejected narrowing, then an awaiting one.
    const refused = await proposeField(engine, narrow);
    expect(
      (await decide(engine, 'reject', APPROVER, { id: refused.id, reason: 'no' })).errors
    ).toBeUndefined();
    await proposeField(engine, narrow);

    const same = await proposeField(engine, { fieldName: 'level', fieldSpec: wide });
    expect(same).toMatchObject({ id: approved.id, status: 'applied', applied: true });
  });

  it('a gated value map rewrites nothing until approval', async () => {
    const { engine, app } = await boot(GATED);
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    expect(row.status).toBe('awaiting');
    expect(row.migration ?? null).toBeNull();
    expect(await statuses(app)).toEqual(['doing', 'done', 'open']);
    expect(vocabulary(engine)).toEqual(VOCAB);

    const env = await decide(engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors).toBeUndefined();
    const approved = env.data?.['app/approve_proposal'] as Row;
    expect(await statuses(app)).toEqual(['done', 'open', 'open']);
    expect(vocabulary(engine)).toEqual(['open', 'done']);
    expect(approved.migration).toBeDefined();
    expect(approved.migration).toMatchObject({
      migrated: [{ from: 'doing', to: 'open', count: 1 }],
      stranded: []
    });
    expect(approved).toMatchObject({ status: 'applied', decidedBy: 'owner' });
  });

  it('a value map with a target outside the new vocabulary is refused at propose', async () => {
    const { engine, app } = await boot(GATED);
    const env = await sendField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'archived' }
    });
    expect(env.errors?.[0]?.code).toBe('invalid_params');
    expect(env.errors?.[0]?.message).toContain("'doing'");
    expect((await app.read('FieldProposal', {})).rows).toEqual([]);
  });

  it('a value map that fails on stored data is refused at approval and stays awaiting', async () => {
    const { engine, app } = await boot(GATED);
    // An empty map passes the shape check; the stored 'doing' row is unmapped.
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: {}
    });
    expect(row.status).toBe('awaiting');
    const env = await decide(engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('unmapped_source_values');
    expect(env.errors?.[0]?.message).toContain("unmapped: 'doing' x1");
    expect((await read(app, row.id)).status).toBe('awaiting');
    expect(await statuses(app)).toEqual(['doing', 'done', 'open']);
    expect(vocabulary(engine)).toEqual(VOCAB);

    // The migration's message quotes stored values, which an approver without read does not get.
    const blind = {
      ...APPROVER,
      identity: { id: 'blind', tokenId: 'blind', grants: { '*': ['mutate', 'substrate.approve'] } }
    };
    const unread = await decide(engine, 'approve', blind, { id: row.id });
    expect(unread.errors?.[0]?.code).toBe('unmapped_source_values');
    expect(unread.errors?.[0]?.message).not.toContain('doing');
    expect(unread.errors?.[0]?.details ?? {}).toEqual({});
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('a stranded value can be mapped by a later narrowing', async () => {
    const { engine, app } = await boot(GATED);
    const strand = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: null }
    });
    expect((await decide(engine, 'approve', APPROVER, { id: strand.id })).errors).toBeUndefined();
    expect(await statuses(app)).toEqual(['doing', 'done', 'open']);

    // 'doing' is no longer in the vocabulary but is still stored, so the map must name it.
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: { ...STATUS, enum: ['open'] },
      valueMap: { done: 'open', doing: 'open' }
    });
    expect(row.status).toBe('awaiting');
    const env = await decide(engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors).toBeUndefined();
    expect(await statuses(app)).toEqual(['open', 'open', 'open']);
    expect(vocabulary(engine)).toEqual(['open']);
  });

  it('an approver that cannot read the namespace gets the applied row without the migration', async () => {
    const { engine, app } = await boot(GATED);
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    const blind = {
      ...APPROVER,
      identity: { id: 'blind', tokenId: 'blind', grants: { '*': ['mutate', 'substrate.approve'] } }
    };
    const env = await decide(engine, 'approve', blind, { id: row.id });
    expect(env.errors).toBeUndefined();
    const approved = env.data?.['app/approve_proposal'] as Row;
    expect(approved).toMatchObject({ status: 'applied', decidedBy: 'blind' });
    expect(approved.migration ?? null).toBeNull();
    expect(await statuses(app)).toEqual(['done', 'open', 'open']);
  });

  it('a gated narrowing without a value map is refused and records nothing', async () => {
    const { engine, app } = await boot(GATED);
    const env = await sendField(engine, { fieldName: 'status', fieldSpec: NARROW });
    expect(env.errors?.[0]?.code).toBe('destructive_change_required');
    expect((await app.read('FieldProposal', {})).rows).toEqual([]);
    expect(vocabulary(engine)).toEqual(VOCAB);
  });

  it("a rewrite is undone with the approver's transaction", async () => {
    const { engine, app } = await boot(GATED);
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    // The first element rewrites and applies; the second is refused, so both roll back.
    const env = await engine.mutate({
      ctx: APPROVER,
      frame: {
        'app/approve_proposal': [
          { params: { id: row.id }, fields: { id: true } },
          { params: { id: row.id }, fields: { id: true } }
        ]
      }
    });
    // The second element failed, so the first succeeded and its rewrite ran before the rollback.
    expect(env.errors?.map((e) => [e.code, e.path])).toEqual([
      ['not_awaiting', ['app/approve_proposal']],
      ['batched_frame_rolled_back', ['app/approve_proposal', '1']]
    ]);
    expect(await statuses(app)).toEqual(['doing', 'done', 'open']);
    expect(vocabulary(engine)).toEqual(VOCAB);
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('rejecting frees the field name', async () => {
    const { engine, app } = await boot(GATED);
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    const env = await decide(engine, 'reject', APPROVER, { id: row.id, reason: 'not now' });
    expect(env.errors).toBeUndefined();
    expect(env.data?.['app/reject_proposal']).toMatchObject({
      status: 'rejected',
      applied: false,
      decidedBy: 'owner',
      decisionReason: 'not now'
    });
    expect(await statuses(app)).toEqual(['doing', 'done', 'open']);
    expect(vocabulary(engine)).toEqual(VOCAB);

    const again = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'done' }
    });
    expect(again.status).toBe('awaiting');
    expect(again.id).not.toBe(row.id);
  });

  it('only the proposer can withdraw, and withdrawing frees the field name', async () => {
    const clock = new Date('2026-06-01T00:00:00Z');
    const { engine, app } = await boot({ ...GATED, now: () => clock });
    const row = await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    const other = as('other', ['read', 'mutate', 'substrate.propose']);
    const denied = await decide(engine, 'withdraw', other, { id: row.id });
    expect(denied.errors?.[0]?.code).toBe('not_proposer');
    expect((await read(app, row.id)).status).toBe('awaiting');

    const env = await decide(engine, 'withdraw', PROPOSER, { id: row.id });
    expect(env.errors).toBeUndefined();
    const withdrawn = env.data?.['app/withdraw_proposal'] as Row;
    expect(withdrawn).toMatchObject({
      status: 'withdrawn',
      decidedBy: 'agent',
      decidedAt: clock,
      archived: false
    });
    expect(fieldsOf(engine)?.owner).toBeUndefined();

    const again = await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    expect(again.status).toBe('awaiting');
  });

  it('approval checks the shape of a map that became a narrowing after it was proposed', async () => {
    const { engine, app, reboot } = await boot(GATED);
    // A new field's map is not checked at propose, as no field exists to narrow.
    const row = await proposeField(engine, {
      fieldName: 'level',
      fieldSpec: { kind: 'scalar', type: 'string', enum: ['a'] },
      valueMap: { b: 'zz' }
    });
    expect(row.status).toBe('awaiting');
    // The field appears with a wider vocabulary, past the engine, live after a restart.
    const wide = { kind: 'scalar', type: 'string', enum: ['a', 'b'] };
    await app.write('FieldProposal', [
      applied({ targetType: 'Task', fieldName: 'level', fieldSpecJson: JSON.stringify(wide) })
    ]);
    const restarted = await reboot();
    const env = await decide(restarted, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('invalid_params');
    expect(env.errors?.[0]?.message).toContain("valueMap key 'b'");
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('approval is refused when the target type is gone', async () => {
    const { engine, app, reboot } = await boot(GATED);
    const row = await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    await app.write('TypeProposal', [{ id: 'task', archived: true }]);
    const restarted = await reboot();
    expect(restarted.registryFor('app')?.get('Task')).toBeUndefined();
    const env = await decide(restarted, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('unknown_type');
    expect((await read(app, row.id)).status).toBe('awaiting');
  });

  it('approval is refused when the field now exists, and the row stays awaiting', async () => {
    const { engine, app, reboot } = await boot(GATED);
    const same = await proposeField(engine, { fieldName: 'owner', fieldSpec: OWNER });
    const differs = await proposeField(engine, { fieldName: 'note', fieldSpec: OWNER });
    // Applied definitions of both fields, written past the engine, live after a restart.
    const number = { kind: 'scalar', type: 'number' };
    await app.write('FieldProposal', [
      applied({ targetType: 'Task', fieldName: 'owner', fieldSpecJson: JSON.stringify(OWNER) }),
      applied({ targetType: 'Task', fieldName: 'note', fieldSpecJson: JSON.stringify(number) })
    ]);
    const restarted = await reboot();
    const codes = [
      (await decide(restarted, 'approve', APPROVER, { id: same.id })).errors?.[0]?.code,
      (await decide(restarted, 'approve', APPROVER, { id: differs.id })).errors?.[0]?.code
    ];
    expect(codes).toEqual(['field_already_exists', 'destructive_change_required']);
    expect((await read(app, same.id)).status).toBe('awaiting');
    expect((await read(app, differs.id)).status).toBe('awaiting');
    expect(restarted.registryFor('app')?.get('Task')?.fields.note).toMatchObject({
      type: 'number'
    });
  });

  it('the approver needs no read where a crossRef points; the proposer still does', async () => {
    const { engine, app } = await boot(
      { ownedNamespaces: ['app', 'other'], gatedNamespaces: ['app'] },
      [new MemoryDataset({ namespace: 'other' })]
    );
    // `other` is not gated, so Carrier applies at once.
    const carrier = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'other/propose_type': {
          params: { typeName: 'Carrier', fields: { t: OWNER } },
          fields: { id: true }
        }
      }
    });
    expect(carrier.errors).toBeUndefined();
    const ref = {
      fieldName: 'carrier',
      fieldSpec: { kind: 'crossRef', ns: 'other', type: 'Carrier' }
    };
    const grantedIn = (id: string, caps: string[]): Ctx => ({
      ...as(id, []),
      identity: { id, tokenId: id, grants: { app: caps } }
    });

    const blind = grantedIn('blind', ['read', 'mutate', 'substrate.propose']);
    const refused = await sendField(engine, ref, blind);
    expect(refused.errors?.[0]?.code).toBe('invalid_field_spec');
    expect(refused.errors?.[0]?.message).toContain("you cannot read namespace 'other'");

    const row = await proposeField(engine, ref);
    const approver = grantedIn('owner', ['read', 'mutate', 'substrate.approve']);
    const env = await decide(engine, 'approve', approver, { id: row.id });
    expect(env.errors).toBeUndefined();
    expect(fieldsOf(engine)?.carrier).toBeDefined();
    expect(await read(app, row.id)).toMatchObject({ status: 'applied', decidedBy: 'owner' });
  });

  it('in an ungated namespace a field applies at once, a map rewrites at once, and neither waits', async () => {
    const { engine, app } = await boot({});
    const row = await proposeField(engine, {
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    expect(row).toMatchObject({ status: 'applied', applied: true });
    expect(row.migration).toMatchObject({ migrated: [{ from: 'doing', to: 'open', count: 1 }] });
    expect(await statuses(app)).toEqual(['done', 'open', 'open']);
    expect(vocabulary(engine)).toEqual(['open', 'done']);
    const env = await decide(engine, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('not_awaiting');

    // An unmapped stored value fails the call as it did before the gate, and nothing is recorded.
    const level = await proposeField(engine, { fieldName: 'level', fieldSpec: STATUS });
    expect(level.status).toBe('applied');
    await app.write('Task', [{ level: 'doing' }]);
    await expect(
      sendField(engine, { fieldName: 'level', fieldSpec: NARROW, valueMap: {} })
    ).rejects.toThrow("unmapped: 'doing' x1");
    expect(
      (await app.read('FieldProposal', { where: { fieldName: { eq: 'level' } } })).rows
    ).toHaveLength(1);
  });
});

describe('assertValueMapShape', () => {
  const NEW = ['open', 'done'];

  function refusal(map: unknown): ProposalError | undefined {
    try {
      assertValueMapShape(NEW, map as Record<string, string | null>);
    } catch (err) {
      expect(err).toBeInstanceOf(ProposalError);
      return err as ProposalError;
    }
    return undefined;
  }

  it('accepts a key the old vocabulary does not hold: whether it is stored is for the rewrite', () => {
    expect(refusal({ stuck: 'open' })).toBeUndefined();
  });

  it('accepts a key the new vocabulary keeps, which the rewrite never consults', () => {
    expect(refusal({ doing: 'open', open: 'done' })).toBeUndefined();
  });

  it('refuses a target outside the new vocabulary', () => {
    const err = refusal({ doing: 'archived' });
    expect(err?.code).toBe('invalid_params');
    expect(err?.message).toContain("'doing'");
  });

  it('allows a null target, which strands the value knowingly', () => {
    expect(refusal({ doing: null })).toBeUndefined();
  });

  it('refuses a map that is not an object of strings and nulls', () => {
    for (const map of [[], 'doing', 5, null, { doing: 5 }]) {
      expect(refusal(map)?.code).toBe('invalid_params');
    }
  });
});
