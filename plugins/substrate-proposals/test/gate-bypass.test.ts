/**
 * In a gated namespace a proposal record becomes live only through
 * `approve_proposal`. Each test is an attack by direct write on the record
 * types, run by a propose-only key, an admin key and a key holding every
 * capability: each is refused, the stored row is unchanged, and a reboot
 * applies nothing it should not. The gate's row lock is also run on Postgres
 * (skipped when POSTGRES_URL is absent).
 */

import { randomUUID } from 'node:crypto';
import { backfillFieldRoute, PROPOSAL_NOTE_FIELDS } from '@mnmal-ai/substrate-compose';
import { Engine, loadPlugins } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import { PgDataset, PgEdgesStore } from '@mnmal-ai/substrate-dataset-pg';
import type {
  Dataset,
  PackEnvelope,
  RequestContext,
  Row,
  SubstrateRequest
} from '@mnmal-ai/substrate-types';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BENIGN_PROPOSAL_FIELDS } from '../src/capability.js';
import type { ProposalsPluginConfig, PubSub } from '../src/config.js';
import { CONTROL_NAMESPACE } from '../src/control-plane.js';
import { createNoopPubSub, createProposalsPlugin, storageSettled } from '../src/index.js';
import { ADMIN, APPROVER, as, bootGated, PROPOSER } from './_gate.js';
import { deleteNamespaces } from './_layout.js';

type Ctx = Partial<RequestContext>;
type Kind = 'TypeProposal' | 'FieldProposal';

const GATED = { gatedNamespaces: ['app'] };
const T0 = new Date('2026-05-06T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string' };
const TASK = '00000000-0000-4000-8000-000000000001';

/** A key holding every capability the plugin checks. */
const EVERY = as('all', [
  'read',
  'mutate',
  'substrate.propose',
  'substrate.index',
  'substrate.approve',
  'admin'
]);
const KEYS: Array<[string, Ctx]> = [
  ['a propose-only key', PROPOSER],
  ['an admin key', ADMIN],
  ['a key holding every capability', EVERY]
];

/** A stored TypeProposal row, applied and live, as boot replays it. */
function typeRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: randomUUID(),
    fieldsJson: JSON.stringify({ t: STRING }),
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

/** A stored FieldProposal row on Task, applied and live, as boot replays it. */
function fieldRow(over: Record<string, unknown>): Record<string, unknown> {
  const { fieldsJson: _f, ...rest } = typeRow({});
  return { ...rest, targetType: 'Task', fieldSpecJson: JSON.stringify(STRING), ...over };
}

/**
 * Boots with `app` holding the applied type Task (field `t`) and one stored
 * Task; `seed` writes more rows before boot.
 */
async function boot(
  config: Partial<ProposalsPluginConfig> = GATED,
  seed: (app: MemoryDataset, control: MemoryDataset) => Promise<void> = async () => {},
  more: MemoryDataset[] = []
) {
  const app = new MemoryDataset({ namespace: 'app' });
  const control = new MemoryDataset({ namespace: '_system_proposals' });
  await app.write('TypeProposal', [typeRow({ id: TASK, typeName: 'Task' })]);
  await app.write('Task', [{ t: 'x' }]);
  await seed(app, control);
  return bootGated(config, [app, control, ...more]);
}

/** `app/<key>` with `params` (or an array of params) as `who`; the envelope. */
function write(
  engine: Engine,
  who: Ctx,
  key: string,
  params: Record<string, unknown> | Array<Record<string, unknown>>
) {
  const frame = Array.isArray(params)
    ? params.map((p) => ({ params: p, fields: { id: true } }))
    : { params, fields: { id: true } };
  return engine.mutate({ ctx: who, frame: { [`app/${key}`]: frame } });
}

/** A copy of the stored row: memory hands back its stored row, which a later write changes in place. */
async function stored(ds: MemoryDataset, kind: Kind, id: unknown): Promise<Row | undefined> {
  const row = (await ds.read(kind, { id: id as string })).rows[0];
  return row === undefined ? undefined : { ...row };
}

/** The ids of every stored `kind` row, archived ones included. */
async function ids(ds: MemoryDataset, kind: Kind): Promise<unknown[]> {
  return (await ds.read(kind, { limit: 1000 })).rows.map((r) => r.id).sort();
}

/** `app/propose_type` of `typeName` with one string field `t`, as `who`; the awaiting row. */
async function proposeType(engine: Engine, typeName = 'Shipment', who: Ctx = PROPOSER) {
  const env = await engine.mutate({
    ctx: who,
    frame: {
      'app/propose_type': {
        params: { typeName, fields: { t: STRING } },
        fields: { id: true, shortId: true, status: true }
      }
    }
  });
  expect(env.errors).toBeUndefined();
  const row = env.data?.['app/propose_type'] as Row;
  expect(row.status).toBe('awaiting');
  return row;
}

/** `app/propose_field` of `fieldName` on Task; the awaiting row. */
async function proposeField(engine: Engine, fieldName = 'note') {
  const env = await engine.mutate({
    ctx: PROPOSER,
    frame: {
      'app/propose_field': {
        params: { targetType: 'Task', fieldName, fieldSpec: STRING, proposedReason: 'r' },
        fields: { id: true, shortId: true, status: true }
      }
    }
  });
  expect(env.errors).toBeUndefined();
  const row = env.data?.['app/propose_field'] as Row;
  expect(row.status).toBe('awaiting');
  return row;
}

/** `app/<op>_proposal` with `params`; the envelope. */
function decide(
  engine: Engine,
  op: 'approve' | 'reject' | 'withdraw',
  who: Ctx,
  params: Record<string, unknown>
) {
  return engine.mutate({
    ctx: who,
    frame: { [`app/${op}_proposal`]: { params, fields: { id: true, status: true } } }
  });
}

/** The live fields of `type` in `app`. */
function fieldsOf(engine: Engine, type: string): Record<string, unknown> | undefined {
  return engine.registryFor('app')?.get(type)?.fields;
}

/**
 * Sends each `patch` as an update of the stored `kind` row `id` by `who` (a
 * patch's own `id` names the row another way), and expects every one refused
 * `code` with the row unchanged.
 */
async function refusedUpdates(
  engine: Engine,
  app: MemoryDataset,
  who: Ctx,
  kind: Kind,
  id: unknown,
  patches: Array<Record<string, unknown>>,
  code = 'gated_direct_write'
): Promise<void> {
  const before = await stored(app, kind, id);
  expect(before).toBeDefined();
  for (const patch of patches) {
    const env = await write(engine, who, `update${kind}`, { id, ...patch });
    expect({ patch, code: env.errors?.[0]?.code }).toEqual({ patch, code });
    expect(await stored(app, kind, id)).toEqual(before);
  }
}

describe('creating a proposal record directly in a gated namespace', () => {
  it.each(KEYS)('%s cannot create a TypeProposal row, applied or not', async (_n, who) => {
    const { engine, app, reboot } = await boot();
    const before = await ids(app, 'TypeProposal');
    for (const applied of [true, false]) {
      const env = await write(engine, who, 'createTypeProposal', {
        typeName: 'Smuggled',
        fieldsJson: JSON.stringify({ t: STRING }),
        proposedAt: T0,
        proposedReason: 'r',
        applied,
        supersededByCode: false,
        archived: false
      });
      expect(env.errors?.[0]?.code).toBe('gated_direct_write');
    }
    expect(await ids(app, 'TypeProposal')).toEqual(before);
    expect((await reboot()).schemaFor('app').types.Smuggled).toBeUndefined();
  });

  it.each(KEYS)('%s cannot create a FieldProposal row directly', async (_n, who) => {
    const { engine, app, reboot } = await boot();
    const env = await write(engine, who, 'createFieldProposal', {
      targetType: 'Task',
      fieldName: 'smuggled',
      fieldSpecJson: JSON.stringify(STRING),
      proposedAt: T0,
      proposedReason: 'r',
      applied: true,
      supersededByCode: false,
      archived: false
    });
    expect(env.errors?.[0]?.code).toBe('gated_direct_write');
    expect(await ids(app, 'FieldProposal')).toEqual([]);
    expect(fieldsOf(await reboot(), 'Task')?.smuggled).toBeUndefined();
  });
});

describe('updating a proposal record directly in a gated namespace', () => {
  it.each(KEYS)('%s cannot set applied on an awaiting row', async (_n, who) => {
    const { engine, app, reboot } = await boot();
    const type = await proposeType(engine);
    const field = await proposeField(engine);
    for (const [kind, row] of [
      ['TypeProposal', type],
      ['FieldProposal', field]
    ] as const) {
      // By its id and by its short id, as the update resolver finds it.
      await refusedUpdates(engine, app, who, kind, row.id, [
        { applied: true },
        { id: row.shortId, applied: true }
      ]);
    }
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Shipment).toBeUndefined();
    expect(fieldsOf(restarted, 'Task')?.note).toBeUndefined();
  });

  it.each(KEYS)('%s cannot write a row the gate cannot load', async (_n, who) => {
    const { engine, app } = await boot();
    const before = await ids(app, 'TypeProposal');
    for (const id of [randomUUID(), 9999]) {
      const update = await write(engine, who, 'updateTypeProposal', {
        id,
        typeName: 'Smuggled',
        applied: true
      });
      expect(update.errors?.[0]?.code).toBe('gated_direct_write');
      const remove = await write(engine, who, 'deleteTypeProposal', { id });
      expect(remove.errors?.[0]?.code).toBe('gated_direct_write');
    }
    expect(await ids(app, 'TypeProposal')).toEqual(before);
  });

  it.each(KEYS)(
    '%s cannot edit an awaiting row, so approval applies what was proposed',
    async (_n, who) => {
      const { engine, app } = await boot();
      const type = await proposeType(engine);
      const field = await proposeField(engine);
      await refusedUpdates(engine, app, who, 'TypeProposal', type.id, [
        { fieldsJson: JSON.stringify({ u: STRING }) },
        { typeName: 'Other' },
        { actionsJson: '{}' },
        { expectedSize: 'large' },
        { proposedReason: 'x' },
        { proposedAt: new Date('2026-01-01T00:00:00Z') },
        { resultingSchemaVersion: 'v9' },
        { appliedAt: T0 },
        { supersededByCode: true },
        { archived: false },
        { archived: true, applied: true },
        { archived: true, proposedReason: 'x' }
      ]);
      await refusedUpdates(engine, app, who, 'FieldProposal', field.id, [
        { fieldSpecJson: JSON.stringify({ kind: 'scalar', type: 'number' }) },
        { valueMapJson: JSON.stringify({ x: 'y' }) },
        { targetType: 'Other' },
        { fieldName: 'other' },
        { proposedReason: 'x' },
        { appliedAt: T0 }
      ]);
      expect((await decide(engine, 'approve', APPROVER, { id: type.id })).errors).toBeUndefined();
      expect(fieldsOf(engine, 'Shipment')?.t).toBeDefined();
      expect(fieldsOf(engine, 'Shipment')?.u).toBeUndefined();
      expect(engine.schemaFor('app').types.Other).toBeUndefined();
    }
  );

  it.each([
    ['an index key', as('indexer', ['read', 'mutate', 'substrate.propose', 'substrate.index'])],
    ['a key holding every capability', EVERY]
  ])('%s cannot rewrite the indexes or order of an awaiting row', async (_n, who) => {
    const { engine, app } = await boot();
    const type = await proposeType(engine);
    await refusedUpdates(engine, app, who, 'TypeProposal', type.id, [
      { indexesJson: JSON.stringify([{ fields: ['t'] }]) },
      { orderedByJson: JSON.stringify([{ field: 't', direction: 'asc' }]) }
    ]);
  });

  it.each(KEYS)('%s cannot un-supersede a superseded awaiting row', async (_n, who) => {
    const id = randomUUID();
    const { engine, app } = await boot(GATED, async (ds) => {
      await ds.write('TypeProposal', [
        typeRow({
          id,
          typeName: 'Shipment',
          proposedBy: 'agent',
          applied: false,
          appliedAt: null,
          supersededByCode: true,
          status: 'awaiting'
        })
      ]);
    });
    await refusedUpdates(engine, app, who, 'TypeProposal', id, [{ supersededByCode: false }]);
    expect((await decide(engine, 'approve', APPROVER, { id })).errors?.[0]?.code).toBe(
      'not_awaiting'
    );
  });

  it.each(KEYS)('%s cannot un-archive a row', async (_n, who) => {
    const gone = randomUUID();
    const waiting = randomUUID();
    const { engine, app, reboot } = await boot(GATED, async (ds) => {
      await ds.write('TypeProposal', [
        typeRow({ id: gone, typeName: 'Gone', archived: true }),
        typeRow({
          id: waiting,
          typeName: 'Waiting',
          proposedBy: 'agent',
          applied: false,
          appliedAt: null,
          archived: true,
          status: 'awaiting'
        })
      ]);
    });
    await refusedUpdates(engine, app, who, 'TypeProposal', gone, [{ archived: false }]);
    await refusedUpdates(engine, app, who, 'TypeProposal', waiting, [{ archived: false }]);
    expect((await decide(engine, 'approve', APPROVER, { id: waiting })).errors?.[0]?.code).toBe(
      'not_awaiting'
    );
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Gone).toBeUndefined();
    expect(restarted.schemaFor('app').types.Waiting).toBeUndefined();
  });

  it.each(KEYS)('%s cannot bring back a rejected or withdrawn row', async (_n, who) => {
    const { engine, app, reboot } = await boot();
    const rejected = await proposeType(engine, 'Shipment');
    const withdrawn = await proposeType(engine, 'Parcel');
    expect(
      (await decide(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' })).errors
    ).toBeUndefined();
    expect(
      (await decide(engine, 'withdraw', PROPOSER, { id: withdrawn.id })).errors
    ).toBeUndefined();
    for (const row of [rejected, withdrawn]) {
      await refusedUpdates(engine, app, who, 'TypeProposal', row.id, [
        { applied: true },
        { proposedReason: 'x' }
      ]);
    }
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Shipment).toBeUndefined();
    expect(restarted.schemaFor('app').types.Parcel).toBeUndefined();
  });

  it.each(KEYS)('%s cannot redefine or unapply a live row', async (_n, who) => {
    const { engine, app, reboot } = await boot();
    await refusedUpdates(engine, app, who, 'TypeProposal', TASK, [
      { fieldsJson: JSON.stringify({ u: STRING }) },
      { typeName: 'Renamed' },
      { actionsJson: '{}' },
      { applied: false },
      { supersededByCode: true },
      { appliedAt: T0 }
    ]);
    const restarted = await reboot();
    expect(fieldsOf(restarted, 'Task')?.t).toBeDefined();
    expect(fieldsOf(restarted, 'Task')?.u).toBeUndefined();
    expect(restarted.schemaFor('app').types.Renamed).toBeUndefined();
  });

  it.each(KEYS)(
    '%s cannot change when or why an applied row was proposed, or its schema version',
    async (_n, who) => {
      const { engine, app } = await boot();
      const type = await proposeType(engine);
      const field = await proposeField(engine);
      for (const row of [type, field]) {
        expect((await decide(engine, 'approve', APPROVER, { id: row.id })).errors).toBeUndefined();
      }
      const notes = [
        { proposedReason: 'x' },
        { proposedAt: new Date('2026-01-01T00:00:00Z') },
        { resultingSchemaVersion: 'v9' }
      ];
      await refusedUpdates(engine, app, who, 'TypeProposal', type.id, notes);
      await refusedUpdates(engine, app, who, 'FieldProposal', field.id, notes);
      await refusedUpdates(engine, app, who, 'TypeProposal', TASK, notes);
    }
  );

  it.each(KEYS)('%s cannot do any of it through a mutate array', async (_n, who) => {
    const empty = randomUUID();
    const live = randomUUID();
    const { engine, app, reboot } = await boot(GATED, async (ds) => {
      await ds.write('TypeProposal', [typeRow({ id: empty, typeName: 'Empty' })]);
      await ds.write('FieldProposal', [
        fieldRow({ id: live, targetType: 'Empty', fieldName: 'seeded' })
      ]);
    });
    const type = await proposeType(engine);
    const field = await proposeField(engine);
    const snapshot = async () => ({
      empty: await stored(app, 'TypeProposal', empty),
      type: await stored(app, 'TypeProposal', type.id),
      live: await stored(app, 'FieldProposal', live),
      field: await stored(app, 'FieldProposal', field.id)
    });
    const before = await snapshot();
    // One element the gate allows (archiving a live row of a type with no stored rows) beside
    // one it refuses, both orders.
    const pairs = [
      ['updateTypeProposal', { id: empty, archived: true }, { id: type.id, applied: true }],
      ['updateFieldProposal', { id: live, archived: true }, { id: field.id, applied: true }]
    ] as const;
    for (const [key, allowed, refused] of pairs) {
      for (const list of [
        [allowed, refused],
        [refused, allowed]
      ]) {
        const env = await write(engine, who, key, list);
        expect({ key, list, code: env.errors?.[0]?.code }).toEqual({
          key,
          list,
          code: 'gated_direct_write'
        });
      }
    }
    const creates = await write(engine, who, 'createTypeProposal', [
      {
        typeName: 'Smuggled',
        fieldsJson: '{}',
        proposedAt: T0,
        proposedReason: 'r',
        applied: true,
        supersededByCode: false,
        archived: false
      }
    ]);
    expect(creates.errors?.[0]?.code).toBe('gated_direct_write');
    expect(await snapshot()).toEqual(before);
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Shipment).toBeUndefined();
    expect(restarted.schemaFor('app').types.Smuggled).toBeUndefined();
    // Alone, each allowed element lands: the arrays above were refused for their other element.
    for (const [key, allowed] of pairs) {
      expect((await write(engine, who, key, allowed)).errors).toBeUndefined();
    }
    expect((await stored(app, 'TypeProposal', empty))?.archived).toBe(true);
    expect((await stored(app, 'FieldProposal', live))?.archived).toBe(true);
  });

  it.each(KEYS)('%s cannot write proposal records by filter', async (_n, who) => {
    const { engine, app } = await boot();
    const type = await proposeType(engine);
    const field = await proposeField(engine);
    for (const [kind, row] of [
      ['TypeProposal', type],
      ['FieldProposal', field]
    ] as const) {
      const before = await stored(app, kind, row.id);
      const where = { id: { eq: row.id } };
      const update = await write(engine, who, `updateMany${kind}`, {
        where,
        set: { applied: true }
      });
      expect(update.errors?.[0]?.code).toBe('capability_unsupported');
      const remove = await write(engine, who, `deleteMany${kind}`, { where });
      expect(remove.errors?.[0]?.code).toBe('capability_unsupported');
      expect(await stored(app, kind, row.id)).toEqual(before);
    }
  });
});

describe('archiving and deleting proposal records in a gated namespace', () => {
  it('a propose-only key cannot archive or delete an awaiting, rejected or withdrawn row', async () => {
    const { engine, app } = await boot();
    const awaiting = await proposeType(engine, 'Shipment');
    const field = await proposeField(engine);
    const rejected = await proposeType(engine, 'Parcel');
    const withdrawn = await proposeType(engine, 'Crate');
    expect(
      (await decide(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' })).errors
    ).toBeUndefined();
    expect(
      (await decide(engine, 'withdraw', PROPOSER, { id: withdrawn.id })).errors
    ).toBeUndefined();
    for (const [kind, row] of [
      ['TypeProposal', awaiting],
      ['FieldProposal', field],
      ['TypeProposal', rejected],
      ['TypeProposal', withdrawn]
    ] as const) {
      await refusedUpdates(engine, app, PROPOSER, kind, row.id, [{ archived: true }]);
      const env = await write(engine, PROPOSER, `delete${kind}`, { id: row.id });
      expect(env.errors?.[0]?.code).toBe('gated_direct_write');
      expect(await stored(app, kind, row.id)).toBeDefined();
    }
    // The proposer's own way to take back an awaiting proposal.
    expect(
      (await decide(engine, 'withdraw', PROPOSER, { id: awaiting.id })).errors
    ).toBeUndefined();
  });

  it('an admin can still archive an awaiting row and delete a rejected one', async () => {
    const { engine, app, reboot } = await boot();
    const awaiting = await proposeType(engine, 'Shipment');
    const field = await proposeField(engine);
    const rejected = await proposeType(engine, 'Parcel');
    expect(
      (await decide(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' })).errors
    ).toBeUndefined();
    const archive = await write(engine, ADMIN, 'updateTypeProposal', {
      id: awaiting.id,
      archived: true
    });
    expect(archive.errors).toBeUndefined();
    expect((await stored(app, 'TypeProposal', awaiting.id))?.archived).toBe(true);
    const del = await write(engine, ADMIN, 'deleteTypeProposal', { id: rejected.id });
    expect(del.errors).toBeUndefined();
    expect(await stored(app, 'TypeProposal', rejected.id)).toBeUndefined();
    const delField = await write(engine, ADMIN, 'deleteFieldProposal', { id: field.id });
    expect(delField.errors).toBeUndefined();
    expect(await stored(app, 'FieldProposal', field.id)).toBeUndefined();
    const restarted = await reboot();
    expect(restarted.schemaFor('app').types.Shipment).toBeUndefined();
    expect(restarted.schemaFor('app').types.Parcel).toBeUndefined();
    expect(fieldsOf(restarted, 'Task')?.note).toBeUndefined();
  });

  it('a propose-only key cannot archive a live row with stored rows', async () => {
    const { engine, app } = await boot();
    await refusedUpdates(
      engine,
      app,
      PROPOSER,
      'TypeProposal',
      TASK,
      [{ archived: true }],
      'policy_denied'
    );
  });

  it('a propose-only key may still archive a live row with no stored rows', async () => {
    const { engine, app } = await boot();
    const row = await proposeType(engine);
    expect((await decide(engine, 'approve', APPROVER, { id: row.id })).errors).toBeUndefined();
    const archive = await write(engine, PROPOSER, 'updateTypeProposal', {
      id: row.id,
      archived: true
    });
    expect(archive.errors).toBeUndefined();
    expect((await stored(app, 'TypeProposal', row.id))?.archived).toBe(true);
  });
});

describe('the same writes in an ungated namespace', () => {
  it('behave as before', async () => {
    const { engine, app, reboot } = await boot({});
    const env = await write(engine, ADMIN, 'createTypeProposal', {
      typeName: 'Smuggled',
      fieldsJson: JSON.stringify({ t: STRING }),
      proposedAt: T0,
      proposedReason: 'r',
      applied: true,
      supersededByCode: false,
      archived: false
    });
    expect(env.errors).toBeUndefined();
    const id = (env.data?.['app/createTypeProposal'] as Row | undefined)?.id;
    const rewrite = await write(engine, ADMIN, 'updateTypeProposal', {
      id,
      fieldsJson: JSON.stringify({ u: STRING })
    });
    expect(rewrite.errors).toBeUndefined();
    const array = await write(engine, PROPOSER, 'updateTypeProposal', [
      { id, proposedReason: 'a' },
      { id: TASK, proposedReason: 'b' }
    ]);
    expect(array.errors).toBeUndefined();
    expect((await stored(app, 'TypeProposal', TASK))?.proposedReason).toBe('b');
    expect(fieldsOf(await reboot(), 'Smuggled')?.u).toBeDefined();
  });

  it("a key that can propose may still change an applied row's note, time and schema version", async () => {
    const { engine, app } = await boot({});
    const at = new Date('2026-01-01T00:00:00Z');
    const env = await write(engine, PROPOSER, 'updateTypeProposal', {
      id: TASK,
      proposedReason: 'clearer',
      proposedAt: at,
      resultingSchemaVersion: 'v9'
    });
    expect(env.errors).toBeUndefined();
    expect(await stored(app, 'TypeProposal', TASK)).toMatchObject({
      proposedReason: 'clearer',
      proposedAt: at,
      resultingSchemaVersion: 'v9'
    });
  });
});

/**
 * The store-admin backfill route as compose mounts it, for a caller holding
 * admin in every namespace; one request per call, its response.
 */
function storeAdminBackfill(engine: Engine, app: MemoryDataset) {
  const route = backfillFieldRoute({
    resolveDataset: (ns) => (ns === 'app' ? app : null),
    schemaFor: (ns) => engine.schemaFor(ns),
    now: () => T0,
    trustedProxies: [],
    storeAdmin: () => true
  });
  return (field: string, values: Record<string, unknown>, apply: boolean) =>
    route({
      method: 'POST',
      path: '/substrate/v1/_system/backfill-field',
      headers: {},
      query: {},
      params: {},
      body: Buffer.from(
        JSON.stringify({
          namespace: 'app',
          type: 'TypeProposal',
          field,
          values,
          overwrite: true,
          apply
        })
      ),
      identity: { kid: 'root', capabilities: ['admin'], namespaces: ['*'] }
    } as unknown as SubstrateRequest);
}

describe('the store-admin backfill route', () => {
  it('writes only proposal fields boot replay never reads', () => {
    expect([...PROPOSAL_NOTE_FIELDS].filter((f) => !BENIGN_PROPOSAL_FIELDS.has(f))).toEqual([]);
  });

  it('cannot make an awaiting proposal live or forge its decision, even for admin everywhere', async () => {
    const { engine, app, reboot } = await boot();
    const row = await proposeType(engine);
    const backfill = storeAdminBackfill(engine, app);
    const before = await stored(app, 'TypeProposal', row.id);
    for (const [field, value] of [
      ['status', 'applied'],
      ['applied', true],
      ['decidedBy', 'forger']
    ] as const) {
      for (const apply of [false, true]) {
        const res = await backfill(field, { [String(row.id)]: value }, apply);
        expect({ field, apply, status: res.status }).toEqual({ field, apply, status: 403 });
      }
    }
    expect(await stored(app, 'TypeProposal', row.id)).toEqual(before);
    expect((await reboot()).schemaFor('app').types.Shipment).toBeUndefined();
  });

  it('cannot hand a proposal to another proposer, so its own approval stays refused', async () => {
    const { engine, app } = await boot();
    const row = await proposeType(engine, 'Shipment', EVERY);
    const backfill = storeAdminBackfill(engine, app);
    for (const apply of [false, true]) {
      const res = await backfill('proposedBy', { [String(row.id)]: 'someone-else' }, apply);
      expect({ apply, status: res.status }).toEqual({ apply, status: 403 });
    }
    expect((await stored(app, 'TypeProposal', row.id))?.proposedBy).toBe('all');
    const env = await decide(engine, 'approve', EVERY, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('self_approval');
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
  });

  it('cannot change the fields of an applied type', async () => {
    const { engine, app, reboot } = await boot();
    const backfill = storeAdminBackfill(engine, app);
    const before = await stored(app, 'TypeProposal', TASK);
    for (const apply of [false, true]) {
      const res = await backfill('fieldsJson', { [TASK]: JSON.stringify({ u: STRING }) }, apply);
      expect({ apply, status: res.status }).toEqual({ apply, status: 403 });
    }
    expect(await stored(app, 'TypeProposal', TASK)).toEqual(before);
    const restarted = await reboot();
    expect(fieldsOf(restarted, 'Task')?.t).toBeDefined();
    expect(fieldsOf(restarted, 'Task')?.u).toBeUndefined();
  });
});

describe('a gated namespace added at runtime', () => {
  it.each(KEYS)('%s cannot write its proposal records directly either', async (_n, who) => {
    const lab = new MemoryDataset({ namespace: 'lab' });
    const { engine } = await boot({ gatedNamespaces: ['*'] }, undefined, [lab]);
    // New namespaces are not themselves held for approval here, so this applies at once.
    const added = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        '_system_proposals/propose_namespace': {
          params: { ns: 'lab', proposedReason: 'r' },
          fields: { id: true, applied: true }
        }
      }
    });
    expect(added.errors).toBeUndefined();
    expect(engine.namespaceState('lab')).toBe('live');
    const proposed = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'lab/propose_type': {
          params: { typeName: 'Sample', fields: { t: STRING } },
          fields: { id: true, status: true }
        }
      }
    });
    expect(proposed.errors).toBeUndefined();
    const row = proposed.data?.['lab/propose_type'] as Row;
    expect(row.status).toBe('awaiting');
    const before = (await lab.read('TypeProposal', { limit: 100 })).rows.map((r) => ({ ...r }));

    const create = await engine.mutate({
      ctx: who,
      frame: {
        'lab/createTypeProposal': {
          params: {
            typeName: 'Smuggled',
            fieldsJson: JSON.stringify({ t: STRING }),
            proposedAt: T0,
            proposedReason: 'r',
            applied: true,
            supersededByCode: false,
            archived: false
          },
          fields: { id: true }
        }
      }
    });
    expect(create.errors?.[0]?.code).toBe('gated_direct_write');
    const update = await engine.mutate({
      ctx: who,
      frame: {
        'lab/updateTypeProposal': { params: { id: row.id, applied: true }, fields: { id: true } }
      }
    });
    expect(update.errors?.[0]?.code).toBe('gated_direct_write');
    expect((await lab.read('TypeProposal', { limit: 100 })).rows.map((r) => ({ ...r }))).toEqual(
      before
    );
    expect(engine.schemaFor('lab').types.Sample).toBeUndefined();
  });
});

/** Live rows naming the proposal record types themselves, with index options a replay would install. */
const RECORD_ROWS = [
  typeRow({ typeName: 'TypeProposal', indexesJson: JSON.stringify([{ fields: ['typeName'] }]) }),
  typeRow({
    typeName: 'FieldProposal',
    indexesJson: JSON.stringify([{ fields: ['fieldName'] }]),
    expectedSize: 'large'
  })
];

/**
 * Expects a direct create of each proposal record type refused by the gate. Each
 * carries `proposedBy`, so a create with the gates stripped would land.
 */
async function gatesStand(engine: Engine): Promise<void> {
  const create = await write(engine, ADMIN, 'createTypeProposal', {
    typeName: 'Smuggled',
    proposedBy: 'root',
    fieldsJson: JSON.stringify({ t: STRING }),
    proposedAt: T0,
    proposedReason: 'r',
    applied: true,
    supersededByCode: false,
    archived: false
  });
  expect(create.errors?.[0]?.code).toBe('gated_direct_write');
  const field = await write(engine, ADMIN, 'createFieldProposal', {
    targetType: 'Task',
    fieldName: 'smuggled',
    proposedBy: 'root',
    fieldSpecJson: JSON.stringify(STRING),
    proposedAt: T0,
    proposedReason: 'r',
    applied: true,
    supersededByCode: false,
    archived: false
  });
  expect(field.errors?.[0]?.code).toBe('gated_direct_write');
}

describe('a live row naming a proposal record type', () => {
  it('does not reinstall the record types at boot, so their gates stand', async () => {
    const lines: string[] = [];
    const { engine } = await boot({ ...GATED, log: (line) => lines.push(line) }, async (ds) => {
      await ds.write('TypeProposal', RECORD_ROWS);
    });
    await gatesStand(engine);
    expect(
      lines.filter((l) => l.includes('TypeProposal') || l.includes('FieldProposal'))
    ).toHaveLength(2);
  });

  it('does not reinstall them from a peer notification', async () => {
    const handlers = new Map<string, (payload: string) => void | Promise<void>>();
    const pubsub: PubSub = {
      listen: async (channel, handler) => {
        handlers.set(channel, handler);
      },
      notify: async () => {}
    };
    const { engine, app } = await boot({ ...GATED, pubsub });
    await app.write('TypeProposal', RECORD_ROWS);
    const deliver = handlers.get('_substrate_proposals_app');
    expect(deliver).toBeDefined();
    for (const row of RECORD_ROWS) await deliver?.(String(row.id));
    await gatesStand(engine);
  });

  it('cannot be given indexes by propose_index', async () => {
    const { engine, app } = await boot(GATED, async (ds) => {
      await ds.write('TypeProposal', [
        typeRow({ typeName: 'TypeProposal' }),
        typeRow({ typeName: 'FieldProposal' })
      ]);
    });
    const before = await ids(app, 'TypeProposal');
    const rows = await Promise.all(before.map(async (id) => stored(app, 'TypeProposal', id)));
    for (const type of ['TypeProposal', 'FieldProposal']) {
      const env = await engine.mutate({
        ctx: EVERY,
        frame: {
          '_system_proposals/propose_index': {
            params: {
              namespace: 'app',
              type,
              action: 'add',
              declaration: { fields: ['proposedBy'] },
              reason: 'test'
            },
            fields: { id: true }
          }
        }
      });
      expect(env.errors?.[0]?.code).toBe('index_on_code_defined_type');
    }
    expect(await Promise.all(before.map(async (id) => stored(app, 'TypeProposal', id)))).toEqual(
      rows
    );
    await gatesStand(engine);
  });
});

describe('replay applies only a row whose status is applied or none', () => {
  it('boot skips a row marked applied that is awaiting, rejected or withdrawn', async () => {
    const { engine } = await boot(GATED, async (ds) => {
      await ds.write('TypeProposal', [
        typeRow({ typeName: 'Waiting', status: 'awaiting' }),
        typeRow({ typeName: 'Rejected', status: 'rejected' }),
        typeRow({ typeName: 'Withdrawn', status: 'withdrawn' }),
        typeRow({ typeName: 'Legacy', status: undefined }),
        typeRow({ typeName: 'Approved' })
      ]);
      await ds.write('FieldProposal', [
        fieldRow({ fieldName: 'waiting', status: 'awaiting' }),
        fieldRow({ fieldName: 'rejected', status: 'rejected' }),
        fieldRow({ fieldName: 'withdrawn', status: 'withdrawn' }),
        fieldRow({ fieldName: 'legacy', status: undefined }),
        fieldRow({ fieldName: 'approved' })
      ]);
    });
    const types = engine.schemaFor('app').types;
    expect(types.Waiting).toBeUndefined();
    expect(types.Rejected).toBeUndefined();
    expect(types.Withdrawn).toBeUndefined();
    expect(types.Legacy).toBeDefined();
    expect(types.Approved).toBeDefined();
    const fields = fieldsOf(engine, 'Task') ?? {};
    expect(Object.keys(fields).filter((f) => f !== 't')).toEqual(
      expect.arrayContaining(['legacy', 'approved'])
    );
    expect(fields.waiting).toBeUndefined();
    expect(fields.rejected).toBeUndefined();
    expect(fields.withdrawn).toBeUndefined();
  });

  it('a peer notification applies only such a row', async () => {
    const handlers = new Map<string, (payload: string) => void | Promise<void>>();
    const pubsub: PubSub = {
      listen: async (channel, handler) => {
        handlers.set(channel, handler);
      },
      notify: async () => {}
    };
    const { engine, app } = await boot({ ...GATED, pubsub });
    const late = typeRow({ typeName: 'Late', status: 'rejected' });
    const legacy = typeRow({ typeName: 'LateLegacy', status: undefined });
    const field = fieldRow({ fieldName: 'late', status: 'awaiting' });
    await app.write('TypeProposal', [late, legacy]);
    await app.write('FieldProposal', [field]);
    const deliver = handlers.get('_substrate_proposals_app');
    expect(deliver).toBeDefined();
    for (const row of [late, legacy, field]) await deliver?.(String(row.id));
    expect(engine.schemaFor('app').types.Late).toBeUndefined();
    expect(engine.schemaFor('app').types.LateLegacy).toBeDefined();
    expect(fieldsOf(engine, 'Task')?.late).toBeUndefined();
  });

  it('boot installs a namespace only from such a row', async () => {
    const row = (ns: string, status?: string) => ({
      id: randomUUID(),
      ns,
      proposedBy: 'root',
      proposedAt: T0,
      proposedReason: 'seed',
      applied: true,
      appliedAt: T0,
      supersededByCode: false,
      archived: false,
      ...(status === undefined ? {} : { status })
    });
    const { engine } = await boot(
      GATED,
      async (_app, control) => {
        await control.write('NamespaceProposal', [row('lab', 'rejected'), row('kept')]);
      },
      [new MemoryDataset({ namespace: 'lab' }), new MemoryDataset({ namespace: 'kept' })]
    );
    expect(engine.namespaceState('lab')).toBe('absent');
    expect(engine.namespaceState('kept')).toBe('live');
  });
});

const POSTGRES_URL = process.env.POSTGRES_URL;
const PG_NS = 'kgatebypass';

describe.skipIf(!POSTGRES_URL)('direct writes in a gated namespace (pg)', () => {
  let sql: Sql;
  let engine: Engine;
  let ds: Dataset;

  beforeAll(async () => {
    sql = postgres(POSTGRES_URL as string, { onnotice: () => {}, max: 10 });
    await deleteNamespaces(sql, PG_NS);
    const edges = new PgEdgesStore({ sql });
    const datasets = new MemoryDatasetRegistry();
    for (const ns of [PG_NS, CONTROL_NAMESPACE]) {
      datasets.set(ns, new PgDataset({ namespace: ns, sql, edgesStore: edges }));
    }
    ds = datasets.get(PG_NS) as Dataset;
    const datasetFor = (ns: string): Dataset | undefined => datasets.get(ns);
    const plugin = createProposalsPlugin({
      ownedNamespaces: [PG_NS],
      gatedNamespaces: [PG_NS],
      pubsub: createNoopPubSub(),
      datasetFor
    });
    const loaded = await loadPlugins({ plugins: [plugin], datasetFor, edges });
    engine = new Engine({ namespaces: loaded.namespaces, datasets, edges });
    await loaded.runOnStart(engine);
  }, 60_000);

  afterAll(async () => {
    await storageSettled();
    await deleteNamespaces(sql, PG_NS);
    await sql.end({ timeout: 5 });
  });

  function mutate(who: Ctx, key: string, frame: unknown): Promise<PackEnvelope> {
    return engine.mutate({
      ctx: who,
      frame: { [`${PG_NS}/${key}`]: frame } as Record<string, never>
    });
  }

  /** A fresh awaiting TypeProposal row's id. */
  async function awaiting(): Promise<string> {
    const typeName = `T${randomUUID().slice(0, 8)}`;
    const env = await mutate(PROPOSER, 'propose_type', {
      params: { typeName, fields: { t: STRING } },
      fields: { id: true, status: true }
    });
    expect(env.errors).toBeUndefined();
    return (env.data[`${PG_NS}/propose_type`] as { id: string }).id;
  }

  const read = async (id: string) =>
    (await ds.read('TypeProposal', { id, includeDeleted: false })).rows[0];
  const arrayOf = (ids: string[], params: Record<string, unknown>) =>
    ids.map((id) => ({ params: { id, ...params }, fields: { id: true } }));

  it('refuses an attack on an awaiting row, single or in an array, and leaves it unchanged', async () => {
    const [a, b] = [await awaiting(), await awaiting()];
    const single = await mutate(ADMIN, 'updateTypeProposal', {
      params: { id: a, applied: true },
      fields: { id: true }
    });
    expect(single.errors?.[0]?.code).toBe('gated_direct_write');
    // The archive the admin may make, beside an attack: the whole array rolls back.
    const mixed = await mutate(ADMIN, 'updateTypeProposal', [
      ...arrayOf([a], { archived: true }),
      ...arrayOf([b], { applied: true })
    ]);
    expect(mixed.errors?.[0]?.code).toBe('gated_direct_write');
    for (const id of [a, b]) {
      expect(await read(id)).toMatchObject({ status: 'awaiting', applied: false, archived: false });
    }
  });

  it('queues two admin archives of the same awaiting rows in either order, and both complete', async () => {
    const failures: string[] = [];
    for (let i = 0; i < 10; i++) {
      const ids = [await awaiting(), await awaiting()];
      const results = await Promise.all([
        mutate(ADMIN, 'updateTypeProposal', arrayOf(ids, { archived: true })),
        mutate(ADMIN, 'updateTypeProposal', arrayOf([...ids].reverse(), { archived: true }))
      ]);
      for (const e of results.flatMap((env) => env.errors ?? [])) {
        failures.push(`${i}: ${e.code} ${e.message}`);
      }
      for (const id of ids) expect((await read(id))?.archived).toBe(true);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
