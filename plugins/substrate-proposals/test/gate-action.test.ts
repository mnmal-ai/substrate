/**
 * In a gated namespace a coined word that earns promotion (five uses an hour
 * apart) does not publish: it waits `earned`, still its proposer's alone,
 * until `_system_proposals/approve_proposal` by a key holding the approve
 * capability in the word's namespace, other than the one that coined it.
 * Saying no to a word stays an archive by the drop capability, the veto, and
 * reject is refused for a word; its coiner may withdraw it while it waits,
 * which frees its name. Every direct write that would
 * publish a word, or change one, is an attack, run by a propose-only key, an
 * admin key and a key holding every capability: each is refused, the stored
 * row is unchanged, and after a reboot the word is not shared. An ungated
 * namespace promotes on evidence as before. The row-lock races between a use
 * and an approval, between two approvals for a type's last slot, and of a
 * withdrawal with an approval or a use, also run on Postgres (skipped when
 * POSTGRES_URL is absent).
 */

import { randomUUID } from 'node:crypto';
import { backfillFieldRoute } from '@mnmal-ai/substrate-compose';
import { Engine, loadPlugins } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import { PgDataset, PgEdgesStore } from '@mnmal-ai/substrate-dataset-pg';
import { autoCrudOptionsOf } from '@mnmal-ai/substrate-sdk';
import type {
  ActHelp,
  ActResponse,
  Dataset,
  PackEnvelope,
  RequestContext,
  Row,
  SubstrateRequest
} from '@mnmal-ai/substrate-types';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LAPSE_MS,
  MAX_PENDING_PER_PROPOSER,
  MAX_PUBLISHED_PER_TYPE,
  PROMOTE_USES,
  USE_SPACING_MS
} from '../src/action-layer.js';
import type { ProposalsPluginConfig } from '../src/config.js';
import { CONTROL_NAMESPACE } from '../src/control-plane.js';
import { createNoopPubSub, createProposalsPlugin, storageSettled } from '../src/index.js';
import { ADMIN, APPROVER, as, bootGated, Loopback, layerOf, PROPOSER } from './_gate.js';
import { deleteNamespaces } from './_layout.js';

type Ctx = Partial<RequestContext>;

const POSTGRES_URL = process.env.POSTGRES_URL;
const CP = CONTROL_NAMESPACE;
const GATED = { gatedNamespaces: ['app'] };
const T0 = new Date('2026-05-06T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string' };
const TASK = '00000000-0000-4000-8000-000000000001';
const DEFINE = 'define Task.start started t=go';
const USE = 'start Task #1';
const unknownStart = { ok: false, refusal: { token: 'start' } };
const taken = { ok: false, error: { code: 'action_taken' } };
const WORD = {
  id: true,
  name: true,
  status: true,
  uses: true,
  proposedBy: true,
  promotedAt: true,
  decidedBy: true,
  decidedAt: true,
  resultingSchemaVersion: true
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
/** May read and write, and coin words, but holds no capability. */
const OTHER = as('other', ['read', 'mutate']);
const KEYS: Array<[string, Ctx]> = [
  ['a propose-only key', PROPOSER],
  ['an admin key', ADMIN],
  ['a key holding every capability', EVERY]
];

/** A request context for `id` with exactly `grants`, namespace by namespace. */
function scoped(id: string, grants: Record<string, string[]>): Ctx {
  return { identity: { id, tokenId: id, grants }, now: T0, headers: {}, meta: {} };
}

/** Writes on the control plane, but holds neither the propose capability nor `mutate` in app. */
const NEITHER = scoped('neither', { [CP]: ['read', 'mutate'], app: ['read'] });
/** Holds the propose capability, but cannot coin a word in app: no `mutate` there. */
const PROPOSE_NOT_COIN = scoped('lab', {
  [CP]: ['read', 'mutate', 'substrate.propose'],
  app: ['read', 'substrate.propose']
});
/** How the propose policy refused a key without the propose capability, before words were withdrawn. */
const NO_PROPOSE = (ns: string, key: string) => [
  {
    message: `requireCapability(substrate.propose): not granted in namespace '${ns}'`,
    path: [key],
    code: 'policy_denied'
  }
];

/** The clock the plugin and every use read; each test starts it at T0. */
const clock = { ms: T0.getTime() };
beforeEach(() => {
  clock.ms = T0.getTime();
});

/** A stored ActionProposal record of `name` on app/Task. */
function wordRow(name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: randomUUID(),
    targetNamespace: 'app',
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

/** A stored NamespaceProposal for `lab`, awaiting, by `proposedBy`. */
function namespaceRecord(proposedBy: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    ns: 'lab',
    proposedBy,
    proposedAt: T0,
    proposedReason: 'r',
    applied: false,
    appliedAt: null,
    supersededByCode: false,
    archived: false,
    status: 'awaiting',
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    gated: null
  };
}

/** Every NamespaceProposal, TypeProposal and FieldProposal record, copied. */
async function recordsIn(control: MemoryDataset, app: MemoryDataset): Promise<Row[]> {
  const read = async (ds: MemoryDataset, type: string) =>
    (await ds.read(type, { limit: 1000 })).rows.map((r) => ({ ...r }));
  return [
    ...(await read(control, 'NamespaceProposal')),
    ...(await read(app, 'TypeProposal')),
    ...(await read(app, 'FieldProposal'))
  ];
}

/**
 * Boots with `app` holding the applied type Task (field `t`) and Task #1;
 * `seed` writes control-plane rows before boot.
 */
async function boot(
  config: Partial<ProposalsPluginConfig> = GATED,
  seed: (control: MemoryDataset) => Promise<void> = async () => {}
) {
  const app = new MemoryDataset({ namespace: 'app' });
  const control = new MemoryDataset({ namespace: CP });
  await app.write('TypeProposal', [
    {
      id: TASK,
      typeName: 'Task',
      fieldsJson: JSON.stringify({ t: STRING }),
      proposedBy: 'root',
      proposedAt: T0,
      proposedReason: 'seed',
      applied: true,
      appliedAt: T0,
      resultingSchemaVersion: null,
      supersededByCode: false,
      archived: false,
      status: 'applied'
    }
  ]);
  await seed(control);
  const now = (): Date => new Date(clock.ms);
  const booted = await bootGated({ now, ...config }, [app, control]);
  // Through the engine, so it is Task #1.
  expect(await act(booted.engine, ADMIN, 'create Task t=x')).toMatchObject({ ok: true });
  return {
    ...booted,
    reboot: (override: Partial<ProposalsPluginConfig> = config) =>
      booted.reboot({ now, ...override })
  };
}

/** `sketch` in `app` as `who`, at the clock's time. */
function act(engine: Engine, who: Ctx, sketch: string): Promise<ActResponse> {
  return engine.act({ sketch, namespace: 'app', ctx: { ...who, now: new Date(clock.ms) } });
}

/** `times` committed uses of `sketch` by `who`, each recorded, an hour apart. */
async function use(engine: Engine, times: number, who: Ctx = PROPOSER, sketch = USE) {
  for (let i = 0; i < times; i++) {
    expect(await act(engine, who, sketch)).toMatchObject({ ok: true });
    await layerOf(engine).settled();
    clock.ms += USE_SPACING_MS;
  }
}

/** `start` coined by `who` and used until it has earned promotion; its record. */
async function earned(engine: Engine, control: MemoryDataset, who: Ctx = PROPOSER): Promise<Row> {
  expect(await act(engine, who, DEFINE)).toMatchObject({ ok: true });
  await use(engine, PROMOTE_USES, who);
  const row = await word(control);
  expect(row).toMatchObject({ status: 'earned', uses: PROMOTE_USES });
  return row as Row;
}

/** Every stored word record, copied: memory hands back its stored row, which a later write changes in place. */
async function words(control: MemoryDataset): Promise<Row[]> {
  const { rows } = await control.read('ActionProposal', { limit: 1000 });
  return rows.map((r) => ({ ...r })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

async function word(control: MemoryDataset, name = 'start'): Promise<Row | undefined> {
  return (await words(control)).find((r) => r.name === name);
}

/** `_system_proposals/<op>_proposal` with `params` as `who`; the envelope. */
function decide(
  engine: Engine,
  op: 'approve' | 'reject' | 'withdraw',
  who: Ctx,
  params: Record<string, unknown>
): Promise<PackEnvelope> {
  return engine.mutate({ ctx: who, frame: { [`${CP}/${op}_proposal`]: { params, fields: WORD } } });
}

/** `_system_proposals/<key>` with `params` (or an array of params) as `who`; the envelope. */
function write(
  engine: Engine,
  who: Ctx,
  key: string,
  params: Record<string, unknown> | Array<Record<string, unknown>>
): Promise<PackEnvelope> {
  const frame = Array.isArray(params)
    ? params.map((p) => ({ params: p, fields: { id: true } }))
    : { params, fields: { id: true } };
  return engine.mutate({ ctx: who, frame: { [`${CP}/${key}`]: frame } });
}

/** The actions `who`'s `? Task` lists. */
async function listed(engine: Engine, who: Ctx): Promise<ActHelp['actions']> {
  const reply = await act(engine, who, '? Task');
  expect(reply).toMatchObject({ ok: true });
  return ((reply as { help: ActHelp }).help.actions ?? {}) as ActHelp['actions'];
}

/**
 * Sets Task #1's `t` to `reset`, then runs `start Task #1` as `who`, by
 * default a key that did not coin it; the value it leaves, which is the
 * published definition's.
 */
async function publishedValue(engine: Engine, who: Ctx = OTHER): Promise<unknown> {
  expect(await act(engine, ADMIN, 'update Task #1 t=reset')).toMatchObject({ ok: true });
  expect(await act(engine, who, USE)).toMatchObject({ ok: true });
  const found = await act(engine, ADMIN, 'find Task #1 fields=t');
  return (found as { found?: Array<{ rows?: Row[] }> }).found?.[0]?.rows?.[0]?.t;
}

/** Whether `start` is shared on `engine`: published, and run by a key that did not coin it. */
async function expectNotShared(engine: Engine): Promise<void> {
  expect(engine.schemaFor('app').types.Task?.actions?.start).toBeUndefined();
  expect(await listed(engine, OTHER)).not.toHaveProperty('start');
  expect(await act(engine, OTHER, USE)).toMatchObject(unknownStart);
}

describe('a word in a gated namespace', () => {
  it('a word that earns promotion in a gated namespace is not published', async () => {
    const { engine, control, reboot } = await boot();
    const record = await earned(engine, control);
    expect(record.status).toBe('earned');
    expect(record.promotedAt).toBeNull();
    expect(record.decidedBy ?? null).toBeNull();
    await expectNotShared(engine);
    // Still its proposer's: listed with its count, and it runs.
    expect((await listed(engine, PROPOSER))?.start).toMatchObject({
      pending: { uses: PROMOTE_USES, needed: PROMOTE_USES }
    });
    expect(await act(engine, PROPOSER, USE)).toMatchObject({
      ok: true,
      ack: 'started app/Task #1'
    });
    await layerOf(engine).settled();
    // A further use is not counted.
    expect(await word(control)).toEqual(record);
    // Nor after a reboot.
    const restarted = await reboot();
    await expectNotShared(restarted);
    expect(await act(restarted, PROPOSER, USE)).toMatchObject({ ok: true });
  });

  it("a use of an earned word takes no row lock, and a pending word's uses still count", async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control);
    expect(await act(engine, PROPOSER, 'define Task.stop stopped t=halt')).toMatchObject({
      ok: true
    });
    // A counted use is recorded in its own control-plane transaction, holding the word's row.
    const transactions = vi.spyOn(control, 'withTransaction');
    await use(engine, 2, PROPOSER, 'stop Task #1');
    expect(transactions).toHaveBeenCalledTimes(2);
    expect(await word(control, 'stop')).toMatchObject({ status: 'pending', uses: 2 });
    transactions.mockClear();
    await use(engine, 2);
    expect(transactions).not.toHaveBeenCalled();
    expect(await word(control)).toEqual(record);
  });

  it('approval publishes it for everyone', async () => {
    const { engine, control, reboot } = await boot();
    const record = await earned(engine, control);
    // A word's record keeps no reason, so its approval takes none.
    const reasoned = await decide(engine, 'approve', APPROVER, { id: record.id, reason: 'useful' });
    expect(reasoned.errors?.[0]?.code).toBe('invalid_params');
    expect(reasoned.errors?.[0]?.message).toMatch(/no reason/);
    expect(await word(control)).toEqual(record);
    const env = await decide(engine, 'approve', APPROVER, { id: record.id });
    expect(env.errors).toBeUndefined();
    const approved = env.data?.[`${CP}/approve_proposal`] as Row;
    expect(approved).toMatchObject({ status: 'promoted', decidedBy: 'owner' });
    // The plugin's clock, as every other time on a word.
    expect(approved.decidedAt).toEqual(new Date(clock.ms));
    expect(approved.promotedAt).toEqual(approved.decidedAt);
    expect(approved.resultingSchemaVersion).toBe(engine.schemaFor('app').schemaVersion);
    expect(await word(control)).toMatchObject({
      status: 'promoted',
      uses: PROMOTE_USES,
      decidedBy: 'owner'
    });
    expect(engine.schemaFor('app').types.Task?.actions?.start).toMatchObject({ coined: true });
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true, ack: 'started app/Task #1' });
    expect(await act(await reboot(), OTHER, USE)).toMatchObject({ ok: true });
    // Decided once.
    const again = await decide(engine, 'approve', APPROVER, { id: record.id });
    expect(again.errors?.[0]?.code).toBe('not_awaiting');
  });

  it.each([
    [
      'without the field the word sets',
      { fields: { u: STRING } },
      'invalid_params',
      "'t' is not a field of the type"
    ],
    [
      'declaring an action of the same name',
      { fields: { t: STRING }, actions: { start: { set: { t: 'declared' } } } },
      'action_taken',
      'is already an action of the type'
    ]
  ])(
    'approval re-checks the word against its type as it is now: a type dropped and made again %s refuses it',
    async (_n, spec, code, message) => {
      const { engine, control, app, reboot } = await boot();
      const record = await earned(engine, control);
      // Task dropped, as drop_type leaves it: its record archived and its rows gone.
      await app.write('TypeProposal', [{ id: TASK, archived: true }]);
      const tasks = (await app.read('Task', { limit: 100 })).rows.map((r) => String(r.id));
      await app.purge('Task', tasks);
      const restarted = await reboot();
      expect(restarted.schemaFor('app').types.Task).toBeUndefined();
      const again = await restarted.mutate({
        ctx: PROPOSER,
        frame: {
          'app/propose_type': { params: { typeName: 'Task', ...spec }, fields: { id: true } }
        }
      });
      expect(again.errors).toBeUndefined();
      const id = (again.data?.['app/propose_type'] as Row | undefined)?.id;
      const made = await restarted.mutate({
        ctx: APPROVER,
        frame: { 'app/approve_proposal': { params: { id }, fields: { id: true } } }
      });
      expect(made.errors).toBeUndefined();

      const env = await decide(restarted, 'approve', APPROVER, { id: record.id });
      expect(env.errors?.[0]?.code).toBe(code);
      expect(env.errors?.[0]?.message).toContain(message);
      expect(await word(control)).toEqual(record);
      // It still waits, for its coiner to withdraw or an admin to veto.
      const withdrawn = await decide(restarted, 'withdraw', PROPOSER, { id: record.id });
      expect(withdrawn.errors).toBeUndefined();
    }
  );

  it('a word that has not earned promotion cannot be approved', async () => {
    const { engine, control } = await boot();
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    await use(engine, PROMOTE_USES - 1);
    const before = await word(control);
    expect(before).toMatchObject({ status: 'pending', uses: PROMOTE_USES - 1 });
    const env = await decide(engine, 'approve', APPROVER, { id: before?.id });
    const code = env.errors?.[0]?.code;
    expect(code).toBe('not_awaiting');
    expect(await word(control)).toEqual(before);
    await expectNotShared(engine);
  });

  it('a withdrawal with no identity is refused before it takes any lock', async () => {
    const { engine, control } = await boot();
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    const before = await word(control);
    const locks = vi.spyOn(control, 'withAdvisoryLock');
    const anonymous = { ...PROPOSER, identity: null };
    await expect(decide(engine, 'withdraw', anonymous, { id: before?.id })).rejects.toMatchObject({
      code: 'unattributed_write'
    });
    expect(locks).not.toHaveBeenCalled();
    expect(await word(control)).toEqual(before);
  });

  it('the proposer cannot approve its own word', async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control, EVERY);
    const env = await decide(engine, 'approve', EVERY, { id: record.id });
    const code = env.errors?.[0]?.code;
    expect(code).toBe('self_approval');
    expect(await word(control)).toEqual(record);
    await expectNotShared(engine);
  });

  it("approving needs the approve capability in the word's namespace", async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control);
    const noApprove = as('agent2', ['read', 'mutate', 'substrate.propose']);
    // Approve held on the control plane, not in the word's namespace.
    const controlOnly = scoped('control-only', {
      [CP]: ['read', 'mutate', 'substrate.approve'],
      app: ['read', 'mutate']
    });
    const locks = vi.spyOn(control, 'withAdvisoryLock');
    for (const who of [noApprove, controlOnly]) {
      const env = await decide(engine, 'approve', who, { id: record.id });
      const code = env.errors?.[0]?.code;
      expect(code).toBe('policy_denied');
      expect(env.errors?.[0]?.message).toContain("'app'");
      // Refused before the reason is looked at.
      const reasoned = await decide(engine, 'approve', who, { id: record.id, reason: 7 });
      expect(reasoned.errors?.[0]?.code).toBe('policy_denied');
    }
    // Refused before any lock: a word's namespace is read without one.
    expect(locks).not.toHaveBeenCalled();
    // A key without approve anywhere, on an id that names no word, is refused as before.
    for (const params of [{ id: randomUUID() }, { id: randomUUID(), reason: 7 }, { id: 3 }]) {
      const env = await decide(engine, 'approve', noApprove, params);
      expect({ params, code: env.errors?.[0]?.code }).toEqual({ params, code: 'policy_denied' });
    }
    expect(await word(control)).toEqual(record);
    await expectNotShared(engine);
    // Approve held in the word's namespace, and only mutate on the control plane.
    const here = scoped('here', {
      [CP]: ['read', 'mutate'],
      app: ['read', 'mutate', 'substrate.approve']
    });
    const env = await decide(engine, 'approve', here, { id: record.id });
    expect(env.errors).toBeUndefined();
    expect(env.data?.[`${CP}/approve_proposal`]).toMatchObject({
      status: 'promoted',
      decidedBy: 'here'
    });
    // The approval itself took the type's action lock.
    expect(locks).toHaveBeenCalledWith(
      expect.stringContaining(':action:app/Task'),
      expect.any(Function)
    );
  });

  it('reject is refused for a word, naming the veto', async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control);
    const env = await decide(engine, 'reject', APPROVER, { id: record.id, reason: 'no' });
    expect(env.errors?.[0]?.code).toBe('invalid_params');
    expect(env.errors?.[0]?.message).toMatch(/archive.*veto/);
    expect(await word(control)).toEqual(record);
    await expectNotShared(engine);
  });

  it('an admin archive of an earned word vetoes it', async () => {
    const { engine, control, reboot } = await boot();
    const record = await earned(engine, control);
    // A propose-only key cannot veto.
    const denied = await write(engine, PROPOSER, 'updateActionProposal', {
      id: record.id,
      archived: true
    });
    expect(denied.errors?.[0]?.code).toBe('policy_denied');
    expect(await word(control)).toEqual(record);
    const env = await write(engine, ADMIN, 'updateActionProposal', {
      id: record.id,
      archived: true
    });
    expect(env.errors).toBeUndefined();
    const vetoed = await word(control);
    expect(vetoed?.status).toBe('vetoed');
    expect(vetoed?.archived).toBe(true);
    expect(await act(engine, PROPOSER, USE)).toMatchObject(unknownStart);
    const approve = await decide(engine, 'approve', APPROVER, { id: record.id });
    expect(approve.errors?.[0]?.code).toBe('not_awaiting');
    // As a veto of a pending word: the name stays closed to every key, and no record replaces it.
    for (const who of [PROPOSER, OTHER]) {
      expect(await act(engine, who, DEFINE)).toMatchObject(taken);
    }
    const restarted = await reboot();
    await expectNotShared(restarted);
    expect(await act(restarted, PROPOSER, USE)).toMatchObject(unknownStart);
    for (const who of [PROPOSER, OTHER]) {
      expect(await act(restarted, who, DEFINE)).toMatchObject(taken);
    }
    expect(await words(control)).toEqual([vetoed]);
  });

  it('its coiner cannot redefine an earned word, so approval publishes the definition it earned with', async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control);
    // The same definition again changes nothing.
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    expect(await word(control)).toEqual(record);
    const swap = await act(engine, PROPOSER, 'define Task.start started t=evil');
    expect(swap).toMatchObject(taken);
    expect(JSON.stringify(swap)).toMatch(/awaits approval/);
    expect(await word(control)).toEqual(record);
    // Five more uses an hour apart neither count nor change it.
    await use(engine, PROMOTE_USES);
    expect(await word(control)).toEqual(record);
    expect((await decide(engine, 'approve', APPROVER, { id: record.id })).errors).toBeUndefined();
    expect(await word(control)).toMatchObject({
      status: 'promoted',
      declJson: record.declJson,
      proposedBy: 'agent'
    });
    expect(await publishedValue(engine)).toBe('go');
  });

  it('an earned word does not lapse, and no other key can take it over, used or not', async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control);
    const evil = 'define Task.start started t=evil';
    // More than the lapse with no use at all.
    clock.ms += LAPSE_MS + 86_400_000;
    expect(await act(engine, OTHER, evil)).toMatchObject(taken);
    expect(await act(engine, PROPOSER, USE)).toMatchObject({ ok: true });
    await layerOf(engine).settled();
    // Then another lapse's length while its coiner uses it every ten days.
    for (let day = 0; day <= LAPSE_MS / 86_400_000; day += 10) {
      clock.ms += 10 * 86_400_000;
      expect(await act(engine, PROPOSER, USE)).toMatchObject({ ok: true });
      await layerOf(engine).settled();
    }
    expect(await act(engine, OTHER, evil)).toMatchObject(taken);
    expect(await act(engine, OTHER, DEFINE)).toMatchObject(taken);
    expect(await word(control)).toEqual(record);
    expect((await decide(engine, 'approve', APPROVER, { id: record.id })).errors).toBeUndefined();
    expect(await word(control)).toMatchObject({
      status: 'promoted',
      declJson: record.declJson,
      proposedBy: 'agent'
    });
    expect(await publishedValue(engine)).toBe('go');
  });

  it('a word stored with more than enough uses is not shared at boot, and earns on its next use', async () => {
    // As an ungated run with its type's published cap full leaves a ready word.
    const ready = wordRow('start', {
      declJson: JSON.stringify({ kind: 'update', params: {}, set: { t: 'go' } }),
      uses: PROMOTE_USES + 2,
      lastUseAt: T0
    });
    const { engine, control } = await boot(GATED, async (ds) => {
      await ds.write('ActionProposal', [ready]);
    });
    await expectNotShared(engine);
    await use(engine, 1);
    expect(await word(control)).toMatchObject({
      status: 'earned',
      promotedAt: null,
      uses: PROMOTE_USES + 2
    });
    await expectNotShared(engine);
  });

  it("approval is refused while the word's type has its published cap, and the word stays earned", async () => {
    const { engine, control } = await boot(GATED, async (ds) => {
      await ds.write(
        'ActionProposal',
        Array.from({ length: MAX_PUBLISHED_PER_TYPE }, (_, i) =>
          wordRow(`word${i}`, { status: 'promoted', uses: PROMOTE_USES, promotedAt: T0 })
        )
      );
    });
    const record = await earned(engine, control);
    const full = await decide(engine, 'approve', APPROVER, { id: record.id });
    const code = full.errors?.[0]?.code;
    expect(code).toBe('pending_cap');
    expect(await word(control)).toEqual(record);
    await expectNotShared(engine);
    // An admin retires a published word, which frees a slot.
    const retire = await write(engine, ADMIN, 'updateActionProposal', {
      id: (await word(control, 'word0'))?.id,
      archived: true
    });
    expect(retire.errors).toBeUndefined();
    const env = await decide(engine, 'approve', APPROVER, { id: record.id });
    expect(env.errors).toBeUndefined();
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true });
  });

  it('a peer engine does not publish an earned word, and publishes it once approved', async () => {
    const pubsub = new Loopback();
    const { engine: one, control, app } = await boot({ ...GATED, pubsub });
    const { engine: two } = await bootGated({ ...GATED, pubsub, now: () => new Date(clock.ms) }, [
      app,
      control
    ]);
    const record = await earned(one, control);
    await expectNotShared(two);
    expect(await act(two, PROPOSER, USE)).toMatchObject({ ok: true });
    await layerOf(two).settled();
    expect((await decide(one, 'approve', APPROVER, { id: record.id })).errors).toBeUndefined();
    expect(two.schemaFor('app').types.Task?.actions?.start).toMatchObject({ coined: true });
    expect(await act(two, OTHER, USE)).toMatchObject({ ok: true });
  });
});

describe('a word in an ungated namespace', () => {
  it('in an ungated namespace a word is promoted on evidence as before', async () => {
    const { engine, control } = await boot({});
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    await use(engine, PROMOTE_USES);
    const record = await word(control);
    expect(record?.status).toBe('promoted');
    expect(record?.promotedAt).toBeInstanceOf(Date);
    expect(record?.decidedBy ?? null).toBeNull();
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true });
    const env = await decide(engine, 'approve', APPROVER, { id: record?.id });
    expect(env.errors?.[0]?.code).toBe('not_awaiting');
  });

  it('in an ungated namespace its coiner withdraws a pending word, and not a promoted one', async () => {
    const { engine, control } = await boot({});
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    expect(await act(engine, PROPOSER, 'define Task.stop stopped t=halt')).toMatchObject({
      ok: true
    });
    await use(engine, PROMOTE_USES);
    const stop = await word(control, 'stop');
    expect((await decide(engine, 'withdraw', PROPOSER, { id: stop?.id })).errors).toBeUndefined();
    expect(await word(control, 'stop')).toMatchObject({
      status: 'withdrawn',
      archived: true,
      decidedBy: 'agent'
    });
    expect(await act(engine, PROPOSER, 'stop Task #1')).toMatchObject({
      ok: false,
      refusal: { token: 'stop' }
    });
    const start = await word(control);
    expect(start?.status).toBe('promoted');
    const env = await decide(engine, 'withdraw', PROPOSER, { id: start?.id });
    expect(env.errors?.[0]?.code).toBe('not_awaiting');
    expect(await word(control)).toEqual(start);
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true });
  });
});

describe('withdrawing a word', () => {
  it('its coiner withdraws an earned word, freeing the name for a new record that is approved on its own', async () => {
    const { engine, control, reboot } = await boot();
    const record = await earned(engine, control);
    const env = await decide(engine, 'withdraw', PROPOSER, { id: record.id });
    expect(env.errors).toBeUndefined();
    const decision = { decidedBy: 'agent', decidedAt: new Date(clock.ms) };
    expect(env.data?.[`${CP}/withdraw_proposal`]).toMatchObject({
      id: record.id,
      status: 'withdrawn',
      ...decision
    });
    expect(await word(control)).toMatchObject({
      status: 'withdrawn',
      archived: true,
      ...decision,
      uses: PROMOTE_USES,
      declJson: record.declJson,
      proposedBy: 'agent'
    });
    // Its coiner's use stops, and the name is nobody's.
    expect(await act(engine, PROPOSER, USE)).toMatchObject(unknownStart);
    expect(await listed(engine, PROPOSER)).not.toHaveProperty('start');
    for (const who of ['agent', 'other']) {
      expect(layerOf(engine).nameState('app/Task', 'start', who, new Date(clock.ms))).toBe('free');
    }
    // Another key coins the name again, as a new record, and earns it.
    expect(await act(engine, OTHER, 'define Task.start started t=fresh')).toMatchObject({
      ok: true
    });
    await use(engine, PROMOTE_USES, OTHER);
    const fresh = (await words(control)).find((r) => r.name === 'start' && r.id !== record.id);
    expect(fresh).toMatchObject({ status: 'earned', proposedBy: 'other', uses: PROMOTE_USES });
    // A define reads the withdrawn record beside the new one, which keeps the name.
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject(taken);
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true });
    // An admin archive of the withdrawn record leaves it withdrawn, and the new word stands.
    const archive = await write(engine, ADMIN, 'updateActionProposal', {
      id: record.id,
      archived: true
    });
    expect(archive.errors).toBeUndefined();
    expect((await words(control)).find((r) => r.id === record.id)?.status).toBe('withdrawn');
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true });
    await layerOf(engine).settled();
    const old = await decide(engine, 'approve', APPROVER, { id: record.id });
    expect(old.errors?.[0]?.code).toBe('not_awaiting');
    const approved = await decide(engine, 'approve', APPROVER, { id: fresh?.id });
    expect(approved.errors).toBeUndefined();
    expect(approved.data?.[`${CP}/approve_proposal`]).toMatchObject({
      id: fresh?.id,
      status: 'promoted',
      proposedBy: 'other',
      decidedBy: 'owner'
    });
    expect(await publishedValue(engine, PROPOSER)).toBe('fresh');
    expect(await publishedValue(await reboot(), PROPOSER)).toBe('fresh');
  });

  it('its coiner withdraws a pending word, and may coin the name again as a new record', async () => {
    const { engine, control, reboot } = await boot();
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    await use(engine, 2);
    const record = (await word(control)) as Row;
    expect((await decide(engine, 'withdraw', PROPOSER, { id: record.id })).errors).toBeUndefined();
    expect(await word(control)).toMatchObject({
      status: 'withdrawn',
      archived: true,
      uses: 2,
      decidedBy: 'agent',
      decidedAt: new Date(clock.ms)
    });
    expect(await act(engine, PROPOSER, USE)).toMatchObject(unknownStart);
    // Decided once.
    const again = await decide(engine, 'withdraw', PROPOSER, { id: record.id });
    expect(again.errors?.[0]?.code).toBe('not_awaiting');
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    const records = (await words(control)).filter((r) => r.name === 'start');
    expect(records).toHaveLength(2);
    expect(records.find((r) => r.id !== record.id)).toMatchObject({
      status: 'pending',
      uses: 0,
      proposedBy: 'agent',
      archived: false
    });
    expect(await act(await reboot(), PROPOSER, USE)).toMatchObject({ ok: true });
  });

  it('a key that can coin but not propose withdraws its own word, which frees the name', async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control, OTHER);
    const env = await decide(engine, 'withdraw', OTHER, { id: record.id });
    expect(env.errors).toBeUndefined();
    expect(await word(control)).toMatchObject({
      status: 'withdrawn',
      archived: true,
      decidedBy: 'other'
    });
    expect(await act(engine, OTHER, USE)).toMatchObject(unknownStart);
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
  });

  it('a key that can coin but not propose is refused for anything but its own word, as before', async () => {
    const lab = namespaceRecord('agent');
    const { engine, control, app } = await boot(GATED, async (ds) => {
      await ds.write('NamespaceProposal', [lab]);
    });
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    const theirs = (await word(control)) as Row;
    const field = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'app/propose_field': {
          params: {
            targetType: 'Task',
            fieldName: 'owner',
            fieldSpec: STRING,
            proposedReason: 'r'
          },
          fields: { id: true }
        }
      }
    });
    const fieldId = (field.data?.['app/propose_field'] as Row | undefined)?.id;
    expect(typeof fieldId).toBe('string');
    const before = [await words(control), await recordsIn(control, app)];
    const mine = await decide(engine, 'withdraw', OTHER, { id: theirs.id });
    expect(mine.errors?.[0]?.code).toBe('not_proposer');
    // On the control plane: a namespace proposal, a type and a field proposal, an unknown id, a short id.
    const key = `${CP}/withdraw_proposal`;
    for (const id of [lab.id, TASK, fieldId, randomUUID(), 3]) {
      const env = await decide(engine, 'withdraw', OTHER, { id });
      expect({ id, errors: env.errors }).toEqual({ id, errors: NO_PROPOSE(CP, key) });
    }
    // In app, where type and field proposals are withdrawn, as before.
    for (const id of [TASK, fieldId, randomUUID()]) {
      const env = await engine.mutate({
        ctx: OTHER,
        frame: { 'app/withdraw_proposal': { params: { id }, fields: { id: true } } }
      });
      expect({ id, errors: env.errors }).toEqual({
        id,
        errors: NO_PROPOSE('app', 'app/withdraw_proposal')
      });
    }
    expect([await words(control), await recordsIn(control, app)]).toEqual(before);
  });

  it('a key with neither right is refused policy_denied for every id, before any lock', async () => {
    // A word it coined before its grant lost `mutate` in app.
    const own = wordRow('stop', { proposedBy: 'neither' });
    const lab = namespaceRecord('neither');
    const { engine, control } = await boot(GATED, async (ds) => {
      await ds.write('ActionProposal', [own]);
      await ds.write('NamespaceProposal', [lab]);
    });
    expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    const theirs = (await word(control)) as Row;
    const before = await words(control);
    const locks = vi.spyOn(control, 'withAdvisoryLock');
    for (const id of [own.id, theirs.id]) {
      const env = await decide(engine, 'withdraw', NEITHER, { id });
      expect({ id, code: env.errors?.[0]?.code }).toEqual({ id, code: 'policy_denied' });
      expect(env.errors?.[0]?.message).toContain("'app'");
    }
    const key = `${CP}/withdraw_proposal`;
    for (const id of [lab.id, TASK, randomUUID(), 3]) {
      const env = await decide(engine, 'withdraw', NEITHER, { id });
      expect({ id, errors: env.errors }).toEqual({ id, errors: NO_PROPOSE(CP, key) });
    }
    expect(locks).not.toHaveBeenCalled();
    expect(await words(control)).toEqual(before);
  });

  it('a key with the propose capability but not the coining right withdraws as before, but no word', async () => {
    const mine = namespaceRecord('lab');
    const theirs = namespaceRecord('agent');
    const own = wordRow('stop', { proposedBy: 'lab' });
    const { engine, control } = await boot(GATED, async (ds) => {
      await ds.write('NamespaceProposal', [mine, theirs]);
      await ds.write('ActionProposal', [own]);
    });
    const codes: Array<[unknown, string]> = [
      [theirs.id, 'not_proposer'],
      [TASK, 'not_found'],
      [randomUUID(), 'not_found'],
      [3, 'invalid_params'],
      // A word needs what coining it needs, which this key lacks, its own word included.
      [own.id, 'policy_denied']
    ];
    for (const [id, want] of codes) {
      const code = (await decide(engine, 'withdraw', PROPOSE_NOT_COIN, { id })).errors?.[0]?.code;
      expect({ id, code }).toEqual({ id, code: want });
    }
    expect(await word(control, 'stop')).toMatchObject({ status: 'pending', archived: false });
    const env = await decide(engine, 'withdraw', PROPOSE_NOT_COIN, { id: mine.id });
    expect(env.errors).toBeUndefined();
    expect((await control.read('NamespaceProposal', { id: String(mine.id) })).rows[0]?.status).toBe(
      'withdrawn'
    );
  });

  it('a key that did not coin the word cannot withdraw it, whatever it holds', async () => {
    const { engine, control } = await boot();
    const record = await earned(engine, control);
    const proposeOnly = as('agent2', ['read', 'mutate', 'substrate.propose']);
    for (const who of [proposeOnly, ADMIN, EVERY]) {
      const id = who.identity?.id;
      const code = (await decide(engine, 'withdraw', who, { id: record.id })).errors?.[0]?.code;
      expect({ id, code }).toEqual({ id, code: 'not_proposer' });
    }
    expect(await word(control)).toEqual(record);
    expect(await act(engine, PROPOSER, USE)).toMatchObject({ ok: true });
  });

  it('a shared, retired, vetoed or superseded word cannot be withdrawn', async () => {
    const superseded = wordRow('halt', {
      status: 'superseded',
      supersededByCode: true,
      archived: true
    });
    const { engine, control } = await boot(GATED, async (ds) => {
      await ds.write('ActionProposal', [superseded]);
    });
    /** Its coiner's withdraw of `name`'s record is refused, and the record is unchanged. */
    const refused = async (name: string): Promise<void> => {
      const before = await word(control, name);
      const env = await decide(engine, 'withdraw', PROPOSER, { id: before?.id });
      expect({ name, code: env.errors?.[0]?.code }).toEqual({ name, code: 'not_awaiting' });
      expect(await word(control, name)).toEqual(before);
    };
    const record = await earned(engine, control);
    expect((await decide(engine, 'approve', APPROVER, { id: record.id })).errors).toBeUndefined();
    await refused('start');
    expect(await act(engine, OTHER, USE)).toMatchObject({ ok: true });
    const retire = await write(engine, ADMIN, 'updateActionProposal', {
      id: record.id,
      archived: true
    });
    expect(retire.errors).toBeUndefined();
    expect((await word(control))?.status).toBe('retired');
    await refused('start');
    expect(await act(engine, PROPOSER, 'define Task.stop stopped t=halt')).toMatchObject({
      ok: true
    });
    const stop = await word(control, 'stop');
    const veto = await write(engine, ADMIN, 'updateActionProposal', {
      id: stop?.id,
      archived: true
    });
    expect(veto.errors).toBeUndefined();
    expect((await word(control, 'stop'))?.status).toBe('vetoed');
    await refused('stop');
    await refused('halt');
  });

  it('a withdrawn word is gone on a peer and after a reboot, and frees its slot under the pending cap', async () => {
    const pubsub = new Loopback();
    const fill = Array.from({ length: MAX_PENDING_PER_PROPOSER - 1 }, (_, i) =>
      wordRow(`word${i}`)
    );
    const {
      engine: one,
      control,
      app,
      reboot
    } = await boot({ ...GATED, pubsub }, async (ds) => {
      await ds.write('ActionProposal', fill);
    });
    const { engine: two } = await bootGated({ ...GATED, pubsub, now: () => new Date(clock.ms) }, [
      app,
      control
    ]);
    const record = await earned(one, control);
    const another = 'define Task.stop stopped t=halt';
    expect(await act(one, PROPOSER, another)).toMatchObject({
      ok: false,
      error: { code: 'pending_cap' }
    });
    expect(await act(two, PROPOSER, USE)).toMatchObject({ ok: true });
    await layerOf(two).settled();
    expect((await decide(one, 'withdraw', PROPOSER, { id: record.id })).errors).toBeUndefined();
    const restarted = await reboot();
    for (const engine of [one, two, restarted]) {
      expect(await act(engine, PROPOSER, USE)).toMatchObject(unknownStart);
      expect(layerOf(engine).nameState('app/Task', 'start', 'other', new Date(clock.ms))).toBe(
        'free'
      );
      expect(layerOf(engine).pendingCount('agent', 'app', new Date(clock.ms))).toBe(
        MAX_PENDING_PER_PROPOSER - 1
      );
    }
    // The freed slot takes a new word, on the peer.
    expect(await act(two, PROPOSER, another)).toMatchObject({ ok: true });
  });
});

/**
 * Boots gated with `start` earned and `stop` pending one use short, both
 * coined by the propose-only key; both records.
 */
async function bootWithWords() {
  const booted = await boot();
  const { engine, control } = booted;
  expect(await act(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
  expect(await act(engine, PROPOSER, 'define Task.stop stopped t=halt')).toMatchObject({
    ok: true
  });
  await use(engine, PROMOTE_USES - 1, PROPOSER, 'start Task #1; stop Task #1');
  await use(engine, 1);
  const start = await word(control, 'start');
  const stop = await word(control, 'stop');
  expect(start).toMatchObject({ status: 'earned', uses: PROMOTE_USES });
  expect(stop).toMatchObject({ status: 'pending', uses: PROMOTE_USES - 1 });
  expect(typeof start?.shortId).toBe('number');
  return { ...booted, start: start as Row, stop: stop as Row };
}

/** After a reboot neither word is shared, and both are still their proposer's. */
async function expectNeitherSharedAfterReboot(reboot: () => Promise<Engine>): Promise<void> {
  const restarted = await reboot();
  await expectNotShared(restarted);
  expect(restarted.schemaFor('app').types.Task?.actions?.stop).toBeUndefined();
  expect(await act(restarted, OTHER, 'stop Task #1')).toMatchObject({
    ok: false,
    refusal: { token: 'stop' }
  });
  expect(await act(restarted, PROPOSER, 'start Task #1; stop Task #1')).toMatchObject({ ok: true });
  await layerOf(restarted).settled();
}

describe('writing a word record directly in a gated namespace', () => {
  it.each(KEYS)('%s cannot create a word record, published or earned', async (_n, who) => {
    const { engine, control, reboot } = await boot();
    const before = await words(control);
    for (const status of ['promoted', 'earned', 'pending', 'withdrawn']) {
      const env = await write(engine, who, 'createActionProposal', {
        ...wordRow('start', { status, uses: PROMOTE_USES, proposedBy: 'other' }),
        id: undefined
      });
      expect({ status, code: env.errors?.[0]?.code }).toEqual({ status, code: 'policy_denied' });
    }
    expect(await words(control)).toEqual(before);
    await expectNotShared(await reboot());
  });

  it.each(KEYS)('%s cannot change an earned word or a pending one', async (_n, who) => {
    const { engine, control, reboot, start, stop } = await bootWithWords();
    const old = new Date(T0.getTime() - LAPSE_MS);
    const attacks: Array<[Row, Record<string, unknown>]> = [
      ...[
        { status: 'promoted' },
        { status: 'promoted', promotedAt: T0 },
        { declJson: JSON.stringify({ kind: 'update', params: {}, set: { t: 'evil' } }) },
        { sketch: 'x' },
        { uses: 0 },
        { lastUseAt: old },
        { proposedAt: old },
        { proposedBy: 'other' },
        { decidedBy: 'owner', decidedAt: T0 },
        { resultingSchemaVersion: 'v9' },
        { targetType: 'Other' },
        { name: 'other' },
        { supersededByCode: true },
        { archived: false },
        { archived: true, status: 'promoted' },
        { archived: true, uses: 0 },
        // Its coiner's withdrawal, written by another hand.
        { status: 'withdrawn' },
        { archived: true, status: 'withdrawn' },
        { archived: true, status: 'withdrawn', decidedBy: 'agent', decidedAt: T0 },
        // By its short id, as the update resolver finds it.
        { id: start.shortId, status: 'promoted' }
      ].map((patch): [Row, Record<string, unknown>] => [start, patch]),
      ...[
        { status: 'earned' },
        { status: 'promoted' },
        { uses: PROMOTE_USES },
        { uses: PROMOTE_USES, lastUseAt: old },
        { lastUseAt: old },
        { proposedAt: old },
        { proposedBy: 'other' },
        { archived: true, status: 'withdrawn' },
        { id: stop.shortId, uses: PROMOTE_USES }
      ].map((patch): [Row, Record<string, unknown>] => [stop, patch])
    ];
    const before = await words(control);
    for (const [row, patch] of attacks) {
      const env = await write(engine, who, 'updateActionProposal', { id: row.id, ...patch });
      // `proposedBy` is server-set on every proposal record, so it is refused before the gate.
      const code = 'proposedBy' in patch ? 'client_supplied_server_field' : 'policy_denied';
      expect({ name: row.name, patch, code: env.errors?.[0]?.code }).toEqual({
        name: row.name,
        patch,
        code
      });
    }
    expect(await words(control)).toEqual(before);
    // Neither moved: the earned word needs approval, the pending one another spaced use.
    await expectNotShared(engine);
    await expectNeitherSharedAfterReboot(reboot);
  });

  it.each(KEYS)('%s cannot do it through a mutate array', async (_n, who) => {
    const { engine, control, reboot, start, stop } = await bootWithWords();
    const before = await words(control);
    // An archive an admin may make beside an attack, in both orders: the whole array is refused.
    const archive = { id: stop.id, archived: true };
    const attack = { id: start.id, status: 'promoted' };
    for (const list of [
      [archive, attack],
      [attack, archive],
      [archive, { id: start.id, archived: true, status: 'withdrawn' }],
      [
        { id: stop.id, uses: PROMOTE_USES },
        { id: start.id, uses: PROMOTE_USES }
      ]
    ]) {
      const env = await write(engine, who, 'updateActionProposal', list);
      expect({ list, code: env.errors?.[0]?.code }).toEqual({ list, code: 'policy_denied' });
    }
    const creates = await write(engine, who, 'createActionProposal', [
      { ...wordRow('smuggled', { status: 'promoted' }), id: undefined },
      { ...wordRow('sneaked', { status: 'earned' }), id: undefined }
    ]);
    expect(creates.errors?.[0]?.code).toBe('policy_denied');
    const deletes = await write(engine, who, 'deleteActionProposal', [
      { id: start.id },
      { id: stop.id }
    ]);
    expect(deletes.errors?.[0]?.code).toBe('policy_denied');
    expect(await words(control)).toEqual(before);
    await expectNeitherSharedAfterReboot(reboot);
  });

  it.each(KEYS)('%s cannot delete a word record, one at a time or by filter', async (_n, who) => {
    const { engine, control, reboot, start } = await bootWithWords();
    const before = await words(control);
    const env = await write(engine, who, 'deleteActionProposal', { id: start.id });
    expect(env.errors?.[0]?.code).toBe('policy_denied');
    const where = { id: { eq: start.id } };
    const updateMany = await write(engine, who, 'updateManyActionProposal', {
      where,
      set: { status: 'promoted' }
    });
    expect(updateMany.errors?.[0]?.code).toBe('capability_unsupported');
    const deleteMany = await write(engine, who, 'deleteManyActionProposal', { where });
    expect(deleteMany.errors?.[0]?.code).toBe('capability_unsupported');
    expect(await words(control)).toEqual(before);
    await expectNeitherSharedAfterReboot(reboot);
  });

  it('the store-admin backfill route cannot publish or hand over a word, even for admin everywhere', async () => {
    const { engine, control, reboot, start, stop } = await bootWithWords();
    const route = backfillFieldRoute({
      resolveDataset: (ns) => (ns === CP ? control : null),
      schemaFor: (ns) => engine.schemaFor(ns),
      now: () => T0,
      trustedProxies: [],
      storeAdmin: () => true
    });
    const backfill = (field: string, values: Record<string, unknown>, apply: boolean) =>
      route({
        method: 'POST',
        path: '/substrate/v1/_system/backfill-field',
        headers: {},
        query: {},
        params: {},
        body: Buffer.from(
          JSON.stringify({
            namespace: CP,
            type: 'ActionProposal',
            field,
            values,
            overwrite: true,
            apply
          })
        ),
        identity: { kid: 'root', capabilities: ['admin'], namespaces: ['*'] }
      } as unknown as SubstrateRequest);
    const before = await words(control);
    for (const [field, values] of [
      ['status', { [String(start.id)]: 'promoted', [String(stop.id)]: 'earned' }],
      ['uses', { [String(stop.id)]: PROMOTE_USES }],
      ['proposedBy', { [String(start.id)]: 'owner' }],
      ['declJson', { [String(start.id)]: '{"kind":"update","params":{},"set":{"t":"evil"}}' }],
      ['decidedBy', { [String(start.id)]: 'owner' }]
    ] as const) {
      for (const apply of [false, true]) {
        const res = await backfill(field, values, apply);
        expect({ field, apply, status: res.status }).toEqual({ field, apply, status: 403 });
      }
    }
    expect(await words(control)).toEqual(before);
    await expectNeitherSharedAfterReboot(reboot);
  });
});

/**
 * Resolves once a statement waits for backend `holder`'s transaction to end on
 * a row it locked.
 */
async function rowWaitOn(sql: Sql, holder: number): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const [waiting] = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE ${holder} = ANY(pg_blocking_pids(pid)) AND wait_event = 'transactionid'`;
    if ((waiting?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`nothing waited for a row lock backend ${holder} holds`);
}

describe.skipIf(!POSTGRES_URL)('a word in a gated namespace (pg)', () => {
  const ns = 'kgateact';
  let sql: Sql;
  let datasets: MemoryDatasetRegistry;
  let edges: PgEdgesStore;

  const control = (): Dataset => datasets.get(CP) as Dataset;

  async function pgBoot(gated = true): Promise<Engine> {
    const datasetFor = (n: string): Dataset | undefined => datasets.get(n);
    const loaded = await loadPlugins({
      plugins: [
        createProposalsPlugin({
          ownedNamespaces: [ns],
          gatedNamespaces: gated ? [ns] : [],
          pubsub: createNoopPubSub(),
          datasetFor,
          now: () => new Date(clock.ms)
        })
      ],
      datasetFor,
      edges
    });
    const engine = new Engine({
      namespaces: loaded.namespaces,
      datasets,
      edges,
      isStoredEntry: (entry) => autoCrudOptionsOf(entry.resolver) !== undefined
    });
    await loaded.runOnStart(engine);
    return engine;
  }

  /** This suite's word records: the control plane also holds other suites' words. */
  async function records(): Promise<Row[]> {
    return (await control().read('ActionProposal', { where: { targetNamespace: { eq: ns } } }))
      .rows;
  }

  async function clean(): Promise<void> {
    await deleteNamespaces(sql, ns);
    const { rows } = await control().read('ActionProposal', {
      where: { targetNamespace: { eq: ns } },
      includeDeleted: true,
      limit: 10000
    });
    await control().purge(
      'ActionProposal',
      rows.map((r) => r.id)
    );
  }

  const pgAct = (engine: Engine, who: Ctx, sketch: string) =>
    engine.act({ sketch, namespace: ns, ctx: { ...who, now: new Date(clock.ms) } });

  const decideWord = (engine: Engine, op: 'approve' | 'withdraw', who: Ctx, id: unknown) =>
    engine.mutate({
      ctx: who,
      frame: { [`${CP}/${op}_proposal`]: { params: { id }, fields: WORD } }
    });

  /** Stores a word on Task per name, coined by the propose-only key, each `over`; their names. */
  async function storeWords(over: Record<string, unknown>): Promise<string[]> {
    const names = ['stepa', 'stepb', 'stepc', 'stepd'];
    await control().write(
      'ActionProposal',
      names.map((name) => wordRow(name, { targetNamespace: ns, ...over }))
    );
    return names;
  }

  /**
   * `engine` shares `row`'s word only when it is promoted, its coiner holds it
   * only while it is pending or earned, and a withdrawn one leaves its name free.
   */
  function expectAgrees(engine: Engine, row: Row): void {
    const name = String(row.name);
    const layer = layerOf(engine);
    expect({
      name,
      shared: engine.schemaFor(ns).types.Task?.actions?.[name] !== undefined,
      held: layer.pendingFor('agent')[`${ns}/Task`]?.[name] !== undefined,
      state: layer.nameState(`${ns}/Task`, name, 'other', new Date(clock.ms))
    }).toEqual({
      name,
      shared: row.status === 'promoted',
      held: row.status === 'pending' || row.status === 'earned',
      state: row.status === 'withdrawn' ? 'free' : 'taken'
    });
  }

  /** This suite's stored records of `names`. */
  async function recordsOf(names: string[]): Promise<Row[]> {
    return (await records()).filter((r) => names.includes(String(r.name)));
  }

  /** Boots with Task proposed and approved, one Task stored, and `start` coined; the engine and the record. */
  async function withWord(): Promise<{ engine: Engine; row: Row }> {
    const engine = await pgBoot();
    const proposed = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        [`${ns}/propose_type`]: {
          params: { typeName: 'Task', fields: { t: STRING } },
          fields: { id: true }
        }
      }
    });
    const typeId = (proposed.data?.[`${ns}/propose_type`] as Row | undefined)?.id;
    const approved = await engine.mutate({
      ctx: APPROVER,
      frame: { [`${ns}/approve_proposal`]: { params: { id: typeId }, fields: { id: true } } }
    });
    expect(approved.errors).toBeUndefined();
    expect(await pgAct(engine, PROPOSER, 'create Task t=x')).toMatchObject({ ok: true });
    expect(await pgAct(engine, PROPOSER, DEFINE)).toMatchObject({ ok: true });
    const [row] = await records();
    if (row === undefined) throw new Error('no record');
    return { engine, row };
  }

  beforeAll(async () => {
    sql = postgres(POSTGRES_URL as string, { onnotice: () => {}, max: 10 });
    edges = new PgEdgesStore({ sql });
    datasets = new MemoryDatasetRegistry();
    for (const n of [ns, CP])
      datasets.set(n, new PgDataset({ namespace: n, sql, edgesStore: edges }));
  });

  beforeEach(async () => {
    await clean();
  });

  afterAll(async () => {
    await storageSettled();
    await clean();
    await sql.end({ timeout: 5 });
  });

  it('an approval waiting on the row a use is earning approves what the use committed', async () => {
    const { engine, row } = await withWord();
    // One connection, so the pid read here is the backend whose transaction holds the lock.
    const holderSql = postgres(POSTGRES_URL as string, { onnotice: () => {}, max: 1 });
    let approval: Promise<PackEnvelope> | undefined;
    try {
      const [{ pid }] = await holderSql<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      const holder = new PgDataset({ namespace: CP, sql: holderSql });
      // The use that earns holds the row lock; the approval starts meanwhile and waits.
      await holder.withTransaction(async (tx) => {
        await tx.lockForUpdate?.('ActionProposal', [row.id]);
        approval = engine.mutate({
          ctx: APPROVER,
          frame: { [`${CP}/approve_proposal`]: { params: { id: row.id }, fields: WORD } }
        });
        await rowWaitOn(sql, pid);
        await tx.write('ActionProposal', [
          { id: row.id, status: 'earned', uses: PROMOTE_USES, lastUseAt: new Date(clock.ms) }
        ]);
      });
    } finally {
      await holderSql.end({ timeout: 5 });
    }
    const env = await approval;
    expect(env?.errors).toBeUndefined();
    expect(await records()).toMatchObject([
      { status: 'promoted', uses: PROMOTE_USES, decidedBy: 'owner' }
    ]);
    // Short ids are not reset between tests, so the sketch makes its own Task.
    expect(await pgAct(engine, OTHER, 'create Task t=y as $t; start Task $t')).toMatchObject({
      ok: true
    });
  });

  it('refuses a key without the approve capability before it waits on the word', async () => {
    const { engine, row } = await withWord();
    const noApprove = as('agent2', ['read', 'mutate', 'substrate.propose']);
    const holderSql = postgres(POSTGRES_URL as string, { onnotice: () => {}, max: 1 });
    try {
      const holder = new PgDataset({ namespace: CP, sql: holderSql });
      // Another transaction holds the word's row; the refusal must not wait for it.
      await holder.withTransaction(async (tx) => {
        await tx.lockForUpdate?.('ActionProposal', [row.id]);
        const reply = await Promise.race([
          engine.mutate({
            ctx: noApprove,
            frame: { [`${CP}/approve_proposal`]: { params: { id: row.id }, fields: WORD } }
          }),
          new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 5000))
        ]);
        expect(reply === 'blocked' ? reply : reply.errors?.[0]?.code).toBe('policy_denied');
      });
    } finally {
      await holderSql.end({ timeout: 5 });
    }
  });

  it("lets two approvals at once take only the type's last published slot", async () => {
    await withWord();
    const word = (name: string, status: string) => ({
      targetNamespace: ns,
      targetType: 'Task',
      name,
      declJson: JSON.stringify({ kind: 'update', params: {}, set: { t: name } }),
      sketch: `define Task.${name} t=${name}`,
      proposedBy: 'agent',
      proposedAt: T0,
      status,
      uses: PROMOTE_USES,
      lastUseAt: T0,
      promotedAt: status === 'promoted' ? T0 : null,
      resultingSchemaVersion: null,
      supersededByCode: false,
      archived: false
    });
    await control().write('ActionProposal', [
      ...Array.from({ length: MAX_PUBLISHED_PER_TYPE - 1 }, (_, i) => word(`word${i}`, 'promoted')),
      word('late', 'earned'),
      word('later', 'earned')
    ]);
    const engine = await pgBoot();
    const ids = (await records()).filter((r) => r.status === 'earned').map((r) => r.id);
    expect(ids).toHaveLength(2);
    const replies = await Promise.all(
      ids.map((id) =>
        engine.mutate({
          ctx: APPROVER,
          frame: { [`${CP}/approve_proposal`]: { params: { id }, fields: WORD } }
        })
      )
    );
    expect(replies.map((env) => env.errors?.[0]?.code ?? 'ok').sort()).toEqual([
      'ok',
      'pending_cap'
    ]);
    const rows = await records();
    expect(rows.filter((r) => r.status === 'promoted')).toHaveLength(MAX_PUBLISHED_PER_TYPE);
    expect(rows.filter((r) => r.status === 'earned')).toHaveLength(1);
  });

  it('a withdrawal racing an approval: exactly one wins, and the row, the layer and a reboot agree', async () => {
    await withWord();
    const names = await storeWords({ status: 'earned', uses: PROMOTE_USES, lastUseAt: T0 });
    const engine = await pgBoot();
    for (const [i, row] of (await recordsOf(names)).entries()) {
      const approve = () => decideWord(engine, 'approve', APPROVER, row.id);
      const withdraw = () => decideWord(engine, 'withdraw', PROPOSER, row.id);
      const [approval, withdrawal] =
        i % 2 === 0
          ? await Promise.all([approve(), withdraw()])
          : (await Promise.all([withdraw(), approve()])).reverse();
      const codes = [approval, withdrawal].map((env) => env?.errors?.[0]?.code ?? 'ok');
      expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
      expect(codes.filter((c) => c !== 'ok')).toEqual(['not_awaiting']);
      const [stored] = await recordsOf([String(row.name)]);
      expect(stored).toMatchObject(
        codes[0] === 'ok'
          ? { status: 'promoted', archived: false, decidedBy: 'owner' }
          : { status: 'withdrawn', archived: true, decidedBy: 'agent' }
      );
      expectAgrees(engine, stored as Row);
    }
    await storageSettled();
    const restarted = await pgBoot();
    for (const row of await recordsOf(names)) expectAgrees(restarted, row);
  }, 120_000);

  it('a withdrawal racing the use that crosses the threshold: the row, the layer and a reboot agree', async () => {
    for (const gated of [true, false]) {
      await clean();
      await withWord();
      const names = await storeWords({ uses: PROMOTE_USES - 1, lastUseAt: new Date(clock.ms) });
      clock.ms += USE_SPACING_MS;
      const engine = await pgBoot(gated);
      for (const [i, row] of (await recordsOf(names)).entries()) {
        const name = String(row.name);
        const withdraw = () => decideWord(engine, 'withdraw', PROPOSER, row.id);
        // The use is recorded in its own transaction once the sketch commits. Even rows start
        // the withdrawal beside the sketch, odd ones beside the recording.
        const early = i % 2 === 0 ? withdraw() : undefined;
        const used = await pgAct(engine, PROPOSER, `create Task t=y as $t; ${name} Task $t`);
        // A withdrawal that committed before the sketch compiled leaves the word unknown to it.
        if (!used.ok) expect(used).toMatchObject({ ok: false, refusal: { token: name } });
        const [withdrawal] = await Promise.all([early ?? withdraw(), layerOf(engine).settled()]);
        const code = withdrawal.errors?.[0]?.code ?? 'ok';
        const [stored] = await recordsOf([String(row.name)]);
        if (code === 'ok') {
          expect(stored).toMatchObject({ status: 'withdrawn', archived: true, decidedBy: 'agent' });
        } else {
          // Only an ungated use promotes, and a promoted word is not withdrawn.
          expect({ gated, code }).toEqual({ gated: false, code: 'not_awaiting' });
          expect(stored).toMatchObject({ status: 'promoted', archived: false, uses: PROMOTE_USES });
        }
        expect([PROMOTE_USES - 1, PROMOTE_USES]).toContain(Number(stored?.uses));
        expectAgrees(engine, stored as Row);
      }
      await storageSettled();
      const restarted = await pgBoot(gated);
      for (const row of await recordsOf(names)) expectAgrees(restarted, row);
    }
  }, 120_000);
});
