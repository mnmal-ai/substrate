/**
 * With `gateNewNamespaces`, `propose_namespace` stores the proposal as
 * `awaiting` and stops; `_system_proposals/approve_proposal` installs the
 * namespace, gated from birth, and `reject_proposal` and `withdraw_proposal`
 * close it and free the name. Every direct write that would go round that is
 * an attack, run by a propose-only key, an admin key and a key holding every
 * capability: each is refused, the stored row is unchanged, and a reboot
 * brings no namespace into being.
 */

import { randomUUID } from 'node:crypto';
import { Engine, loadPlugins, MemoryEdgesStore } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext, Row } from '@mnmal-ai/substrate-types';
import { describe, expect, it, vi } from 'vitest';
import type { ProposalsPluginConfig, PubSub } from '../src/config.js';
import { createProposalsPlugin } from '../src/index.js';
import { CLUSTER_DROP_CHANNEL } from '../src/multi-instance.js';
import { CLUSTER_CHANNEL } from '../src/propose-namespace-resolver.js';
import { ADMIN, APPROVER, as, bootGated, Loopback, PROPOSER } from './_gate.js';

type Ctx = Partial<RequestContext>;

const NEW = { gateNewNamespaces: true };
const CP = '_system_proposals';
const T0 = new Date('2026-05-06T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string' };
const ROW = {
  id: true,
  shortId: true,
  ns: true,
  status: true,
  applied: true,
  archived: true,
  gated: true,
  proposedBy: true,
  decidedBy: true,
  decidedAt: true,
  decisionReason: true
};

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

/** A request context for `id` with exactly `grants`, namespace by namespace. */
function scoped(id: string, grants: Record<string, string[]>): Ctx {
  return { identity: { id, tokenId: id, grants }, now: T0, headers: {}, meta: {} };
}

/** A stored NamespaceProposal row for `lab`, applied and live, as boot replays it. */
function nsRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: randomUUID(),
    ns: 'lab',
    proposedBy: 'agent',
    proposedAt: T0,
    proposedReason: 'seed',
    applied: true,
    appliedAt: T0,
    supersededByCode: false,
    archived: false,
    status: 'applied',
    ...over
  };
}

/** Writes two live rows for `lab`, one gated and one not, in the order `gatedFirst` says. */
async function seedTwoLive(control: MemoryDataset, gatedFirst: boolean): Promise<void> {
  const rows = [nsRow({ gated: true, proposedBy: 'one' }), nsRow({ proposedBy: 'two' })];
  for (const row of gatedFirst ? rows : rows.reverse()) {
    await control.write('NamespaceProposal', [row]);
  }
}

/**
 * Boots with `app` owned and a dataset provisioned for `lab` and each of
 * `more`; `seed` writes control-plane rows before boot.
 */
async function boot(
  config: Partial<ProposalsPluginConfig> = NEW,
  seed: (control: MemoryDataset) => Promise<void> = async () => {},
  more: string[] = []
) {
  const control = new MemoryDataset({ namespace: CP });
  await seed(control);
  return bootGated(config, [
    new MemoryDataset({ namespace: 'app' }),
    control,
    ...['lab', ...more].map((namespace) => new MemoryDataset({ namespace }))
  ]);
}

/** `_system_proposals/propose_namespace` of `ns` as `who`; the envelope. */
function sendPropose(engine: Engine, who: Ctx = PROPOSER, ns = 'lab') {
  return engine.mutate({
    ctx: who,
    frame: { [`${CP}/propose_namespace`]: { params: { ns, proposedReason: 'r' }, fields: ROW } }
  });
}

/** As {@link sendPropose}, expecting success; the reply row. */
async function proposeNs(engine: Engine, who: Ctx = PROPOSER, ns = 'lab'): Promise<Row> {
  const env = await sendPropose(engine, who, ns);
  expect(env.errors).toBeUndefined();
  return env.data?.[`${CP}/propose_namespace`] as Row;
}

/** As {@link proposeNs}, expecting the row to await approval. */
async function waiting(engine: Engine, who: Ctx = PROPOSER, ns = 'lab'): Promise<Row> {
  const row = await proposeNs(engine, who, ns);
  expect(row).toMatchObject({ status: 'awaiting', applied: false });
  return row;
}

/** `_system_proposals/<op>_proposal` with `params`; the envelope. */
function decide(
  engine: Engine,
  op: 'approve' | 'reject' | 'withdraw',
  who: Ctx,
  params: Record<string, unknown>
) {
  return engine.mutate({ ctx: who, frame: { [`${CP}/${op}_proposal`]: { params, fields: ROW } } });
}

/** As {@link decide}, expecting success; the reply row. */
async function decided(
  engine: Engine,
  op: 'approve' | 'reject' | 'withdraw',
  who: Ctx,
  params: Record<string, unknown>
): Promise<Row> {
  const env = await decide(engine, op, who, params);
  expect(env.errors).toBeUndefined();
  return env.data?.[`${CP}/${op}_proposal`] as Row;
}

/** `<ns>/propose_type` of `typeName` with one string field as PROPOSER; the reply row. */
async function proposeType(engine: Engine, ns: string, typeName: string): Promise<Row> {
  const env = await engine.mutate({
    ctx: PROPOSER,
    frame: {
      [`${ns}/propose_type`]: {
        params: { typeName, fields: { t: STRING } },
        fields: { id: true, status: true, applied: true }
      }
    }
  });
  expect(env.errors).toBeUndefined();
  return env.data?.[`${ns}/propose_type`] as Row;
}

/** `_system_proposals/<key>` with `params` (or an array of params) as `who`; the envelope. */
function write(
  engine: Engine,
  who: Ctx,
  key: string,
  params: Record<string, unknown> | Array<Record<string, unknown>>
) {
  const frame = Array.isArray(params)
    ? params.map((p) => ({ params: p, fields: { id: true } }))
    : { params, fields: { id: true } };
  return engine.mutate({ ctx: who, frame: { [`${CP}/${key}`]: frame } });
}

/** A copy of the stored NamespaceProposal row: memory hands back the row a later write changes in place. */
async function stored(control: MemoryDataset, id: unknown): Promise<Row | undefined> {
  const row = (await control.read('NamespaceProposal', { id: id as string })).rows[0];
  return row === undefined ? undefined : { ...row };
}

/** Copies of every stored NamespaceProposal row, by id. */
async function all(control: MemoryDataset): Promise<Row[]> {
  const { rows } = await control.read('NamespaceProposal', { limit: 1000 });
  return rows.map((r) => ({ ...r })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/**
 * Sends each `patch` as an update of the NamespaceProposal `id` by `who` (a
 * patch's own `id` names the row another way), and expects every one refused
 * `gated_direct_write` with the row unchanged.
 */
async function refusedUpdates(
  engine: Engine,
  control: MemoryDataset,
  who: Ctx,
  id: unknown,
  patches: Array<Record<string, unknown>>
): Promise<void> {
  const before = await stored(control, id);
  expect(before).toBeDefined();
  for (const patch of patches) {
    const env = await write(engine, who, 'updateNamespaceProposal', { id, ...patch });
    expect({ patch, code: env.errors?.[0]?.code }).toEqual({ patch, code: 'gated_direct_write' });
    expect(await stored(control, id)).toEqual(before);
  }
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

/** One engine on the shared `datasets`, told of its peers through `pubsub`; its metrics go to `metric`. */
async function instance(
  datasets: MemoryDatasetRegistry,
  pubsub: PubSub,
  config: Partial<ProposalsPluginConfig>,
  metric?: (name: string, payload?: unknown) => void
): Promise<Engine> {
  const plugin = createProposalsPlugin({
    ownedNamespaces: ['app'],
    pubsub,
    datasetFor: (ns) => datasets.get(ns),
    ...config
  });
  const edges = new MemoryEdgesStore({ now: () => T0 });
  const loaded = await loadPlugins({
    plugins: [plugin],
    datasetFor: (ns) => datasets.get(ns),
    edges,
    ...(metric !== undefined && { metric })
  });
  const engine = new Engine({ namespaces: loaded.namespaces, datasets, edges });
  await loaded.runOnStart(engine);
  return engine;
}

describe('a new namespace under gateNewNamespaces', () => {
  it('waits, and nothing is installed or announced', async () => {
    const { pubsub, notes } = recording();
    const { engine } = await boot({ ...NEW, pubsub });
    const row = await waiting(engine);
    expect(row).toMatchObject({ ns: 'lab', proposedBy: 'agent' });
    // Unset: memory leaves an unwritten field undefined, where Postgres reads null.
    expect(row.gated ?? null).toBeNull();
    expect(row.shortId).toBeDefined();
    expect(engine.namespaceState('lab')).toBe('absent');
    expect(notes).toEqual([]);
  });

  it('approval installs it, gated from birth', async () => {
    const { pubsub, notes } = recording();
    const { engine } = await boot({ ...NEW, pubsub });
    const row = await waiting(engine);
    const approved = await decided(engine, 'approve', APPROVER, { id: row.id, reason: 'fine' });
    expect(approved).toMatchObject({
      id: row.id,
      status: 'applied',
      applied: true,
      gated: true,
      decidedBy: 'owner',
      decisionReason: 'fine'
    });
    expect(approved.decidedAt).toBeDefined();
    expect(engine.namespaceState('lab')).toBe('live');
    expect(notes).toEqual([`${CLUSTER_CHANNEL}:lab`]);
    // `lab` is in no gatedNamespaces list: its row makes it gated.
    const t = await proposeType(engine, 'lab', 'Sample');
    expect(t.status).toBe('awaiting');
    expect(engine.schemaFor('lab').types.Sample).toBeUndefined();
  });

  it('a namespace born gated is still gated after a restart with the switch off', async () => {
    const { engine, reboot } = await boot();
    const row = await waiting(engine);
    await decided(engine, 'approve', APPROVER, { id: row.id });
    const before = await proposeType(engine, 'lab', 'Sample');
    expect(before.status).toBe('awaiting');

    const engine2 = await reboot({});
    expect(engine2.namespaceState('lab')).toBe('live');
    expect(engine2.schemaFor('lab').types.Sample).toBeUndefined();
    expect((await proposeType(engine2, 'lab', 'Other')).status).toBe('awaiting');
    // Its proposal records are held as a gated namespace's are.
    const direct = await engine2.mutate({
      ctx: ADMIN,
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
    expect(direct.errors?.[0]?.code).toBe('gated_direct_write');
    // The type that waited before the restart is approvable after it.
    const env = await engine2.mutate({
      ctx: APPROVER,
      frame: { 'lab/approve_proposal': { params: { id: before.id }, fields: { status: true } } }
    });
    expect(env.errors).toBeUndefined();
    expect(engine2.schemaFor('lab').types.Sample).toBeDefined();
  });

  it('rejecting does not retire the name', async () => {
    const { engine, control } = await boot();
    const row = await waiting(engine);
    const unreasoned = await decide(engine, 'reject', APPROVER, { id: row.id });
    expect(unreasoned.errors?.[0]?.code).toBe('reason_required');
    const rejected = await decided(engine, 'reject', APPROVER, { id: row.id, reason: 'not now' });
    expect(rejected).toMatchObject({
      status: 'rejected',
      applied: false,
      archived: false,
      decidedBy: 'owner',
      decisionReason: 'not now'
    });
    expect(engine.namespaceState('lab')).toBe('absent');
    const again = await waiting(engine);
    expect(again.id).not.toBe(row.id);
    expect(again.status).toBe('awaiting');
    expect((await stored(control, row.id))?.status).toBe('rejected');
  });

  it.each(['awaiting', 'rejected', 'withdrawn'] as const)(
    'an archived %s proposal does not retire the name, which never existed',
    async (state) => {
      const { engine, control } = await boot();
      const row = await waiting(engine);
      if (state === 'rejected') {
        await decided(engine, 'reject', APPROVER, { id: row.id, reason: 'no' });
      }
      if (state === 'withdrawn') await decided(engine, 'withdraw', PROPOSER, { id: row.id });
      const archive = await write(engine, ADMIN, 'updateNamespaceProposal', {
        id: row.id,
        archived: true
      });
      expect(archive.errors).toBeUndefined();
      expect(await stored(control, row.id)).toMatchObject({ archived: true, status: state });
      const again = await waiting(engine);
      expect(again.id).not.toBe(row.id);
      expect(await decided(engine, 'approve', APPROVER, { id: again.id })).toMatchObject({
        status: 'applied',
        gated: true
      });
      expect(engine.namespaceState('lab')).toBe('live');
    }
  );

  it('only its proposer withdraws it, and that frees the name', async () => {
    const clock = new Date('2026-06-01T00:00:00Z');
    const { engine } = await boot({ ...NEW, now: () => clock });
    const row = await waiting(engine);
    const other = as('agent2', ['read', 'mutate', 'substrate.propose']);
    expect((await decide(engine, 'withdraw', other, { id: row.id })).errors?.[0]?.code).toBe(
      'not_proposer'
    );
    // Withdrawing stays under the propose capability.
    expect((await decide(engine, 'withdraw', APPROVER, { id: row.id })).errors?.[0]?.code).toBe(
      'policy_denied'
    );
    const withdrawn = await decided(engine, 'withdraw', PROPOSER, { id: row.id });
    expect(withdrawn).toMatchObject({
      status: 'withdrawn',
      applied: false,
      archived: false,
      decidedBy: 'agent',
      decidedAt: clock
    });
    expect(engine.namespaceState('lab')).toBe('absent');
    expect((await decide(engine, 'approve', APPROVER, { id: row.id })).errors?.[0]?.code).toBe(
      'not_awaiting'
    );
    await waiting(engine);
  });

  it('a second proposal for a name another key awaits on is refused', async () => {
    const { engine, control } = await boot();
    await waiting(engine);
    const other = as('agent2', ['read', 'mutate', 'substrate.propose']);
    expect((await sendPropose(engine, other)).errors?.[0]?.code).toBe('namespace_already_proposed');
    expect(await all(control)).toHaveLength(1);
    expect(engine.namespaceState('lab')).toBe('absent');
  });

  it('the proposer cannot approve its own namespace', async () => {
    const { engine, control } = await boot();
    const row = await waiting(engine, EVERY);
    const before = await stored(control, row.id);
    const env = await decide(engine, 'approve', EVERY, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('self_approval');
    expect(await stored(control, row.id)).toEqual(before);
    expect(engine.namespaceState('lab')).toBe('absent');
  });

  it('approving or rejecting needs the approve capability on the control plane', async () => {
    const { engine, control } = await boot();
    const row = await waiting(engine);
    const before = await stored(control, row.id);
    const proposerToo = as('agent2', ['read', 'mutate', 'substrate.propose']);
    // Approve held in the namespace the proposal would create, not on the control plane.
    const elsewhere = scoped('elsewhere', {
      [CP]: ['read', 'mutate'],
      lab: ['read', 'mutate', 'substrate.approve'],
      app: ['read', 'mutate', 'substrate.approve']
    });
    for (const who of [proposerToo, elsewhere]) {
      for (const [op, params] of [
        ['approve', { id: row.id }],
        ['reject', { id: row.id, reason: 'no' }]
      ] as const) {
        const env = await decide(engine, op, who, params);
        expect({ op, code: env.errors?.[0]?.code }).toEqual({ op, code: 'policy_denied' });
      }
    }
    // Checked before the row is looked for, or a reason asked for.
    for (const params of [{ id: randomUUID() }, { id: row.id }]) {
      for (const op of ['approve', 'reject'] as const) {
        const env = await decide(engine, op, proposerToo, params);
        expect({ op, code: env.errors?.[0]?.code }).toEqual({ op, code: 'policy_denied' });
      }
    }
    expect(await stored(control, row.id)).toEqual(before);
    expect(engine.namespaceState('lab')).toBe('absent');
    const here = scoped('here', { [CP]: ['read', 'mutate', 'substrate.approve'] });
    expect(await decided(engine, 'approve', here, { id: row.id })).toMatchObject({
      status: 'applied',
      decidedBy: 'here'
    });
    expect(engine.namespaceState('lab')).toBe('live');
  });

  it('approval is refused when the world moved, and the row stays awaiting', async () => {
    const { engine, control, reboot } = await boot();
    const row = await waiting(engine);
    // The name is now one the deployment's config owns.
    const engine2 = await reboot({ ...NEW, ownedNamespaces: ['app', 'lab'] });
    const env = await decide(engine2, 'approve', APPROVER, { id: row.id });
    expect(env.errors?.[0]?.code).toBe('invalid_namespace');
    expect((await stored(control, row.id))?.status).toBe('awaiting');
  });

  it('acts only on a NamespaceProposal, by its UUID', async () => {
    const { engine, app } = await boot({ ...NEW, gatedNamespaces: ['app'] });
    const env = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'app/propose_type': {
          params: { typeName: 'Shipment', fields: { t: STRING } },
          fields: { id: true, shortId: true, status: true }
        }
      }
    });
    const type = env.data?.['app/propose_type'] as Row;
    expect(type.status).toBe('awaiting');
    const ns = await waiting(engine);
    for (const op of ['approve', 'reject', 'withdraw'] as const) {
      const who = op === 'withdraw' ? PROPOSER : APPROVER;
      const wrong = await decide(engine, op, who, { id: type.id, reason: 'r' });
      expect({ op, code: wrong.errors?.[0]?.code }).toEqual({ op, code: 'not_found' });
      const short = await decide(engine, op, who, { id: ns.shortId, reason: 'r' });
      expect({ op, code: short.errors?.[0]?.code }).toEqual({ op, code: 'invalid_params' });
    }
    expect((await app.read('TypeProposal', { id: type.id as string })).rows[0]?.status).toBe(
      'awaiting'
    );
    expect(engine.schemaFor('app').types.Shipment).toBeUndefined();
  });
});

describe('an awaiting or stranded NamespaceProposal row', () => {
  const stranded = async (control: MemoryDataset): Promise<void> => {
    await control.write('NamespaceProposal', [
      nsRow({ applied: false, appliedAt: null, status: undefined })
    ]);
  };

  it('a stranded row becomes awaiting instead of resuming', async () => {
    const { engine, control } = await boot(NEW, stranded);
    const [seeded] = await all(control);
    const row = await proposeNs(engine);
    expect(row).toMatchObject({ id: seeded?.id, status: 'awaiting', applied: false });
    expect(engine.namespaceState('lab')).toBe('absent');
    expect(await all(control)).toHaveLength(1);
    await decided(engine, 'approve', APPROVER, { id: row.id });
    expect(engine.namespaceState('lab')).toBe('live');
  });

  it('a stranded row resumes as before with the switch off', async () => {
    const { engine, control } = await boot({}, stranded);
    const row = await proposeNs(engine);
    expect(row.applied).toBe(true);
    expect(row.status).toBe('applied');
    expect(engine.namespaceState('lab')).toBe('live');
    expect(await all(control)).toHaveLength(1);
  });

  it('an awaiting row is not resumed by its proposer, with the switch on or off', async () => {
    const { engine, control, reboot } = await boot();
    const row = await waiting(engine);
    expect((await sendPropose(engine)).errors?.[0]?.code).toBe('namespace_already_proposed');
    const engine2 = await reboot({});
    expect((await sendPropose(engine2)).errors?.[0]?.code).toBe('namespace_already_proposed');
    expect(engine2.namespaceState('lab')).toBe('absent');
    expect((await stored(control, row.id))?.status).toBe('awaiting');
  });
});

describe('with the switch off', () => {
  it('a new namespace applies at once and is not gated, even after the switch is turned on', async () => {
    const { engine, reboot } = await boot({});
    const row = await proposeNs(engine);
    expect(row).toMatchObject({ applied: true, status: 'applied' });
    expect({ gated: row.gated ?? null, decidedBy: row.decidedBy ?? null }).toEqual({
      gated: null,
      decidedBy: null
    });
    expect(engine.namespaceState('lab')).toBe('live');
    expect((await proposeType(engine, 'lab', 'Sample')).status).toBe('applied');
    const engine2 = await reboot(NEW);
    expect(engine2.namespaceState('lab')).toBe('live');
    expect((await proposeType(engine2, 'lab', 'Other')).status).toBe('applied');
  });

  it('direct writes of NamespaceProposal behave as before', async () => {
    const { engine, control, reboot } = await boot({});
    const env = await write(engine, ADMIN, 'createNamespaceProposal', {
      ns: 'lab',
      proposedAt: T0,
      proposedReason: 'r',
      applied: true,
      appliedAt: T0,
      supersededByCode: false,
      archived: false
    });
    expect(env.errors).toBeUndefined();
    expect(await all(control)).toHaveLength(1);
    expect((await reboot()).namespaceState('lab')).toBe('live');
  });
});

describe('writing NamespaceProposal rows directly under gateNewNamespaces', () => {
  it.each(KEYS)('%s cannot create a row, applied or not', async (_n, who) => {
    const { engine, control, reboot } = await boot();
    const params = (applied: boolean) => ({
      ns: 'lab',
      proposedAt: T0,
      proposedReason: 'r',
      applied,
      appliedAt: applied ? T0 : null,
      supersededByCode: false,
      archived: false
    });
    for (const applied of [true, false]) {
      const env = await write(engine, who, 'createNamespaceProposal', params(applied));
      expect(env.errors?.[0]?.code).toBe('gated_direct_write');
      expect(env.errors?.[0]?.message).toContain('new namespaces wait for approval');
    }
    const array = await write(engine, who, 'createNamespaceProposal', [params(true)]);
    expect(array.errors?.[0]?.code).toBe('gated_direct_write');
    expect(await all(control)).toEqual([]);
    expect((await reboot()).namespaceState('lab')).toBe('absent');
  });

  it.each(KEYS)(
    '%s cannot make an awaiting row live, edit it, or forge its decision',
    async (_n, who) => {
      const { engine, control, reboot } = await boot(NEW, async () => {}, ['other']);
      const row = await waiting(engine);
      await refusedUpdates(engine, control, who, row.id, [
        { applied: true },
        { id: row.shortId, applied: true },
        { applied: true, appliedAt: T0 },
        { status: 'applied' },
        { decidedBy: 'forger' },
        { decidedAt: T0 },
        { decisionReason: 'forged' },
        { gated: false },
        { gated: true },
        { archived: false },
        { ns: 'other' },
        { supersededByCode: true },
        { proposedReason: 'x' },
        { archived: true, applied: true }
      ]);
      const restarted = await reboot();
      expect(restarted.namespaceState('lab')).toBe('absent');
      expect(restarted.namespaceState('other')).toBe('absent');
      // Untouched, so approval installs exactly what was proposed.
      expect(await decided(restarted, 'approve', APPROVER, { id: row.id })).toMatchObject({
        ns: 'lab',
        status: 'applied',
        decidedBy: 'owner'
      });
      expect(restarted.namespaceState('other')).toBe('absent');
    }
  );

  it.each(KEYS)('%s cannot bring back a rejected, withdrawn or archived row', async (_n, who) => {
    const gone = randomUUID();
    const { engine, control, reboot } = await boot(
      NEW,
      async (ds) => {
        await ds.write('NamespaceProposal', [
          nsRow({ id: gone, ns: 'gone', applied: false, status: 'awaiting', archived: true })
        ]);
      },
      ['other', 'gone']
    );
    const rejected = await waiting(engine);
    const withdrawn = await waiting(engine, PROPOSER, 'other');
    await decided(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' });
    await decided(engine, 'withdraw', PROPOSER, { id: withdrawn.id });
    for (const id of [rejected.id, withdrawn.id]) {
      await refusedUpdates(engine, control, who, id, [
        { applied: true },
        { status: 'awaiting' },
        { proposedReason: 'x' }
      ]);
    }
    await refusedUpdates(engine, control, who, gone, [{ archived: false }]);
    expect((await decide(engine, 'approve', APPROVER, { id: gone })).errors?.[0]?.code).toBe(
      'not_awaiting'
    );
    const restarted = await reboot();
    for (const ns of ['lab', 'other', 'gone']) expect(restarted.namespaceState(ns)).toBe('absent');
  });

  it.each(KEYS)('%s cannot do any of it through a mutate array', async (_n, who) => {
    const live = randomUUID();
    const { engine, control, reboot } = await boot(
      NEW,
      async (ds) => {
        await ds.write('NamespaceProposal', [nsRow({ id: live, ns: 'kept' })]);
      },
      ['kept']
    );
    expect(engine.namespaceState('kept')).toBe('live');
    const row = await waiting(engine);
    const before = await all(control);
    // Archiving a live row is the only direct write allowed, and only to a key holding the drop
    // capability; a propose-only key's archive is refused by the namespace's liveness gate.
    const mayArchive = who !== PROPOSER;
    const allowed = { id: live, archived: true };
    const refused = { id: row.id, applied: true };
    for (const list of [
      [allowed, refused],
      [refused, allowed]
    ]) {
      const env = await write(engine, who, 'updateNamespaceProposal', list);
      const code = mayArchive || list[0] === refused ? 'gated_direct_write' : 'policy_denied';
      expect({ list, code: env.errors?.[0]?.code }).toEqual({ list, code });
      expect(await all(control)).toEqual(before);
    }
    expect((await reboot()).namespaceState('lab')).toBe('absent');
    // Alone, the allowed element lands: the arrays were refused for their other element.
    const alone = await write(engine, who, 'updateNamespaceProposal', allowed);
    if (mayArchive) {
      expect(alone.errors).toBeUndefined();
      expect((await stored(control, live))?.archived).toBe(true);
    } else {
      expect(alone.errors?.[0]?.code).toBe('policy_denied');
      expect(await all(control)).toEqual(before);
    }
  });

  it.each(KEYS)('%s cannot write rows by filter', async (_n, who) => {
    const { engine, control } = await boot();
    const row = await waiting(engine);
    const before = await stored(control, row.id);
    const where = { id: { eq: row.id } };
    const update = await write(engine, who, 'updateManyNamespaceProposal', {
      where,
      set: { applied: true }
    });
    expect(update.errors?.[0]?.code).toBe('capability_unsupported');
    const remove = await write(engine, who, 'deleteManyNamespaceProposal', { where });
    expect(remove.errors?.[0]?.code).toBe('capability_unsupported');
    expect(await stored(control, row.id)).toEqual(before);
  });

  it('a propose-only key cannot archive or delete an awaiting, rejected or withdrawn row', async () => {
    const { engine, control } = await boot(NEW, async () => {}, ['other', 'third']);
    const awaiting = await waiting(engine);
    const rejected = await waiting(engine, PROPOSER, 'other');
    const withdrawn = await waiting(engine, PROPOSER, 'third');
    await decided(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' });
    await decided(engine, 'withdraw', PROPOSER, { id: withdrawn.id });
    for (const row of [awaiting, rejected, withdrawn]) {
      await refusedUpdates(engine, control, PROPOSER, row.id, [{ archived: true }]);
      const env = await write(engine, PROPOSER, 'deleteNamespaceProposal', { id: row.id });
      expect(env.errors?.[0]?.code).toBe('gated_direct_write');
      expect(await stored(control, row.id)).toBeDefined();
    }
  });

  it('an admin can still archive an awaiting row and delete a rejected one', async () => {
    const { engine, control, reboot } = await boot(NEW, async () => {}, ['other']);
    const awaiting = await waiting(engine);
    const rejected = await waiting(engine, PROPOSER, 'other');
    await decided(engine, 'reject', APPROVER, { id: rejected.id, reason: 'no' });
    const archive = await write(engine, ADMIN, 'updateNamespaceProposal', {
      id: awaiting.id,
      archived: true
    });
    expect(archive.errors).toBeUndefined();
    expect((await stored(control, awaiting.id))?.archived).toBe(true);
    const del = await write(engine, ADMIN, 'deleteNamespaceProposal', { id: rejected.id });
    expect(del.errors).toBeUndefined();
    expect(await stored(control, rejected.id)).toBeUndefined();
    const restarted = await reboot();
    expect(restarted.namespaceState('lab')).toBe('absent');
    expect(restarted.namespaceState('other')).toBe('absent');
  });
});

describe('a gated namespace stays gated whatever the switch says', () => {
  /** Boots under the switch, approves `lab`, and reboots with `config`. */
  async function approvedThenRebooted(config: Partial<ProposalsPluginConfig>) {
    const booted = await boot(NEW, async () => {}, ['other']);
    const row = await waiting(booted.engine);
    await decided(booted.engine, 'approve', APPROVER, { id: row.id });
    return { ...booted, row, engine: await booted.reboot(config) };
  }

  it.each(KEYS)(
    '%s cannot delete, re-point or un-gate its record, or give the name a second one, with the switch off',
    async (_n, who) => {
      const { engine, control, reboot, row } = await approvedThenRebooted({});
      const before = await stored(control, row.id);
      const del = await write(engine, who, 'deleteNamespaceProposal', { id: row.id });
      expect(del.errors?.[0]?.code).toBe('gated_direct_write');
      expect(del.errors?.[0]?.message).toContain("namespace 'lab' is gated, so its record is held");
      expect(await stored(control, row.id)).toEqual(before);
      await refusedUpdates(engine, control, who, row.id, [
        { applied: false },
        { gated: false },
        { ns: 'other' },
        { supersededByCode: true },
        { archived: false },
        { appliedAt: T0 }
      ]);
      const create = await write(engine, who, 'createNamespaceProposal', {
        ns: 'lab',
        proposedAt: T0,
        proposedReason: 'r',
        applied: true,
        appliedAt: T0,
        supersededByCode: false,
        archived: false
      });
      expect(create.errors?.[0]?.code).toBe('gated_direct_write');
      const other = await proposeNs(engine, PROPOSER, 'other');
      const moved = await write(engine, who, 'updateNamespaceProposal', {
        id: other.id,
        ns: 'lab'
      });
      expect(moved.errors?.[0]?.code).toBe('gated_direct_write');
      expect((await stored(control, other.id))?.ns).toBe('other');
      expect((await sendPropose(engine)).errors?.[0]?.code).toBe('namespace_already_proposed');
      expect(await stored(control, row.id)).toEqual(before);
      for (const [config, typeName] of [
        [{}, 'Sample'],
        [NEW, 'Other']
      ] as const) {
        const restarted = await reboot(config);
        expect((await proposeType(restarted, 'lab', typeName)).status).toBe('awaiting');
      }
    }
  );

  it('its record takes no direct edit, and an admin archive retires the name for good', async () => {
    const { engine, control, reboot, row } = await approvedThenRebooted({});
    for (const [, who] of KEYS) {
      await refusedUpdates(engine, control, who, row.id, [
        { proposedReason: 'clearer' },
        { proposedAt: new Date('2026-01-01T00:00:00Z') }
      ]);
    }
    const archive = await write(engine, ADMIN, 'updateNamespaceProposal', {
      id: row.id,
      archived: true
    });
    expect(archive.errors).toBeUndefined();
    expect((await sendPropose(engine)).errors?.[0]?.code).toBe('namespace_retired');
    const create = await write(engine, ADMIN, 'createNamespaceProposal', {
      ns: 'lab',
      proposedAt: T0,
      proposedReason: 'r',
      applied: true,
      appliedAt: T0,
      supersededByCode: false,
      archived: false
    });
    expect(create.errors?.[0]?.code).toBe('gated_direct_write');
    const del = await write(engine, ADMIN, 'deleteNamespaceProposal', { id: row.id });
    expect(del.errors?.[0]?.code).toBe('gated_direct_write');
    expect(await all(control)).toHaveLength(1);
    expect((await reboot({})).namespaceState('lab')).toBe('absent');
  });

  it('a record written again for a gated binding is gated, and stays so under either setting', async () => {
    const { engine, control, reboot, row } = await approvedThenRebooted({});
    // Forced: the record gone from the store while the namespace is still installed here.
    await control.purge('NamespaceProposal', [row.id as string]);
    const again = await proposeNs(engine);
    expect(again).toMatchObject({ applied: true, status: 'applied', gated: true });
    for (const [config, typeName] of [
      [{}, 'Sample'],
      [NEW, 'Other']
    ] as const) {
      const restarted = await reboot(config);
      expect((await proposeType(restarted, 'lab', typeName)).status).toBe('awaiting');
    }
  });

  it.each([
    ['the gated row first', true],
    ['the gated row second', false]
  ])(
    'two live rows for one name, %s: gated at boot under either setting',
    async (_n, gatedFirst) => {
      const { engine, reboot } = await boot({}, (control) => seedTwoLive(control, gatedFirst));
      expect((await proposeType(engine, 'lab', 'Sample')).status).toBe('awaiting');
      expect((await proposeType(await reboot(NEW), 'lab', 'Other')).status).toBe('awaiting');
    }
  );

  it('a name approved gated installs gated from another live record, its own archived', async () => {
    // What an approval racing a direct create, then an archive of the approved record, would leave.
    const { engine, reboot } = await boot({}, async (control) => {
      await control.write('NamespaceProposal', [
        nsRow({ gated: true, archived: true, proposedBy: 'one' }),
        nsRow({ proposedBy: 'two' })
      ]);
    });
    expect(engine.namespaceState('lab')).toBe('live');
    expect((await proposeType(engine, 'lab', 'Sample')).status).toBe('awaiting');
    expect((await proposeType(await reboot(NEW), 'lab', 'Other')).status).toBe('awaiting');
  });

  it('a stranded record resumed beside a gated one installs the namespace gated', async () => {
    const { engine, control } = await boot({});
    // Step 2 reads one row for the name; the stranded one comes first in id and insertion order.
    await control.write('NamespaceProposal', [
      nsRow({
        id: '00000000-0000-4000-8000-000000000001',
        applied: false,
        appliedAt: null,
        status: undefined
      }),
      nsRow({ id: 'ffffffff-ffff-4fff-bfff-ffffffffffff', gated: true, proposedBy: 'one' })
    ]);
    const resumed = await proposeNs(engine);
    expect(resumed).toMatchObject({ proposedBy: 'agent', applied: true, gated: true });
    expect((await proposeType(engine, 'lab', 'Sample')).status).toBe('awaiting');
  });

  it.each([
    ['the stranded record', true],
    ['the gated record', false]
  ])(
    'of a stranded and a gated record for one name, the older decides whatever the ids: %s',
    async (_n, strandedOlder) => {
      const { engine, control } = await boot({});
      // The older record has the higher id, so age and id order disagree.
      const [older, newer] = [
        'ffffffff-ffff-4fff-bfff-ffffffffffff',
        '00000000-0000-4000-8000-000000000001'
      ];
      const stranded = nsRow({
        id: strandedOlder ? older : newer,
        applied: false,
        appliedAt: null,
        status: undefined
      });
      const gated = nsRow({ id: strandedOlder ? newer : older, gated: true, proposedBy: 'one' });
      const [first, second] = strandedOlder ? [stranded, gated] : [gated, stranded];
      await control.write('NamespaceProposal', [first], { now: T0 });
      await control.write('NamespaceProposal', [second], { now: new Date(T0.getTime() + 1000) });
      const env = await sendPropose(engine);
      if (strandedOlder) {
        expect(env.errors).toBeUndefined();
        expect(env.data?.[`${CP}/propose_namespace`]).toMatchObject({
          id: stranded.id,
          applied: true,
          gated: true
        });
      } else {
        expect(env.errors?.[0]?.code).toBe('namespace_already_proposed');
        expect(engine.namespaceState('lab')).toBe('absent');
      }
    }
  );

  it("with the switch off, a namespace never gated keeps today's behaviour: its record can be deleted and proposed again", async () => {
    const { engine, control } = await boot({});
    const row = await proposeNs(engine);
    const del = await write(engine, PROPOSER, 'deleteNamespaceProposal', { id: row.id });
    expect(del.errors).toBeUndefined();
    expect(await stored(control, row.id)).toBeUndefined();
    const again = await proposeNs(engine);
    expect(again).toMatchObject({ applied: true, status: 'applied' });
    expect(again.gated ?? null).toBeNull();
    expect((await proposeType(engine, 'lab', 'Sample')).status).toBe('applied');
  });
});

describe('peers and the cluster channels', () => {
  it('a peer installs an approved namespace gated; a gating host installs only behind a live row', async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab', 'lab2', 'lab3']) {
      datasets.set(ns, new MemoryDataset({ namespace: ns }));
    }
    const pubsub = new Loopback();
    const a = await instance(datasets, pubsub, NEW);
    const b = await instance(datasets, pubsub, {});
    const row = await waiting(a);
    expect(b.namespaceState('lab')).toBe('absent');
    await decided(a, 'approve', APPROVER, { id: row.id });
    expect(b.namespaceState('lab')).toBe('live');
    // B's own config gates nothing new: the row makes `lab` gated there too.
    expect((await proposeType(b, 'lab', 'Sample')).status).toBe('awaiting');

    await waiting(a, PROPOSER, 'lab2');
    // A message naming a namespace with no live row: a host gating new
    // namespaces installs nothing; one that does not installs it whatever
    // the rows say, ungated.
    for (const ns of ['lab2', 'lab3']) {
      await pubsub.notify(CLUSTER_CHANNEL, ns);
      expect(a.namespaceState(ns)).toBe('absent');
      expect(b.namespaceState(ns)).toBe('live');
    }
  });

  it('a host not gating new namespaces installs a peer namespace whatever its own control plane holds', async () => {
    const pubsub = new Loopback();
    const provisioned = (): MemoryDatasetRegistry => {
      const datasets = new MemoryDatasetRegistry();
      for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
      return datasets;
    };
    const [onA, onB] = [provisioned(), provisioned()];
    await (onB.get(CP) as MemoryDataset).write('NamespaceProposal', [
      nsRow({ applied: false, appliedAt: null, status: undefined })
    ]);
    const a = await instance(onA, pubsub, {});
    const b = await instance(onB, pubsub, {});
    expect(b.namespaceState('lab')).toBe('absent');
    await proposeNs(a);
    expect(b.namespaceState('lab')).toBe('live');
    expect((await proposeType(b, 'lab', 'Sample')).status).toBe('applied');
  });

  it.each([
    ['the gated row first', true],
    ['the gated row second', false]
  ])('two live rows for one name, %s: a peer installs it gated', async (_n, gatedFirst) => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const pubsub = new Loopback();
    const a = await instance(datasets, pubsub, {});
    const b = await instance(datasets, pubsub, {});
    await seedTwoLive(datasets.get(CP) as MemoryDataset, gatedFirst);
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    for (const engine of [a, b]) expect(engine.namespaceState('lab')).toBe('live');
    expect((await proposeType(b, 'lab', 'Sample')).status).toBe('awaiting');
    expect((await proposeType(a, 'lab', 'Other')).status).toBe('awaiting');
  });

  it('a host that cannot read the control plane installs nothing; its next boot installs the namespace gated', async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const pubsub = new Loopback();
    const metrics: Array<{ name: string; payload?: unknown }> = [];
    const b = await instance(datasets, pubsub, {}, (name, payload) =>
      metrics.push({ name, payload })
    );
    const control = datasets.get(CP) as MemoryDataset;
    await control.write('NamespaceProposal', [nsRow({ gated: true })]);
    vi.spyOn(control, 'read').mockRejectedValueOnce(new Error('control plane unreachable'));
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    expect(b.namespaceState('lab')).toBe('absent');
    expect(metrics.filter((m) => m.name.includes('cluster_'))).toEqual([
      {
        name: '_system_proposals.cluster_skip_invalid',
        payload: { ns: 'lab', error: 'control plane unreachable' }
      }
    ]);
    const restarted = await instance(datasets, new Loopback(), {});
    expect((await proposeType(restarted, 'lab', 'Sample')).status).toBe('awaiting');
  });

  it('a peer holding a namespace ungated gates it when a later message finds a gated row', async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const pubsub = new Loopback();
    const a = await instance(datasets, pubsub, NEW);
    const b = await instance(datasets, pubsub, {});
    // No row: B, not gating new namespaces, installs it ungated; A installs nothing.
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    expect([a.namespaceState('lab'), b.namespaceState('lab')]).toEqual(['absent', 'live']);
    const row = await waiting(a);
    await decided(a, 'approve', APPROVER, { id: row.id });
    expect((await proposeType(a, 'lab', 'Sample')).status).toBe('awaiting');
    expect((await proposeType(b, 'lab', 'Other')).status).toBe('awaiting');
  });

  it('a host with the gate configured, holding a namespace ungated, gates it when a later message cannot read the control plane', async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const pubsub = new Loopback();
    const metrics: Array<{ name: string; payload?: unknown }> = [];
    const b = await instance(datasets, pubsub, { gatedNamespaces: ['app'] }, (name, payload) =>
      metrics.push({ name, payload })
    );
    // No row: B, not gating new namespaces, installs it ungated.
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    expect(b.namespaceState('lab')).toBe('live');
    metrics.length = 0;
    const control = datasets.get(CP) as MemoryDataset;
    vi.spyOn(control, 'read').mockRejectedValueOnce(new Error('control plane unreachable'));
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    expect(metrics.filter((m) => m.name.includes('cluster_'))).toEqual([
      {
        name: '_system_proposals.cluster_skip_invalid',
        payload: { ns: 'lab', error: 'control plane unreachable' }
      }
    ]);
    expect((await proposeType(b, 'lab', 'Sample')).status).toBe('awaiting');
  });

  it('a host with no gate config settles a gate it could not read at the next proposal: ungated records apply at once', async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const control = datasets.get(CP) as MemoryDataset;
    const pubsub = new Loopback();
    // The namespace's own announcement comes back to this host and finds the control plane unreadable.
    const deliver = pubsub.notify.bind(pubsub);
    vi.spyOn(pubsub, 'notify').mockImplementation(async (channel, payload) => {
      if (channel === CLUSTER_CHANNEL) {
        vi.spyOn(control, 'read').mockRejectedValueOnce(new Error('control plane unreachable'));
      }
      await deliver(channel, payload);
    });
    const metrics: Array<{ name: string; payload?: unknown }> = [];
    const a = await instance(datasets, pubsub, {}, (name, payload) =>
      metrics.push({ name, payload })
    );
    expect(await proposeNs(a)).toMatchObject({ status: 'applied', applied: true });
    expect(metrics.filter((m) => m.name.includes('cluster_'))).toEqual([
      {
        name: '_system_proposals.cluster_skip_invalid',
        payload: { ns: 'lab', error: 'control plane unreachable' }
      }
    ]);
    expect((await proposeType(a, 'lab', 'Sample')).status).toBe('applied');
    // Settled: a later proposal does not read the control plane for it again.
    vi.spyOn(control, 'read').mockRejectedValue(new Error('control plane unreachable'));
    expect((await proposeType(a, 'lab', 'Other')).status).toBe('applied');
  });

  /**
   * A host with no gate config holding `lab` ungated, whose control plane now
   * holds a gated record for it, and which could not read that record when
   * told of it.
   */
  async function unreadGate() {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const control = datasets.get(CP) as MemoryDataset;
    const pubsub = new Loopback();
    const b = await instance(datasets, pubsub, {});
    // No row: B, not gating new namespaces, installs it ungated.
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    expect(b.namespaceState('lab')).toBe('live');
    await control.write('NamespaceProposal', [nsRow({ gated: true })]);
    vi.spyOn(control, 'read').mockRejectedValueOnce(new Error('control plane unreachable'));
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    return { b, control, lab: datasets.get('lab') as MemoryDataset };
  }

  it('a host with no gate config settles a gate it could not read at the next proposal: gated records make it wait', async () => {
    const { b } = await unreadGate();
    expect((await proposeType(b, 'lab', 'Sample')).status).toBe('awaiting');
  });

  it("a settling read that began before a newer failed read does not clear that read's mark", async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of ['app', CP, 'lab']) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const control = datasets.get(CP) as MemoryDataset;
    const pubsub = new Loopback();
    const b = await instance(datasets, pubsub, {});
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    vi.spyOn(control, 'read').mockRejectedValueOnce(new Error('control plane unreachable'));
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    // The settling read answers from before the gated record, and is held open.
    const read = control.read.bind(control);
    let began = (): void => {};
    let release = (): void => {};
    const started = new Promise<void>((r) => (began = r));
    const held = new Promise<void>((r) => (release = r));
    vi.spyOn(control, 'read').mockImplementationOnce(async (...args) => {
      const stale = await read(...args);
      began();
      await held;
      return stale;
    });
    const proposal = proposeType(b, 'lab', 'Sample');
    await started;
    // A notice that reads cleanly settles the first failure meanwhile, so the next failure starts from a clear mark.
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    await control.write('NamespaceProposal', [nsRow({ gated: true })]);
    vi.spyOn(control, 'read').mockRejectedValueOnce(new Error('control plane unreachable'));
    await pubsub.notify(CLUSTER_CHANNEL, 'lab');
    release();
    expect((await proposal).status).toBe('awaiting');
  });

  it('while the gate still cannot be read, a proposal or a direct write is refused for retry and nothing is written', async () => {
    const { b, control, lab } = await unreadGate();
    const read = vi
      .spyOn(control, 'read')
      .mockRejectedValue(new Error('control plane unreachable'));
    const propose = await b.mutate({
      ctx: PROPOSER,
      frame: {
        'lab/propose_type': {
          params: { typeName: 'Sample', fields: { t: STRING } },
          fields: { id: true }
        }
      }
    });
    expect(propose.errors?.[0]?.code).toBe('store_busy');
    const direct = await b.mutate({
      ctx: ADMIN,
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
    expect(direct.errors?.[0]?.code).toBe('store_busy');
    expect((await lab.read('TypeProposal', { limit: 10 })).rows).toEqual([]);
    expect(b.schemaFor('lab').types.Sample).toBeUndefined();
    // Readable again: the gated record makes the proposal wait.
    read.mockRestore();
    expect((await proposeType(b, 'lab', 'Sample')).status).toBe('awaiting');
  });

  it('a drop message is ignored only while a live row stands behind the namespace', async () => {
    const pubsub = new Loopback();
    const row = nsRow();
    const { engine, control } = await boot({ pubsub }, async (ds) => {
      await ds.write('NamespaceProposal', [row]);
    });
    expect(engine.namespaceState('lab')).toBe('live');
    await pubsub.notify(CLUSTER_DROP_CHANNEL, 'lab');
    expect(engine.namespaceState('lab')).toBe('live');
    // A row marked applied whose status says it awaits stands behind nothing.
    await control.write('NamespaceProposal', [{ ...row, status: 'awaiting' }]);
    await pubsub.notify(CLUSTER_DROP_CHANNEL, 'lab');
    expect(engine.namespaceState('lab')).toBe('absent');
  });
});
