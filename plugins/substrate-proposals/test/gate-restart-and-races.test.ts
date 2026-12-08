/**
 * The approval gate across a restart, under concurrent calls, and between two
 * instances sharing a store. After a restart only an approved proposal of
 * each kind (type, field, namespace, coined word) is live, an awaiting one is
 * still approvable, and every decision is still attributed. Two calls on one
 * proposal leave it in exactly one terminal state that the registry agrees
 * with. A peer makes live what another instance approved and nothing else.
 * The Postgres suite (skipped when POSTGRES_URL is absent) runs the races on
 * real concurrent transactions.
 */

import { randomUUID } from 'node:crypto';
import { Engine, loadPlugins } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import { PgDataset, PgEdgesStore } from '@mnmal-ai/substrate-dataset-pg';
import type {
  Dataset,
  PackEnvelope,
  RequestContext,
  Row,
  WhereClause
} from '@mnmal-ai/substrate-types';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTIONS_CHANNEL, PROMOTE_USES, USE_SPACING_MS } from '../src/action-layer.js';
import type { ProposalsPluginConfig, PubSub } from '../src/config.js';
import { CONTROL_NAMESPACE } from '../src/control-plane.js';
import { createNoopPubSub, createProposalsPlugin, storageSettled } from '../src/index.js';
import { CLUSTER_CHANNEL } from '../src/propose-namespace-resolver.js';
import { isLiveProposal } from '../src/row-lock.js';
import { ADMIN, APPROVER, as, bootGated, Loopback, layerOf, PROPOSER } from './_gate.js';
import { deleteNamespaces } from './_layout.js';

type Ctx = Partial<RequestContext>;
type Op = 'approve' | 'reject' | 'withdraw';

const CP = CONTROL_NAMESPACE;
const GATED = { gatedNamespaces: ['app'] };
const NEW = { gateNewNamespaces: true };
const T0 = new Date('2026-05-06T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string' };
const VOCAB = ['open', 'doing', 'done'];
const STATUS = { kind: 'scalar', type: 'string', enum: VOCAB };
const NARROW = { kind: 'scalar', type: 'string', enum: ['open', 'done'] };
const APPROVE_CAPS = ['read', 'mutate', 'substrate.approve'];
const OWNER2 = as('owner2', APPROVE_CAPS);
const LABS = ['lab1', 'lab2', 'lab3', 'lab4'];
/** Statuses that keep a row from being live even when it is marked applied. */
const NOT_LIVE = ['awaiting', 'rejected', 'withdrawn'] as const;
const TYPE_CHANNEL = '_substrate_proposals_app';
const ID = { id: true };
/** The status and decision of a TypeProposal, FieldProposal or NamespaceProposal. */
const DECISION = {
  id: true,
  status: true,
  applied: true,
  archived: true,
  proposedBy: true,
  decidedBy: true,
  decidedAt: true,
  decisionReason: true
};
/** The status and decision of a coined word, whose record keeps no reason. */
const WORD = {
  id: true,
  name: true,
  status: true,
  uses: true,
  archived: true,
  decidedBy: true,
  decidedAt: true
};

/** `key` with `params` as `who`, projecting `fields`; the envelope. */
function call(
  engine: Engine,
  who: Ctx,
  key: string,
  params: Record<string, unknown>,
  fields: Record<string, boolean> = DECISION
): Promise<PackEnvelope> {
  return engine.mutate({ ctx: who, frame: { [key]: { params, fields } } });
}

/** As {@link call}, expecting success; the reply row. */
async function done(
  engine: Engine,
  who: Ctx,
  key: string,
  params: Record<string, unknown>,
  fields: Record<string, boolean> = DECISION
): Promise<Row> {
  const env = await call(engine, who, key, params, fields);
  expect(env.errors).toBeUndefined();
  return env.data?.[key] as Row;
}

/** `<ns>/<op>_proposal` with `params` as `who`; the envelope. */
function decide(engine: Engine, ns: string, op: Op, who: Ctx, params: Record<string, unknown>) {
  return call(engine, who, `${ns}/${op}_proposal`, params);
}

/** As {@link decide}, expecting success; the reply row. */
function decided(engine: Engine, ns: string, op: Op, who: Ctx, params: Record<string, unknown>) {
  return done(engine, who, `${ns}/${op}_proposal`, params);
}

/** `<ns>/propose_type` of `typeName` with one string field `t` as PROPOSER; the reply row. */
function proposeType(engine: Engine, ns: string, typeName: string): Promise<Row> {
  return done(engine, PROPOSER, `${ns}/propose_type`, { typeName, fields: { t: STRING } });
}

/** `<ns>/propose_field` with `params` as PROPOSER; the reply row. */
function proposeField(engine: Engine, ns: string, params: Record<string, unknown>): Promise<Row> {
  return done(engine, PROPOSER, `${ns}/propose_field`, { proposedReason: 'r', ...params });
}

/** `_system_proposals/propose_namespace` of `ns` as PROPOSER; the reply row. */
function proposeNs(engine: Engine, ns: string): Promise<Row> {
  return done(
    engine,
    PROPOSER,
    `${CP}/propose_namespace`,
    { ns, proposedReason: 'r' },
    {
      ...DECISION,
      ns: true,
      gated: true
    }
  );
}

/** Each `key` row matching `where`, with `fields`, read through `engine`, by id. */
async function decisions(
  engine: Engine,
  key: string,
  where: WhereClause = {},
  fields: Record<string, boolean> = DECISION
): Promise<Record<string, Row>> {
  const env = await engine.query({
    ctx: ADMIN,
    frame: { [key]: { params: { where, limit: 1000 }, fields } }
  });
  expect(env.errors).toBeUndefined();
  const rows = env.data?.[key];
  if (!Array.isArray(rows)) throw new Error(`${key} is absent from the reply`);
  return Object.fromEntries((rows as Row[]).map((r) => [String(r.id), r]));
}

/** The live fields of `type` in `ns`. */
function fieldsOf(engine: Engine, ns: string, type: string): Record<string, unknown> | undefined {
  return engine.registryFor(ns)?.get(type)?.fields;
}

/** A stored proposal row, applied and live, as boot replays it. */
function applied(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: randomUUID(),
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

/** A stored NamespaceProposal row for `ns`, applied and live. */
function nsRow(ns: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const { resultingSchemaVersion: _r, ...row } = applied({ ns, proposedBy: 'agent', ...over });
  return row;
}

/**
 * Marked applied, each with a status that is not live: rows only a write past
 * the gate could leave, which replay must skip. Types `Held<i>`, fields
 * `held<i>` on `targetType`, and namespaces `<prefix><i>`.
 */
const heldTypes = () =>
  NOT_LIVE.map((status, i) =>
    applied({ typeName: `Held${i}`, fieldsJson: JSON.stringify({ t: STRING }), status })
  );
const heldFields = (targetType: string) =>
  NOT_LIVE.map((status, i) =>
    applied({ targetType, fieldName: `held${i}`, fieldSpecJson: JSON.stringify(STRING), status })
  );
const heldSpaces = (prefix: string) =>
  NOT_LIVE.map((status, i) => nsRow(`${prefix}${i}`, { status }));
const HELD = NOT_LIVE.map((_s, i) => `held${i}`);

/** A stored coined word `name` on `<ns>/Task`, coined by PROPOSER. */
function wordRow(ns: string, name: string, over: Record<string, unknown> = {}) {
  return {
    id: randomUUID(),
    targetNamespace: ns,
    targetType: 'Task',
    name,
    declJson: JSON.stringify({ kind: 'update', params: {}, set: { t: name } }),
    sketch: `define Task.${name} t=${name}`,
    proposedBy: 'agent',
    proposedAt: T0,
    status: 'pending',
    uses: 0,
    lastUseAt: null,
    promotedAt: null,
    resultingSchemaVersion: null,
    supersededByCode: false,
    archived: false,
    ...over
  };
}

/** The datasets of `app`, the control plane and each of `more`. */
function memory(...more: string[]): MemoryDataset[] {
  return ['app', CP, ...more].map((namespace) => new MemoryDataset({ namespace }));
}

/**
 * Boots on memory with `app` holding the applied type Task (`status` over
 * VOCAB, and `t`) and one stored Task per value; `seed` writes control-plane
 * rows before boot.
 */
async function bootTask(
  config: Partial<ProposalsPluginConfig>,
  seed: (control: MemoryDataset) => Promise<void> = async () => {}
) {
  const [app, control] = memory() as [MemoryDataset, MemoryDataset];
  await app.write('TypeProposal', [
    applied({ typeName: 'Task', fieldsJson: JSON.stringify({ status: STATUS, t: STRING }) })
  ]);
  await app.write(
    'Task',
    VOCAB.map((status) => ({ status, t: 'x' }))
  );
  await seed(control);
  return bootGated(config, [app, control]);
}

/** The stored Task statuses, sorted. */
async function statuses(ds: Dataset, type = 'Task'): Promise<unknown[]> {
  return (await ds.read(type, { limit: 1000 })).rows.map((r) => r.status).sort();
}

/** The words `engine` publishes on `<ns>/Task`. */
function shared(engine: Engine, ns = 'app'): string[] {
  return Object.keys(engine.schemaFor(ns).types.Task?.actions ?? {}).sort();
}

/** `pubsub`, recording each payload sent on `channel`. */
function heardOn(pubsub: PubSub, channel: string): string[] {
  const heard: string[] = [];
  void pubsub.listen(channel, (payload) => {
    heard.push(payload);
  });
  return heard;
}

describe('across a restart', () => {
  it('after a restart: awaiting still awaits, approved is replayed, rejected and withdrawn are not', async () => {
    const { engine, app, reboot } = await bootGated(GATED);
    const a = await proposeType(engine, 'app', 'A');
    const b = await proposeType(engine, 'app', 'B');
    const c = await proposeType(engine, 'app', 'C');
    const d = await proposeType(engine, 'app', 'D');
    await decided(engine, 'app', 'approve', APPROVER, { id: b.id, reason: 'fine' });
    await decided(engine, 'app', 'reject', OWNER2, { id: c.id, reason: 'no' });
    await decided(engine, 'app', 'withdraw', PROPOSER, { id: d.id });
    await app.write('TypeProposal', heldTypes());
    const before = await decisions(engine, 'app/TypeProposal');

    const e2 = await reboot();
    expect(Object.keys(e2.schemaFor('app').types)).toEqual(expect.arrayContaining(['B']));
    for (const t of ['A', 'C', 'D', 'Held0', 'Held1', 'Held2']) {
      expect(e2.schemaFor('app').types[t]).toBeUndefined();
    }
    // Every decision made before the restart is still attributed after it.
    expect(await decisions(e2, 'app/TypeProposal')).toEqual(before);
    expect(before[String(a.id)]?.status).toBe('awaiting');
    expect(before[String(b.id)]).toMatchObject({
      status: 'applied',
      decidedBy: 'owner',
      decisionReason: 'fine'
    });
    expect(before[String(b.id)]?.decidedAt).toBeInstanceOf(Date);
    expect(before[String(c.id)]).toMatchObject({
      status: 'rejected',
      decidedBy: 'owner2',
      decisionReason: 'no'
    });
    expect(before[String(c.id)]?.decidedAt).toBeInstanceOf(Date);
    expect(before[String(d.id)]?.status).toBe('withdrawn');
    // A is still approvable on the new engine.
    expect(await decided(e2, 'app', 'approve', APPROVER, { id: a.id })).toMatchObject({
      status: 'applied',
      decidedBy: 'owner'
    });
    expect(e2.schemaFor('app').types.A).toBeDefined();
  });

  it('an approved field and an approved value-map narrowing survive a restart', async () => {
    const { engine, app, reboot } = await bootTask(GATED);
    const note = await proposeField(engine, 'app', {
      targetType: 'Task',
      fieldName: 'note',
      fieldSpec: STRING
    });
    const narrow = await proposeField(engine, 'app', {
      targetType: 'Task',
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'open' }
    });
    const others: Row[] = [];
    for (const fieldName of ['waits', 'nope', 'gone']) {
      others.push(
        await proposeField(engine, 'app', { targetType: 'Task', fieldName, fieldSpec: STRING })
      );
    }
    const [awaiting, rejected, withdrawn] = others;
    await decided(engine, 'app', 'approve', APPROVER, { id: note.id });
    await decided(engine, 'app', 'approve', APPROVER, { id: narrow.id, reason: 'tidy' });
    await decided(engine, 'app', 'reject', APPROVER, { id: rejected?.id, reason: 'no' });
    await decided(engine, 'app', 'withdraw', PROPOSER, { id: withdrawn?.id });
    expect(await statuses(app)).toEqual(['done', 'open', 'open']);
    await app.write('FieldProposal', heldFields('Task'));
    const before = await decisions(engine, 'app/FieldProposal');

    const e2 = await reboot();
    const fields = fieldsOf(e2, 'app', 'Task');
    expect(fields?.note).toBeDefined();
    expect(fields?.status).toMatchObject({ enum: ['open', 'done'] });
    for (const f of ['waits', 'nope', 'gone', ...HELD]) expect(fields?.[f]).toBeUndefined();
    expect(await statuses(app)).toEqual(['done', 'open', 'open']);
    expect(await decisions(e2, 'app/FieldProposal')).toEqual(before);
    expect(before[String(narrow.id)]).toMatchObject({
      status: 'applied',
      decidedBy: 'owner',
      decisionReason: 'tidy'
    });
    expect(before[String(rejected?.id)]).toMatchObject({ status: 'rejected', decidedBy: 'owner' });
    expect(before[String(withdrawn?.id)]?.status).toBe('withdrawn');
    expect(await decided(e2, 'app', 'approve', APPROVER, { id: awaiting?.id })).toMatchObject({
      status: 'applied'
    });
    expect(fieldsOf(e2, 'app', 'Task')?.waits).toBeDefined();
  });

  it('namespace proposals in every status: only the approved one is installed after a restart', async () => {
    const { engine, control, reboot } = await bootGated(NEW, memory(...LABS, ...HELD));
    const [waits, ok, nope, gone] = [
      await proposeNs(engine, 'lab1'),
      await proposeNs(engine, 'lab2'),
      await proposeNs(engine, 'lab3'),
      await proposeNs(engine, 'lab4')
    ];
    await decided(engine, CP, 'approve', APPROVER, { id: ok.id, reason: 'fine' });
    await decided(engine, CP, 'reject', APPROVER, { id: nope.id, reason: 'no' });
    await decided(engine, CP, 'withdraw', PROPOSER, { id: gone.id });
    await control.write('NamespaceProposal', heldSpaces('held'));
    const before = await decisions(engine, `${CP}/NamespaceProposal`);

    // With the switch off: lab2 was born gated, and no switch makes an awaiting row live.
    const e2 = await reboot({});
    expect(LABS.map((ns) => e2.namespaceState(ns))).toEqual(['absent', 'live', 'absent', 'absent']);
    for (const ns of HELD) expect(e2.namespaceState(ns)).toBe('absent');
    expect(await decisions(e2, `${CP}/NamespaceProposal`)).toEqual(before);
    expect(before[String(ok.id)]).toMatchObject({
      status: 'applied',
      decidedBy: 'owner',
      decisionReason: 'fine'
    });
    expect(before[String(ok.id)]?.decidedAt).toBeInstanceOf(Date);
    expect(before[String(nope.id)]).toMatchObject({ status: 'rejected', decidedBy: 'owner' });
    expect(before[String(gone.id)]?.status).toBe('withdrawn');
    expect((await proposeType(e2, 'lab2', 'Sample')).status).toBe('awaiting');
    await decided(e2, CP, 'approve', APPROVER, { id: waits.id });
    expect(e2.namespaceState('lab1')).toBe('live');
  });

  it('words in every status: only the approved one is shared after a restart', async () => {
    const earned = { status: 'earned', uses: PROMOTE_USES, lastUseAt: T0 };
    const rows = {
      idle: wordRow('app', 'idle', { uses: 2, lastUseAt: T0 }),
      start: wordRow('app', 'start', earned),
      stop: wordRow('app', 'stop', earned),
      wait: wordRow('app', 'wait', earned)
    };
    const config = { ...GATED, now: () => T0 };
    const { engine, reboot } = await bootTask(config, async (control) => {
      await control.write('ActionProposal', Object.values(rows));
    });
    expect(shared(engine)).toEqual([]);
    await done(engine, APPROVER, `${CP}/approve_proposal`, { id: rows.start.id }, WORD);
    // The veto: an archive by a key holding the drop capability.
    await done(
      engine,
      ADMIN,
      `${CP}/updateActionProposal`,
      { id: rows.stop.id, archived: true },
      ID
    );
    expect(shared(engine)).toEqual(['start']);
    const before = await decisions(engine, `${CP}/ActionProposal`, {}, WORD);

    const e2 = await reboot();
    expect(shared(e2)).toEqual(['start']);
    expect(await decisions(e2, `${CP}/ActionProposal`, {}, WORD)).toEqual(before);
    expect(before[rows.idle.id]).toMatchObject({ status: 'pending', uses: 2 });
    expect(before[rows.start.id]).toMatchObject({
      status: 'promoted',
      decidedBy: 'owner',
      decidedAt: T0
    });
    expect(before[rows.stop.id]).toMatchObject({ status: 'vetoed', archived: true });
    expect(before[rows.wait.id]).toMatchObject({ status: 'earned', uses: PROMOTE_USES });
    // The vetoed name stays closed, to its coiner too.
    const redefine = await e2.act({
      sketch: 'define Task.stop stopped t=stop',
      namespace: 'app',
      ctx: PROPOSER
    });
    expect(redefine).toMatchObject({ ok: false, error: { code: 'action_taken' } });
    // The word still earned is still approvable on the new engine.
    await done(e2, APPROVER, `${CP}/approve_proposal`, { id: rows.wait.id }, WORD);
    expect(shared(e2)).toEqual(['start', 'wait']);
  });
});

describe('turning the gate on or off', () => {
  it('turning the gate off leaves an awaiting proposal awaiting, and it can still be approved', async () => {
    const { engine, app, reboot } = await bootGated(GATED);
    const row = await proposeType(engine, 'app', 'Shipment');
    const e2 = await reboot({});
    expect((await app.read('TypeProposal', { id: String(row.id) })).rows[0]?.status).toBe(
      'awaiting'
    );
    expect(e2.schemaFor('app').types.Shipment).toBeUndefined();
    // Still held: an ungated propose of the name is refused while it awaits.
    const again = await call(e2, PROPOSER, 'app/propose_type', {
      typeName: 'Shipment',
      fields: { t: STRING }
    });
    expect(again.errors?.[0]?.code).toBe('type_already_proposed');
    expect(await decided(e2, 'app', 'approve', APPROVER, { id: row.id })).toMatchObject({
      status: 'applied',
      decidedBy: 'owner'
    });
    expect(e2.schemaFor('app').types.Shipment).toBeDefined();
  });

  it('turning the gate on does not touch proposals already applied', async () => {
    const { engine, app, reboot } = await bootTask({});
    const type = await proposeType(engine, 'app', 'Shipment');
    const field = await proposeField(engine, 'app', {
      targetType: 'Task',
      fieldName: 'note',
      fieldSpec: STRING
    });
    for (const row of [type, field]) {
      expect(row).toMatchObject({ status: 'applied', applied: true });
      expect(row.decidedBy ?? null).toBeNull();
    }
    const before = {
      types: await decisions(engine, 'app/TypeProposal'),
      fields: await decisions(engine, 'app/FieldProposal')
    };
    const e2 = await reboot(GATED);
    expect(e2.schemaFor('app').types.Shipment).toBeDefined();
    expect(fieldsOf(e2, 'app', 'Task')?.note).toBeDefined();
    expect({
      types: await decisions(e2, 'app/TypeProposal'),
      fields: await decisions(e2, 'app/FieldProposal')
    }).toEqual(before);
    // An applied proposal is not awaiting, so there is nothing to approve.
    const env = await decide(e2, 'app', 'approve', APPROVER, { id: type.id });
    expect(env.errors?.[0]?.code).toBe('not_awaiting');
    // What is proposed from now on waits.
    expect((await proposeType(e2, 'app', 'Later')).status).toBe('awaiting');
    expect((await app.read('Task', { limit: 10 })).rows).toHaveLength(VOCAB.length);
  });

  it('a leftover applied:false row with no status is not approvable', async () => {
    const leftover = applied({
      typeName: 'Leftover',
      fieldsJson: JSON.stringify({ t: STRING }),
      applied: false,
      appliedAt: null,
      status: undefined
    });
    const [app, control] = memory() as [MemoryDataset, MemoryDataset];
    await app.write('TypeProposal', [leftover]);
    const { engine } = await bootGated(GATED, [app, control]);
    const before = { ...(await app.read('TypeProposal', { id: String(leftover.id) })).rows[0] };
    for (const [op, who, params] of [
      ['approve', APPROVER, { id: leftover.id }],
      ['reject', APPROVER, { id: leftover.id, reason: 'no' }],
      // By the key that proposed it, so the refusal is about the row.
      ['withdraw', as('root', ['read', 'mutate', 'substrate.propose']), { id: leftover.id }]
    ] as const) {
      const code = (await decide(engine, 'app', op, who, params)).errors?.[0]?.code;
      expect({ op, code }).toEqual({ op, code: 'not_awaiting' });
    }
    expect(engine.schemaFor('app').types.Leftover).toBeUndefined();
    expect({ ...(await app.read('TypeProposal', { id: String(leftover.id) })).rows[0] }).toEqual(
      before
    );
  });
});

/** Approves the NamespaceProposal `id` twice in one mutate array, which fails as a whole. */
async function approveTwiceAtOnce(engine: Engine, id: unknown): Promise<void> {
  const once = { params: { id }, fields: ID };
  const env = await engine.mutate({
    ctx: APPROVER,
    frame: { [`${CP}/approve_proposal`]: [once, once] }
  });
  expect(env.errors?.[0]?.code).toBe('not_awaiting');
}

describe('racing', () => {
  it('a namespace approval undone with its transaction leaves nothing installed, and the row awaiting', async () => {
    const { engine, control } = await bootGated(NEW, memory('lab1'));
    const row = await proposeNs(engine, 'lab1');
    await approveTwiceAtOnce(engine, row.id);
    expect(engine.namespaceState('lab1')).toBe('absent');
    expect((await control.read('NamespaceProposal', { id: String(row.id) })).rows[0]).toMatchObject(
      { status: 'awaiting', applied: false }
    );
    await decided(engine, CP, 'approve', APPROVER, { id: row.id });
    expect(engine.namespaceState('lab1')).toBe('live');
  });

  it('two approvers racing: one applies, one is refused not_awaiting', async () => {
    const { engine, app } = await bootGated(GATED);
    const row = await proposeType(engine, 'app', 'Shipment');
    const approve = (who: Ctx) => decide(engine, 'app', 'approve', who, { id: row.id });
    const [a, b] = await Promise.all([approve(APPROVER), approve(as('owner2', APPROVE_CAPS))]);
    expect([a, b].map((e) => e.errors?.[0]?.code).sort()).toEqual(['not_awaiting', undefined]);
    const winner = a.errors === undefined ? 'owner' : 'owner2';
    const stored = (await app.read('TypeProposal', { id: String(row.id) })).rows[0];
    expect(stored).toMatchObject({ status: 'applied', applied: true, decidedBy: winner });
    expect(engine.schemaFor('app').types.Shipment).toBeDefined();
  });

  it('approve racing withdraw: exactly one wins', async () => {
    for (const order of ['approve first', 'withdraw first']) {
      const { engine, app, reboot } = await bootGated(GATED);
      const row = await proposeType(engine, 'app', 'Shipment');
      const approve = () => decide(engine, 'app', 'approve', APPROVER, { id: row.id });
      const withdraw = () => decide(engine, 'app', 'withdraw', PROPOSER, { id: row.id });
      const [approval, withdrawal] =
        order === 'approve first'
          ? await Promise.all([approve(), withdraw()])
          : (await Promise.all([withdraw(), approve()])).reverse();
      const codes = [approval, withdrawal].map((e) => e?.errors?.[0]?.code ?? 'ok');
      expect(codes.sort(), order).toEqual(['not_awaiting', 'ok']);
      const stored = (await app.read('TypeProposal', { id: String(row.id) })).rows[0];
      const approved = approval?.errors === undefined;
      expect(stored?.status, order).toBe(approved ? 'applied' : 'withdrawn');
      expect(engine.schemaFor('app').types.Shipment !== undefined, order).toBe(approved);
      expect((await reboot()).schemaFor('app').types.Shipment !== undefined, order).toBe(approved);
    }
  });
});

describe('peers', () => {
  it('a peer applies an approved type and hears nothing about an awaiting one', async () => {
    const pubsub = new Loopback();
    const heard = heardOn(pubsub, TYPE_CHANNEL);
    const a = await bootGated({ ...GATED, pubsub });
    const b = await bootGated({ ...GATED, pubsub }, [a.app, a.control]);
    const waits = await proposeType(a.engine, 'app', 'Waits');
    const ok = await proposeType(a.engine, 'app', 'Shipment');
    const nope = await proposeType(a.engine, 'app', 'Nope');
    const gone = await proposeType(a.engine, 'app', 'Gone');
    expect(heard).toEqual([]);
    await decided(a.engine, 'app', 'approve', APPROVER, { id: ok.id });
    expect(heard).toEqual([String(ok.id)]);
    expect(b.engine.schemaFor('app').types.Shipment).toBeDefined();
    await decided(a.engine, 'app', 'reject', APPROVER, { id: nope.id, reason: 'no' });
    await decided(a.engine, 'app', 'withdraw', PROPOSER, { id: gone.id });
    expect(heard).toEqual([String(ok.id)]);
    // A message naming a row that is not live installs nothing, on either instance.
    for (const row of [waits, nope, gone]) await pubsub.notify(TYPE_CHANNEL, String(row.id));
    for (const engine of [a.engine, b.engine]) {
      for (const t of ['Waits', 'Nope', 'Gone'])
        expect(engine.schemaFor('app').types[t]).toBeUndefined();
    }
    // B approves what A proposed, and A hears it.
    await decided(b.engine, 'app', 'approve', APPROVER, { id: waits.id });
    expect(a.engine.schemaFor('app').types.Waits).toBeDefined();
  });

  it('a peer applies an approved field, and a rejected or withdrawn one leaves it unchanged', async () => {
    const pubsub = new Loopback();
    const heard = heardOn(pubsub, TYPE_CHANNEL);
    const a = await bootTask({ ...GATED, pubsub });
    const b = await bootGated({ ...GATED, pubsub }, [a.app, a.control]);
    const propose = (fieldName: string) =>
      proposeField(a.engine, 'app', { targetType: 'Task', fieldName, fieldSpec: STRING });
    const note = await propose('note');
    const nope = await propose('nope');
    const gone = await propose('gone');
    const narrow = await proposeField(a.engine, 'app', {
      targetType: 'Task',
      fieldName: 'status',
      fieldSpec: NARROW,
      valueMap: { doing: 'done' }
    });
    await decided(a.engine, 'app', 'reject', APPROVER, { id: nope.id, reason: 'no' });
    await decided(a.engine, 'app', 'withdraw', PROPOSER, { id: gone.id });
    for (const row of [note, nope, gone, narrow]) await pubsub.notify(TYPE_CHANNEL, String(row.id));
    for (const f of ['note', 'nope', 'gone'])
      expect(fieldsOf(b.engine, 'app', 'Task')?.[f]).toBeUndefined();
    expect(fieldsOf(b.engine, 'app', 'Task')?.status).toMatchObject({ enum: VOCAB });
    const silent = heard.length;
    await decided(a.engine, 'app', 'approve', APPROVER, { id: note.id });
    await decided(a.engine, 'app', 'approve', APPROVER, { id: narrow.id });
    expect(heard.slice(silent)).toEqual([String(note.id), String(narrow.id)]);
    expect(fieldsOf(b.engine, 'app', 'Task')?.note).toBeDefined();
    expect(fieldsOf(b.engine, 'app', 'Task')?.status).toMatchObject({ enum: ['open', 'done'] });
    for (const f of ['nope', 'gone'])
      expect(fieldsOf(b.engine, 'app', 'Task')?.[f]).toBeUndefined();
    expect(await statuses(a.app)).toEqual(['done', 'done', 'open']);
  });

  it('a peer installs an approved namespace, and nothing for a rejected or withdrawn one', async () => {
    const pubsub = new Loopback();
    const heard = heardOn(pubsub, CLUSTER_CHANNEL);
    const datasets = memory(...LABS);
    const a = await bootGated({ ...NEW, pubsub }, datasets);
    const b = await bootGated({ ...NEW, pubsub }, datasets);
    const ok = await proposeNs(a.engine, 'lab1');
    const nope = await proposeNs(a.engine, 'lab2');
    const gone = await proposeNs(a.engine, 'lab3');
    await decided(a.engine, CP, 'reject', APPROVER, { id: nope.id, reason: 'no' });
    await decided(a.engine, CP, 'withdraw', PROPOSER, { id: gone.id });
    expect(heard).toEqual([]);
    await decided(a.engine, CP, 'approve', APPROVER, { id: ok.id });
    expect(heard).toEqual(['lab1']);
    expect(b.engine.namespaceState('lab1')).toBe('live');
    expect((await proposeType(b.engine, 'lab1', 'Sample')).status).toBe('awaiting');
    // A host gating new namespaces installs nothing from a message whose row is not live.
    for (const ns of ['lab2', 'lab3']) await pubsub.notify(CLUSTER_CHANNEL, ns);
    for (const engine of [a.engine, b.engine]) {
      expect(['lab2', 'lab3'].map((ns) => engine.namespaceState(ns))).toEqual(['absent', 'absent']);
    }
  });

  it('a peer publishes an approved word, and nothing for an earned or vetoed one', async () => {
    const pubsub = new Loopback();
    const earned = { status: 'earned', uses: PROMOTE_USES, lastUseAt: T0 };
    const start = wordRow('app', 'start', earned);
    const stop = wordRow('app', 'stop', earned);
    const config = { ...GATED, pubsub, now: () => T0 };
    const a = await bootTask(config, async (control) => {
      await control.write('ActionProposal', [start, stop]);
    });
    const b = await bootGated(config, [a.app, a.control]);
    for (const row of [start, stop]) await pubsub.notify(ACTIONS_CHANNEL, row.id);
    expect(shared(b.engine)).toEqual([]);
    expect(layerOf(b.engine).nameState('app/Task', 'stop', 'agent', T0)).toBe('own');
    await done(a.engine, ADMIN, `${CP}/updateActionProposal`, { id: stop.id, archived: true }, ID);
    expect(layerOf(b.engine).nameState('app/Task', 'stop', 'agent', T0)).toBe('closed');
    expect(shared(b.engine)).toEqual([]);
    await done(a.engine, APPROVER, `${CP}/approve_proposal`, { id: start.id }, WORD);
    expect(shared(b.engine)).toEqual(['start']);
  });
});

const POSTGRES_URL = process.env.POSTGRES_URL;
const PG = 'kgaterace';
const PG_LABS = ['kgrlab1', 'kgrlab2', 'kgrlab3', 'kgrlab4'];
const PG_HELD = NOT_LIVE.map((_s, i) => `kgrheld${i}`);
const PG_GATE = { gatedNamespaces: [PG], gateNewNamespaces: true };
/** Trials per race; each boots two engines. */
const TRIALS = 5;
/** What a call losing a race may get: a documented refusal, or Postgres aborting it to break a deadlock. */
const LOST = ['not_awaiting', 'write_conflict'];

describe.skipIf(!POSTGRES_URL)('the gate on Postgres', () => {
  let sql: Sql;
  let edges: PgEdgesStore;
  let datasets: MemoryDatasetRegistry;
  const ds = (ns: string): Dataset => datasets.get(ns) as Dataset;

  async function pgBoot(
    config: Partial<ProposalsPluginConfig> = PG_GATE,
    pubsub: PubSub = createNoopPubSub()
  ): Promise<Engine> {
    const datasetFor = (n: string): Dataset | undefined => datasets.get(n);
    const loaded = await loadPlugins({
      plugins: [createProposalsPlugin({ ownedNamespaces: [PG], pubsub, datasetFor, ...config })],
      datasetFor,
      edges
    });
    const engine = new Engine({ namespaces: loaded.namespaces, datasets, edges });
    await loaded.runOnStart(engine);
    return engine;
  }

  /** Deletes this suite's rows: its namespaces', and its control-plane records. */
  async function clean(): Promise<void> {
    await storageSettled();
    await deleteNamespaces(sql, PG, ...PG_LABS, ...PG_HELD);
    for (const [type, where] of [
      ['NamespaceProposal', { ns: { in: [...PG_LABS, ...PG_HELD] } }],
      ['ActionProposal', { targetNamespace: { eq: PG } }]
    ] as const) {
      const { rows } = await ds(CP).read(type, { where, includeDeleted: true, limit: 10000 });
      await ds(CP).purge(
        type,
        rows.map((r) => r.id)
      );
    }
  }

  /** The stored `kind` row `id`. */
  async function stored(ns: string, kind: string, id: unknown): Promise<Row | undefined> {
    return (await ds(ns).read(kind, { id: String(id) })).rows[0];
  }

  beforeAll(() => {
    sql = postgres(POSTGRES_URL as string, { onnotice: () => {}, max: 10 });
    edges = new PgEdgesStore({ sql });
    datasets = new MemoryDatasetRegistry();
    for (const n of [PG, CP, ...PG_LABS, ...PG_HELD]) {
      datasets.set(n, new PgDataset({ namespace: n, sql, edgesStore: edges }));
    }
  });

  beforeEach(clean, 60_000);

  afterAll(async () => {
    await clean();
    await sql.end({ timeout: 5 });
  });

  /** Boots with Ticket (`status` over VOCAB) approved in PG and one stored Ticket per value. */
  async function withTicket(): Promise<Engine> {
    const engine = await pgBoot();
    const ticket = await done(engine, PROPOSER, `${PG}/propose_type`, {
      typeName: 'Ticket',
      fields: { status: STATUS }
    });
    await decided(engine, PG, 'approve', APPROVER, { id: ticket.id });
    await storageSettled();
    for (const status of VOCAB) {
      await done(engine, ADMIN, `${PG}/createTicket`, { status }, ID);
    }
    return engine;
  }

  it('a same-spec field proposal returns the row that applied it, not a rejected or awaiting one', async () => {
    const engine = await withTicket();
    const wide = { kind: 'scalar', type: 'string', enum: ['a', 'b'] };
    const level = { targetType: 'Ticket', fieldName: 'level' };
    const narrow = { ...level, fieldSpec: { ...wide, enum: ['a'] }, valueMap: { b: 'a' } };
    const rejected = await proposeField(engine, PG, { ...level, fieldSpec: wide });
    await decided(engine, PG, 'reject', APPROVER, { id: rejected.id, reason: 'no' });
    const approved = await proposeField(engine, PG, { ...level, fieldSpec: wide });
    await decided(engine, PG, 'approve', APPROVER, { id: approved.id });
    const refused = await proposeField(engine, PG, narrow);
    await decided(engine, PG, 'reject', APPROVER, { id: refused.id, reason: 'no' });
    await proposeField(engine, PG, narrow);

    const same = await proposeField(engine, PG, { ...level, fieldSpec: wide });
    expect(same).toMatchObject({ id: approved.id, status: 'applied', applied: true });
  });

  it("a value-map narrowing rewrites stored rows in the approver's transaction, and a refused approval changes nothing", async () => {
    const engine = await withTicket();
    const vocabulary = (e: Engine) => fieldsOf(e, PG, 'Ticket')?.status;
    const narrowing = (valueMap: Record<string, string>) =>
      proposeField(engine, PG, {
        targetType: 'Ticket',
        fieldName: 'status',
        fieldSpec: NARROW,
        valueMap
      });
    const unchanged = async (id: unknown) => {
      expect(await statuses(ds(PG), 'Ticket')).toEqual(['doing', 'done', 'open']);
      expect(vocabulary(engine)).toMatchObject({ enum: VOCAB });
      expect((await stored(PG, 'FieldProposal', id))?.status).toBe('awaiting');
    };
    // The stored 'doing' is unmapped: refused at approval.
    const unmapped = await narrowing({});
    const refused = await decide(engine, PG, 'approve', APPROVER, { id: unmapped.id });
    expect(refused.errors?.[0]?.code).toBe('unmapped_source_values');
    await unchanged(unmapped.id);
    await decided(engine, PG, 'withdraw', PROPOSER, { id: unmapped.id });

    // The first approval rewrites, the second is refused, and the rewrite rolls back with both.
    const row = await narrowing({ doing: 'open' });
    const twice = await engine.mutate({
      ctx: APPROVER,
      frame: {
        [`${PG}/approve_proposal`]: [
          { params: { id: row.id }, fields: ID },
          { params: { id: row.id }, fields: ID }
        ]
      }
    });
    expect(twice.errors?.[0]?.code).toBe('not_awaiting');
    await unchanged(row.id);

    expect(await decided(engine, PG, 'approve', APPROVER, { id: row.id })).toMatchObject({
      status: 'applied',
      decidedBy: 'owner'
    });
    expect(await statuses(ds(PG), 'Ticket')).toEqual(['done', 'open', 'open']);
    expect(vocabulary(engine)).toMatchObject({ enum: ['open', 'done'] });
    await storageSettled();
    expect(vocabulary(await pgBoot())).toMatchObject({ enum: ['open', 'done'] });
  });

  it('a namespace approval Postgres rolls back leaves nothing installed, and the row awaiting', async () => {
    const [lab] = PG_LABS as [string];
    const engine = await pgBoot();
    const row = await proposeNs(engine, lab);
    await approveTwiceAtOnce(engine, row.id);
    expect(engine.namespaceState(lab)).toBe('absent');
    expect(await stored(CP, 'NamespaceProposal', row.id)).toMatchObject({
      status: 'awaiting',
      applied: false
    });
    expect((await pgBoot()).namespaceState(lab)).toBe('absent');
    await decided(engine, CP, 'approve', APPROVER, { id: row.id });
    expect(engine.namespaceState(lab)).toBe('live');
  });

  it('a stranded record resumed beside a gated one installs the namespace gated', async () => {
    const [lab] = PG_LABS as [string];
    const engine = await pgBoot({});
    // The same rows, written the same way, as the memory test of this case.
    await ds(CP).write('NamespaceProposal', [
      nsRow(lab, {
        id: '00000000-0000-4000-8000-000000000001',
        applied: false,
        appliedAt: null,
        status: undefined
      }),
      nsRow(lab, { id: 'ffffffff-ffff-4fff-bfff-ffffffffffff', gated: true, proposedBy: 'one' })
    ]);
    const resumed = await proposeNs(engine, lab);
    expect(resumed).toMatchObject({ proposedBy: 'agent', applied: true, gated: true });
    expect((await proposeType(engine, lab, 'Sample')).status).toBe('awaiting');
  });

  it.each([
    ['the stranded record', true],
    ['the gated record', false]
  ])(
    'of a stranded and a gated record for one name, the older decides whatever the ids: %s',
    async (_n, strandedOlder) => {
      const [lab] = PG_LABS as [string];
      const engine = await pgBoot({});
      // Written one after the other, the older with the higher id.
      const [older, newer] = [
        'ffffffff-ffff-4fff-bfff-ffffffffffff',
        '00000000-0000-4000-8000-000000000001'
      ];
      const stranded = nsRow(lab, {
        id: strandedOlder ? older : newer,
        applied: false,
        appliedAt: null,
        status: undefined
      });
      const gated = nsRow(lab, {
        id: strandedOlder ? newer : older,
        gated: true,
        proposedBy: 'one'
      });
      // A second apart: rows stamped in the same millisecond would tie, and the id would decide.
      for (const [i, row] of (strandedOlder ? [stranded, gated] : [gated, stranded]).entries()) {
        await ds(CP).write('NamespaceProposal', [row], { now: new Date(T0.getTime() + i * 1000) });
      }
      const env = await call(engine, PROPOSER, `${CP}/propose_namespace`, {
        ns: lab,
        proposedReason: 'r'
      });
      if (strandedOlder) {
        expect(env.errors).toBeUndefined();
        expect((await stored(CP, 'NamespaceProposal', stranded.id))?.gated).toBe(true);
        expect((await proposeType(engine, lab, 'Sample')).status).toBe('awaiting');
      } else {
        expect(env.errors?.[0]?.code).toBe('namespace_already_proposed');
        expect(engine.namespaceState(lab)).toBe('absent');
      }
    }
  );

  it.each([
    ['the gated row first', true],
    ['the gated row second', false]
  ])(
    'two live rows for one name, %s: gated at boot under either setting',
    async (_n, gatedFirst) => {
      const [lab] = PG_LABS as [string];
      const rows = [
        nsRow(lab, { gated: true, proposedBy: 'one' }),
        nsRow(lab, { proposedBy: 'two' })
      ];
      for (const row of gatedFirst ? rows : rows.reverse()) {
        await ds(CP).write('NamespaceProposal', [row]);
      }
      for (const [config, typeName] of [
        [{}, 'Sample'],
        [PG_GATE, 'Other']
      ] as const) {
        const engine = await pgBoot(config);
        expect(engine.namespaceState(lab)).toBe('live');
        expect((await proposeType(engine, lab, typeName)).status).toBe('awaiting');
      }
    }
  );

  it('after a restart only approved types, fields and namespaces are live, and every decision is still attributed', async () => {
    const engine = await pgBoot();
    const types = [];
    for (const t of ['A', 'B', 'C', 'D']) types.push(await proposeType(engine, PG, t));
    const spaces = [];
    for (const ns of PG_LABS) spaces.push(await proposeNs(engine, ns));
    for (const [home, kind, [waits, ok, nope, gone]] of [
      [PG, 'TypeProposal', types],
      [CP, 'NamespaceProposal', spaces]
    ] as const) {
      await decided(engine, home, 'approve', APPROVER, { id: ok?.id, reason: 'fine' });
      await decided(engine, home, 'reject', OWNER2, { id: nope?.id, reason: 'no' });
      await decided(engine, home, 'withdraw', PROPOSER, { id: gone?.id });
      expect((await stored(home, kind, waits?.id))?.status).toBe('awaiting');
    }
    await ds(PG).write('TypeProposal', heldTypes());
    await ds(PG).write('FieldProposal', heldFields('B'));
    await ds(CP).write('NamespaceProposal', heldSpaces('kgrheld'));
    const read = async (e: Engine) => ({
      types: await decisions(e, `${PG}/TypeProposal`),
      fields: await decisions(e, `${PG}/FieldProposal`),
      spaces: await decisions(e, `${CP}/NamespaceProposal`, {
        ns: { in: [...PG_LABS, ...PG_HELD] }
      })
    });
    const before = await read(engine);
    expect(
      types.map((t) => [
        before.types[String(t.id)]?.status,
        before.types[String(t.id)]?.decidedBy ?? null
      ])
    ).toEqual([
      ['awaiting', null],
      ['applied', 'owner'],
      ['rejected', 'owner2'],
      ['withdrawn', null]
    ]);
    await storageSettled();

    const e2 = await pgBoot({ gatedNamespaces: [PG] });
    const live = ['A', 'B', 'C', 'D', 'Held0', 'Held1', 'Held2'].map(
      (t) => e2.schemaFor(PG).types[t] !== undefined
    );
    expect(live).toEqual([false, true, false, false, false, false, false]);
    for (const f of HELD) expect(fieldsOf(e2, PG, 'B')?.[f]).toBeUndefined();
    expect([...PG_LABS, ...PG_HELD].map((ns) => e2.namespaceState(ns))).toEqual([
      'absent',
      'live',
      'absent',
      'absent',
      'absent',
      'absent',
      'absent'
    ]);
    expect(await read(e2)).toEqual(before);
    await decided(e2, PG, 'approve', APPROVER, { id: types[0]?.id });
    await decided(e2, CP, 'approve', APPROVER, { id: spaces[0]?.id });
    expect(e2.schemaFor(PG).types.A).toBeDefined();
    expect(e2.namespaceState(PG_LABS[0] as string)).toBe('live');
  });

  it('a peer on the same store applies an approved type or namespace, and nothing else', async () => {
    const pubsub = new Loopback();
    const a = await pgBoot(PG_GATE, pubsub);
    const b = await pgBoot(PG_GATE, pubsub);
    const ok = await proposeType(a, PG, 'Shipment');
    const nope = await proposeType(a, PG, 'Nope');
    const [lab, lab2] = PG_LABS as [string, string];
    const space = await proposeNs(a, lab);
    const refusedSpace = await proposeNs(a, lab2);
    await decided(a, PG, 'reject', APPROVER, { id: nope.id, reason: 'no' });
    await decided(a, CP, 'reject', APPROVER, { id: refusedSpace.id, reason: 'no' });
    await pubsub.notify(`_substrate_proposals_${PG}`, String(nope.id));
    await pubsub.notify(CLUSTER_CHANNEL, lab2);
    expect(b.schemaFor(PG).types.Nope).toBeUndefined();
    expect(b.namespaceState(lab2)).toBe('absent');
    await decided(a, PG, 'approve', APPROVER, { id: ok.id });
    await decided(a, CP, 'approve', APPROVER, { id: space.id });
    expect(b.schemaFor(PG).types.Shipment).toBeDefined();
    expect(b.namespaceState(lab)).toBe('live');
    expect((await proposeType(b, lab, 'Sample')).status).toBe('awaiting');
  });

  /**
   * Proposes Shipment in PG on a fresh engine, runs `race` on its id, and
   * checks the end state: every call succeeded or lost with a refusal in
   * LOST; the row is in one state, applied exactly when its status says so,
   * and this engine's registry and a restarted engine's agree with it.
   * Returns each call's code ('ok' for success) and the row.
   */
  async function trial(
    race: (engine: Engine, id: unknown) => Array<Promise<PackEnvelope>>
  ): Promise<{ codes: string[]; row: Row }> {
    await clean();
    const engine = await pgBoot();
    const proposal = await proposeType(engine, PG, 'Shipment');
    const replies = await Promise.all(race(engine, proposal.id));
    const codes = replies.map((env) => env.errors?.[0]?.code ?? 'ok');
    for (const code of codes) expect(['ok', ...LOST]).toContain(code);
    const row = (await stored(PG, 'TypeProposal', proposal.id)) as Row;
    expect(['applied', 'rejected', 'withdrawn', 'awaiting']).toContain(row.status);
    const live = engine.schemaFor(PG).types.Shipment !== undefined;
    expect(live).toBe(row.status === 'applied');
    expect(row.applied === true).toBe(row.status === 'applied');
    await storageSettled();
    const restarted = await pgBoot();
    expect(restarted.schemaFor(PG).types.Shipment !== undefined).toBe(isLiveProposal(row));
    return { codes, row };
  }

  const approve = (who: Ctx) => (engine: Engine, id: unknown) =>
    decide(engine, PG, 'approve', who, { id });

  it('approve racing withdraw: the proposal ends applied or withdrawn, never both', async () => {
    for (let i = 0; i < TRIALS; i++) {
      const { codes, row } = await trial((engine, id) => [
        approve(APPROVER)(engine, id),
        decide(engine, PG, 'withdraw', PROPOSER, { id })
      ]);
      expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
      expect(row).toMatchObject(
        codes[0] === 'ok'
          ? { status: 'applied', decidedBy: 'owner' }
          : { status: 'withdrawn', applied: false }
      );
    }
  }, 120_000);

  it('approve racing reject: the proposal ends applied or rejected, decided by the winner', async () => {
    for (let i = 0; i < TRIALS; i++) {
      const { codes, row } = await trial((engine, id) => [
        approve(APPROVER)(engine, id),
        decide(engine, PG, 'reject', OWNER2, { id, reason: 'no' })
      ]);
      expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
      expect(row).toMatchObject(
        codes[0] === 'ok'
          ? { status: 'applied', decidedBy: 'owner' }
          : { status: 'rejected', decidedBy: 'owner2', decisionReason: 'no' }
      );
    }
  }, 120_000);

  it('two approvals by two approvers: one applies it, once', async () => {
    for (let i = 0; i < TRIALS; i++) {
      const { codes, row } = await trial((engine, id) => [
        approve(APPROVER)(engine, id),
        approve(OWNER2)(engine, id)
      ]);
      expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
      expect(row).toMatchObject({
        status: 'applied',
        decidedBy: codes[0] === 'ok' ? 'owner' : 'owner2'
      });
    }
  }, 120_000);

  it('approve racing an admin archive: an archived proposal is never approved', async () => {
    for (let i = 0; i < TRIALS; i++) {
      const { codes, row } = await trial((engine, id) => [
        approve(APPROVER)(engine, id),
        call(engine, ADMIN, `${PG}/updateTypeProposal`, { id, archived: true }, ID)
      ]);
      expect(row.archived).toBe(true);
      // The archive lands either way; an approval that came after it was refused.
      expect(codes[1]).toBe('ok');
      expect(row.status).toBe(codes[0] === 'ok' ? 'applied' : 'awaiting');
      if (codes[0] === 'ok') expect(row.decidedBy).toBe('owner');
      else expect(row.decidedBy ?? null).toBeNull();
    }
  }, 120_000);

  it('the same type proposed twice at once leaves exactly one awaiting row', async () => {
    for (let i = 0; i < TRIALS; i++) {
      await clean();
      const engine = await pgBoot();
      const other = as('agent2', ['read', 'mutate', 'substrate.propose']);
      const replies = await Promise.all(
        [PROPOSER, other].map((who) =>
          call(engine, who, `${PG}/propose_type`, { typeName: 'Shipment', fields: { t: STRING } })
        )
      );
      const codes = replies.map((env) => env.errors?.[0]?.code ?? 'ok').sort();
      expect([
        ['ok', 'type_already_proposed'],
        ['ok', 'write_conflict']
      ]).toContainEqual(codes);
      const rows = (
        await ds(PG).read('TypeProposal', { where: { typeName: { eq: 'Shipment' } }, limit: 10 })
      ).rows;
      expect(rows.map((r) => r.status)).toEqual(['awaiting']);
      expect(engine.schemaFor(PG).types.Shipment).toBeUndefined();
    }
  }, 120_000);

  /**
   * Stores Task (field `t`) approved in PG and one word per trial on it, each
   * `over`; boots with `config`, so the words are loaded.
   */
  async function withWords(config: Partial<ProposalsPluginConfig>, over: Record<string, unknown>) {
    const engine = await pgBoot();
    const task = await proposeType(engine, PG, 'Task');
    await decided(engine, PG, 'approve', APPROVER, { id: task.id });
    await storageSettled();
    const names = ['stepa', 'stepb', 'stepc', 'stepd', 'stepe'].slice(0, TRIALS);
    const words = names.map((name) => wordRow(PG, name, over));
    await ds(CP).write('ActionProposal', words);
    return { racing: await pgBoot(config), words };
  }

  it('a use crossing the threshold racing its approval: the word is earned or promoted, and promoted only by the approval', async () => {
    const at = new Date(T0.getTime() + USE_SPACING_MS);
    const config = { ...PG_GATE, now: () => at };
    const { racing, words } = await withWords(config, { uses: PROMOTE_USES - 1, lastUseAt: T0 });
    for (const [i, word] of words.entries()) {
      const sketch = `create Task t=y as $t; ${word.name} Task $t`;
      const approve = () => call(racing, APPROVER, `${CP}/approve_proposal`, { id: word.id }, WORD);
      // The use is recorded in its own transaction once the sketch commits. Even trials
      // start the approval beside the sketch, odd ones beside the recording.
      const early = i % 2 === 0 ? approve() : undefined;
      const used = await racing.act({ sketch, namespace: PG, ctx: { ...PROPOSER, now: at } });
      expect(used).toMatchObject({ ok: true });
      const [approval] = await Promise.all([early ?? approve(), layerOf(racing).settled()]);
      const code = approval.errors?.[0]?.code ?? 'ok';
      expect(['ok', ...LOST]).toContain(code);
      const record = (await stored(CP, 'ActionProposal', word.id)) as Row;
      expect(Number(record.uses)).toBe(PROMOTE_USES);
      if (code === 'ok') {
        expect(record).toMatchObject({ status: 'promoted', decidedBy: 'owner' });
      } else {
        expect(record.status).toBe('earned');
        expect(record.decidedBy ?? null).toBeNull();
      }
      expect(shared(racing, PG).includes(word.name)).toBe(code === 'ok');
    }
    await storageSettled();
    const restarted = await pgBoot(config);
    const promoted = (
      await ds(CP).read('ActionProposal', { where: { targetNamespace: { eq: PG } }, limit: 100 })
    ).rows
      .filter((r) => r.status === 'promoted')
      .map((r) => String(r.name))
      .sort();
    expect(shared(restarted, PG)).toEqual(promoted);
  }, 120_000);

  it('approve racing a veto: the word ends vetoed, or approved then retired, and is shared by neither', async () => {
    const config = { ...PG_GATE, now: () => T0 };
    const earned = { status: 'earned', uses: PROMOTE_USES, lastUseAt: T0 };
    const { racing, words } = await withWords(config, earned);
    for (const word of words) {
      const [approval, veto] = await Promise.all([
        call(racing, APPROVER, `${CP}/approve_proposal`, { id: word.id }, WORD),
        call(racing, ADMIN, `${CP}/updateActionProposal`, { id: word.id, archived: true }, ID)
      ]);
      const code = approval.errors?.[0]?.code ?? 'ok';
      expect(['ok', ...LOST]).toContain(code);
      expect(veto.errors).toBeUndefined();
      const record = (await stored(CP, 'ActionProposal', word.id)) as Row;
      expect(record).toMatchObject({
        archived: true,
        status: code === 'ok' ? 'retired' : 'vetoed'
      });
      expect(record.decidedBy ?? null).toBe(code === 'ok' ? 'owner' : null);
      expect(shared(racing, PG)).toEqual([]);
    }
    await storageSettled();
    expect(shared(await pgBoot(config), PG)).toEqual([]);
  }, 120_000);
});
