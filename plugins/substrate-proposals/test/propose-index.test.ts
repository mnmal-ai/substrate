/**
 * `propose_index`: the signed approval of an index recommendation, or a direct
 * index change, under `substrate.index`. `add` and `orderedBy` change a
 * proposed type's stored declaration, which boot replays; `remove` drops only
 * an engine-owned, non-unique index the engine no longer wants; recommendation
 * rows are re-checked, never trusted.
 */

import { randomUUID } from 'node:crypto';
import { Engine, loadPlugins, MemoryEdgesStore } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import {
  desiredIndexKeys,
  detectLayout,
  PgDataset,
  PgEdgesStore,
  typeIndexesOf
} from '@mnmal-ai/substrate-dataset-pg';
import { isReservedAutoCrudField } from '@mnmal-ai/substrate-sdk';
import type {
  Dataset,
  FieldDef,
  IndexDecl,
  IndexPlan,
  NamespaceTypeDef,
  PackEnvelope,
  RequestContext,
  Row
} from '@mnmal-ai/substrate-types';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createNoopPubSub,
  createProposalsPlugin,
  type PubSub,
  storageSettled
} from '../src/index.js';
import { relationOf } from './_layout.js';

const T0 = new Date('2026-10-25T00:00:00Z');

function ctx(capabilities: string[]): Partial<RequestContext> {
  return {
    identity: { id: 'reviewer', tokenId: 'reviewer', grants: { '*': capabilities } },
    now: T0,
    headers: {},
    meta: {}
  };
}
const PROPOSER = ctx(['read', 'mutate', 'substrate.propose']);
const REVIEWER = ctx(['read', 'mutate', 'substrate.index']);

/** A booted engine over `datasets`, with the proposals plugin owning `owned`. */
async function boot(datasets: MemoryDatasetRegistry, owned: string, pubsub = createNoopPubSub()) {
  const datasetFor = (ns: string): Dataset | undefined => datasets.get(ns);
  const plugin = createProposalsPlugin({
    ownedNamespaces: [owned],
    pubsub,
    datasetFor
  });
  const edges = new MemoryEdgesStore({ now: () => T0 });
  const loaded = await loadPlugins({ plugins: [plugin], datasetFor, edges });
  const engine = new Engine({ namespaces: loaded.namespaces, datasets, edges });
  await loaded.runOnStart(engine);
  return engine;
}

function proposeIndex(engine: Engine, params: Record<string, unknown>, as = REVIEWER) {
  return engine.mutate({
    frame: {
      '_system_proposals/propose_index': {
        params: { reason: 'test', ...params },
        fields: { id: true, action: true, indexName: true }
      }
    },
    ctx: as
  });
}

const code = (env: PackEnvelope): string | undefined => env.errors?.[0]?.code;

function recommendation(over: Record<string, unknown>): Row {
  const id = randomUUID();
  return {
    id,
    recKey: id,
    action: 'add',
    shape: '',
    declarationJson: '{}',
    evidenceJson: '{}',
    estimatedWriteCost: 'low',
    state: 'open',
    indexName: null,
    ...over
  };
}

async function recState(system: Dataset, id: unknown): Promise<unknown> {
  return (await system.read('IndexRecommendation', { id: id as string })).rows[0]?.state;
}

describe('propose_index (memory)', () => {
  const NS = 'shop';

  /** The read shape `brand eq` on Sneaker, as the advisor keys it. */
  const BRAND_EQ = JSON.stringify([NS, 'Sneaker', ['brand eq'], []]);

  async function setup(
    home: Dataset = new MemoryDataset({ namespace: NS }),
    sys: Dataset = new MemoryDataset({ namespace: '_system' })
  ) {
    const datasets = new MemoryDatasetRegistry();
    datasets.set('_system_proposals', new MemoryDataset({ namespace: '_system_proposals' }));
    datasets.set('_system', sys);
    datasets.set(NS, home);
    const engine = await boot(datasets, NS);
    const env = await engine.mutate({
      frame: {
        [`${NS}/propose_type`]: {
          params: {
            typeName: 'Sneaker',
            fields: {
              brand: { kind: 'scalar', type: 'string' },
              size: { kind: 'scalar', type: 'number' }
            },
            proposedReason: 'collection'
          },
          fields: { id: true }
        }
      },
      ctx: PROPOSER
    });
    expect(env.errors ?? []).toEqual([]);
    const system = datasets.get('_system') as Dataset;
    return { datasets, engine, system };
  }

  const sneaker = (engine: Engine) => engine.registryFor(NS)?.get('Sneaker');

  it('adds a declared index to a proposed type and replays it on boot', async () => {
    const { datasets, engine } = await setup();
    // A field proposed later, and a metadata column: both may be keys.
    const field = await engine.mutate({
      frame: {
        [`${NS}/propose_field`]: {
          params: {
            targetType: 'Sneaker',
            fieldName: 'colour',
            fieldSpec: { kind: 'scalar', type: 'string' },
            proposedReason: 'r'
          },
          fields: { id: true }
        }
      },
      ctx: PROPOSER
    });
    expect(field.errors ?? []).toEqual([]);
    const decl: IndexDecl = { fields: ['colour', { field: 'createdAt', dir: 'desc' }] };
    const added = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      declaration: decl
    });
    expect(added.errors ?? []).toEqual([]);
    const ordered = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'orderedBy',
      orderedBy: { size: 'desc' }
    });
    expect(ordered.errors ?? []).toEqual([]);
    expect(sneaker(engine)?.indexes).toEqual([decl]);
    expect(sneaker(engine)?.orderedBy).toEqual({ size: 'desc' });
    // The field proposal's reinstall keeps them.
    expect(sneaker(engine)?.fields.colour).toBeDefined();

    // A fresh engine over the same rows replays the type, its field, then its indexes.
    const again = await boot(datasets, NS);
    expect(sneaker(again)?.indexes).toEqual([decl]);
    expect(sneaker(again)?.orderedBy).toEqual({ size: 'desc' });
    expect(again.schemaFor(NS).types.Sneaker?.orderedBy).toEqual({ size: 'desc' });
    await storageSettled();
  });

  it('stores and audits nothing over a proposal changed while it ran, and audits a store once', async () => {
    const changes: Record<string, Record<string, unknown>> = {
      archived: { archived: true },
      // Drops `size`, the field the order names.
      'spec rewritten': {
        fieldsJson: JSON.stringify({ brand: { kind: 'scalar', type: 'string' } })
      }
    };
    const where = { typeName: { eq: 'Sneaker' } };
    for (const [label, change] of Object.entries(changes)) {
      const home = new MemoryDataset({ namespace: NS });
      const read = home.read.bind(home);
      const withTransaction = home.withTransaction.bind(home);
      let changeBeforeStore = false;
      // propose_index has read the live row; this change commits before the
      // transaction its store runs in begins.
      home.withTransaction = async <T>(fn: (tx: Dataset) => Promise<T>): Promise<T> => {
        if (changeBeforeStore) {
          changeBeforeStore = false;
          const [live] = (await read('TypeProposal', { where })).rows;
          await home.conditionalUpdate('TypeProposal', live?.id as string, {}, change);
        }
        return withTransaction(fn);
      };
      const { engine, system } = await setup(home);
      const audits = async (): Promise<number> =>
        (await system.read('AuditEvent', { where: { targetKid: { eq: `${NS}/Sneaker` } } })).rows
          .length;
      // A copy: memory hands back its stored row, which the change rewrites in place.
      const original = { ...(await read('TypeProposal', { where })).rows[0] };
      const order = {
        namespace: NS,
        type: 'Sneaker',
        action: 'orderedBy',
        orderedBy: { size: 'desc' }
      };
      changeBeforeStore = true;
      expect(code(await proposeIndex(engine, order)), label).toBe('proposal_changed');
      const [changed] = (await read('TypeProposal', { where })).rows;
      expect(changed, label).toMatchObject(change);
      expect(changed?.orderedByJson ?? null, label).toBeNull();
      expect(sneaker(engine)?.orderedBy, label).toBeUndefined();
      expect(await audits(), label).toBe(0);

      // Once the row is the definition it was, the same call stores and audits once.
      await home.conditionalUpdate(
        'TypeProposal',
        original.id as string,
        {},
        {
          archived: false,
          fieldsJson: original.fieldsJson
        }
      );
      expect((await proposeIndex(engine, order)).errors ?? [], label).toEqual([]);
      const [stored] = (await read('TypeProposal', { where })).rows;
      expect(stored?.orderedByJson, label).toBe(JSON.stringify({ size: 'desc' }));
      expect(await audits(), label).toBe(1);
    }
  });

  it('refuses a batch of propose_index calls, which share one transaction', async () => {
    const { engine } = await setup();
    const add = (field: string) => ({
      params: {
        namespace: NS,
        type: 'Sneaker',
        action: 'add',
        declaration: { fields: [field] },
        reason: 'test'
      },
      fields: { id: true }
    });
    const env = await engine.mutate({
      frame: { '_system_proposals/propose_index': [add('brand'), add('size')] },
      ctx: REVIEWER
    });
    expect(env.errors?.map((e) => e.code)).toContain('propose_index_not_alone');
    expect(sneaker(engine)?.indexes).toBeUndefined();
  });

  it("applies a peer's index change when notified", async () => {
    const handlers = new Map<string, Array<(p: string) => void | Promise<void>>>();
    const loopback: PubSub = {
      listen: async (channel, handler) => {
        handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
      },
      notify: async (channel, payload) => {
        for (const h of handlers.get(channel) ?? []) await h(payload);
      }
    };
    const { datasets, engine } = await setup();
    const peer = await boot(datasets, NS, loopback);
    const env = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      declaration: { fields: ['brand'] }
    });
    expect(env.errors ?? []).toEqual([]);
    // `engine` was booted with a no-op transport; tell the peer as pg NOTIFY would.
    const [row] = (await (datasets.get(NS) as Dataset).read('TypeProposal', {})).rows;
    await loopback.notify(`_substrate_proposals_${NS}`, String(row?.id));
    expect(sneaker(peer)?.indexes).toEqual([{ fields: ['brand'] }]);
    await storageSettled();
  });

  it('refuses add on a code-defined type', async () => {
    const { engine } = await setup();
    for (const [ns, type] of [
      ['_system', 'AuditEvent'],
      [NS, 'TypeProposal']
    ] as const) {
      const env = await proposeIndex(engine, {
        namespace: ns,
        type,
        action: 'add',
        declaration: { fields: ['kind'] }
      });
      expect(code(env)).toBe('index_on_code_defined_type');
      expect(env.errors?.[0]?.message).toContain(`'${ns}'`);
    }
    const order = await proposeIndex(engine, {
      namespace: '_system',
      type: 'AuditEvent',
      action: 'orderedBy',
      orderedBy: { createdAt: 'desc' }
    });
    expect(code(order)).toBe('index_on_code_defined_type');
  });

  it('refuses a unique or named declaration, and an invalid one', async () => {
    const { engine } = await setup();
    for (const declaration of [
      { fields: ['brand'], unique: true },
      { fields: ['brand'], name: 'adopt_me' },
      { fields: ['nope'] }
    ]) {
      const env = await proposeIndex(engine, {
        namespace: NS,
        type: 'Sneaker',
        action: 'add',
        declaration
      });
      expect(code(env)).toBe('invalid_params');
    }
    expect(sneaker(engine)?.indexes).toBeUndefined();
  });

  it('refuses a reason that is too long or holds an escape sequence', async () => {
    const { engine } = await setup();
    for (const reason of ['x'.repeat(2001), 'faster reads\u001b[2K']) {
      const env = await proposeIndex(engine, {
        namespace: NS,
        type: 'Sneaker',
        action: 'add',
        declaration: { fields: ['brand'] },
        reason
      });
      expect(code(env)).toBe('invalid_params');
      expect(env.errors?.[0]?.message).toContain("'reason'");
    }
    expect(sneaker(engine)?.indexes).toBeUndefined();
  });

  it('requires substrate.index, not substrate.propose', async () => {
    const { datasets, engine } = await setup();
    const env = await proposeIndex(
      engine,
      { namespace: NS, type: 'Sneaker', action: 'add', declaration: { fields: ['brand'] } },
      PROPOSER
    );
    expect(code(env)).toBe('policy_denied');
    // Nor can the propose capability write a stored declaration directly.
    const direct = await engine.mutate({
      frame: {
        [`${NS}/updateTypeProposal`]: {
          params: { id: 'any', indexesJson: '[{"fields":["brand"]}]' },
          fields: { id: true }
        }
      },
      ctx: PROPOSER
    });
    expect(code(direct)).toBe('policy_denied');
    // Clearing them is a change too: an explicit null is gated like a value.
    const [row] = (await (datasets.get(NS) as Dataset).read('TypeProposal', {})).rows;
    for (const cleared of [{ indexesJson: null }, { orderedByJson: null }]) {
      const nulled = await engine.mutate({
        frame: {
          [`${NS}/updateTypeProposal`]: {
            params: { id: row?.id, ...cleared },
            fields: { id: true }
          }
        },
        ctx: PROPOSER
      });
      expect(code(nulled)).toBe('policy_denied');
    }
    // The grant must cover the target namespace, not only some other one.
    const elsewhere = await proposeIndex(
      engine,
      { namespace: NS, type: 'Sneaker', action: 'add', declaration: { fields: ['brand'] } },
      {
        ...REVIEWER,
        identity: {
          id: 'r',
          tokenId: 'r',
          grants: { _system_proposals: ['read', 'mutate', 'substrate.index'] }
        }
      }
    );
    expect(code(elsewhere)).toBe('policy_denied');
    expect(sneaker(engine)?.indexes).toBeUndefined();
  });

  it('marks the referenced recommendation accepted', async () => {
    const { engine, system } = await setup();
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      shape: BRAND_EQ,
      declarationJson: JSON.stringify({ fields: ['brand'] })
    });
    await system.write('IndexRecommendation', [rec]);
    const env = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      recommendationId: rec.id
    });
    expect(env.errors ?? []).toEqual([]);
    expect(await recState(system, rec.id)).toBe('accepted');
    // Closed by a conditional update, by the caller, never a whole-row write-back.
    const [closedRow] = (await system.read('IndexRecommendation', { id: rec.id as string })).rows;
    expect(closedRow?.evidenceJson).toBe('{}');
    expect(sneaker(engine)?.indexes).toEqual([{ fields: ['brand'] }]);
    const [audit] = (await system.read('AuditEvent', {})).rows;
    expect(audit).toMatchObject({ kind: 'index_proposed', actorKid: 'reviewer' });
    expect(audit?.details).toMatchObject({ action: 'add', recommendationId: rec.id });

    // Accepted is closed.
    const again = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      recommendationId: rec.id
    });
    expect(code(again)).toBe('recommendation_closed');
  });

  it('supersedes an add recommendation whose shape is now served, or unreadable', async () => {
    // A store whose plan already serves `brand eq`, as an index added since would.
    class Served extends MemoryDataset {
      async indexPlan(): Promise<IndexPlan> {
        return { indexes: [{ name: 'brand_idx', keys: [['brand', 'asc']], unique: false }] };
      }
    }
    for (const [home, shape] of [
      [new Served({ namespace: NS }), BRAND_EQ],
      [new MemoryDataset({ namespace: NS }), 'not a shape']
    ] as const) {
      const { engine, system } = await setup(home);
      const rec = recommendation({
        namespace: NS,
        type: 'Sneaker',
        shape,
        declarationJson: JSON.stringify({ fields: ['brand'] })
      });
      await system.write('IndexRecommendation', [rec]);
      const env = await proposeIndex(engine, {
        namespace: NS,
        type: 'Sneaker',
        action: 'add',
        recommendationId: rec.id
      });
      expect(code(env)).toBe('recommendation_stale');
      expect(await recState(system, rec.id)).toBe('superseded');
      expect(sneaker(engine)?.indexes).toBeUndefined();
      expect((await system.read('AuditEvent', {})).rows).toEqual([]);
    }
  });

  it('a recommendation another writer closes first is refused before any effect', async () => {
    // Another writer dismisses the row between this call's read and its claim.
    class Racing extends MemoryDataset {
      raced = false;
      override async conditionalUpdate(
        ...a: Parameters<MemoryDataset['conditionalUpdate']>
      ): ReturnType<MemoryDataset['conditionalUpdate']> {
        if (!this.raced && a[0] === 'IndexRecommendation') {
          this.raced = true;
          await super.conditionalUpdate(a[0], a[1], { state: 'open' }, { state: 'dismissed' });
        }
        return super.conditionalUpdate(...a);
      }
    }
    const { datasets, engine, system } = await setup(
      undefined,
      new Racing({ namespace: '_system' })
    );
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      shape: BRAND_EQ,
      declarationJson: JSON.stringify({ fields: ['brand'] })
    });
    await system.write('IndexRecommendation', [rec]);
    const env = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      recommendationId: rec.id
    });
    expect(code(env)).toBe('recommendation_closed');
    expect(await recState(system, rec.id)).toBe('dismissed');
    expect(sneaker(engine)?.indexes).toBeUndefined();
    const [row] = (await (datasets.get(NS) as Dataset).read('TypeProposal', {})).rows;
    expect(row?.indexesJson ?? null).toBeNull();
    expect((await system.read('AuditEvent', {})).rows).toEqual([]);
  });

  it('a failed effect gives the claimed recommendation back', async () => {
    class Failing extends MemoryDataset {
      override async write(...a: Parameters<MemoryDataset['write']>) {
        if (a[0] === 'TypeProposal' && typeof a[1][0]?.indexesJson === 'string') {
          throw new Error('store unavailable');
        }
        return super.write(...a);
      }
    }
    const { engine, system } = await setup(new Failing({ namespace: NS }));
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      shape: BRAND_EQ,
      declarationJson: JSON.stringify({ fields: ['brand'] })
    });
    await system.write('IndexRecommendation', [rec]);
    // An unexpected error is not a frame error: the engine rethrows it.
    await expect(
      proposeIndex(engine, {
        namespace: NS,
        type: 'Sneaker',
        action: 'add',
        recommendationId: rec.id
      })
    ).rejects.toThrow('store unavailable');

    expect(await recState(system, rec.id)).toBe('open');
    expect(sneaker(engine)?.indexes).toBeUndefined();
  });

  it('a retry after a partial failure accepts once, with one audit event', async () => {
    const { datasets, engine, system } = await setup();
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      shape: BRAND_EQ,
      declarationJson: JSON.stringify({ fields: ['brand'] })
    });
    await system.write('IndexRecommendation', [rec]);
    // The first attempt stored the declaration and failed before closing the row.
    const home = datasets.get(NS) as Dataset;
    const [row] = (await home.read('TypeProposal', {})).rows;
    await home.write('TypeProposal', [{ ...row, indexesJson: '[{"fields":["brand"]}]' } as Row]);
    for (let i = 0; i < 2; i++) {
      await system.conditionalUpdate('IndexRecommendation', rec.id, {}, { state: 'open' });
      const env = await proposeIndex(engine, {
        namespace: NS,
        type: 'Sneaker',
        action: 'add',
        recommendationId: rec.id
      });
      expect(env.errors ?? []).toEqual([]);
      expect(await recState(system, rec.id)).toBe('accepted');
    }
    expect((await system.read('AuditEvent', {})).rows).toHaveLength(1);
  });

  it('cannot remove on the memory dataset, which builds no indexes', async () => {
    const { engine, system } = await setup();
    const add = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      declaration: { fields: ['brand'] }
    });
    expect(add.errors ?? []).toEqual([]);
    // Not even a proposed declaration is retracted: there is no index to name.
    const direct = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'remove',
      indexName: 'shop_sneaker_brand_0123abcd_idx'
    });
    expect(code(direct)).toBe('unknown_index');
    expect(sneaker(engine)?.indexes).toEqual([{ fields: ['brand'] }]);
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      action: 'remove',
      indexName: 'x'
    });
    await system.write('IndexRecommendation', [rec]);
    const viaRec = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'remove',
      recommendationId: rec.id
    });
    expect(code(viaRec)).toBe('recommendation_stale');
    expect(await recState(system, rec.id)).toBe('superseded');
  });

  it('dismisses a recommendation, which then stays closed', async () => {
    const { engine, system } = await setup();
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      action: 'remove',
      indexName: 'x'
    });
    await system.write('IndexRecommendation', [rec]);
    const env = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'dismiss',
      recommendationId: rec.id
    });
    expect(env.errors ?? []).toEqual([]);
    expect(await recState(system, rec.id)).toBe('dismissed');
    const again = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'dismiss',
      recommendationId: rec.id
    });
    expect(code(again)).toBe('recommendation_closed');
  });

  it('supersedes a recommendation whose declaration no longer validates', async () => {
    const { engine, system } = await setup();
    const rec = recommendation({
      namespace: NS,
      type: 'Sneaker',
      declarationJson: JSON.stringify({ fields: ['gone'] })
    });
    await system.write('IndexRecommendation', [rec]);
    const env = await proposeIndex(engine, {
      namespace: NS,
      type: 'Sneaker',
      action: 'add',
      recommendationId: rec.id
    });
    expect(code(env)).toBe('recommendation_stale');
    expect(await recState(system, rec.id)).toBe('superseded');
    expect(sneaker(engine)?.indexes).toBeUndefined();
  });

  it('refuses a superseded recommendation, and one for another type', async () => {
    const { engine, system } = await setup();
    const closed = recommendation({ namespace: NS, type: 'Sneaker', state: 'superseded' });
    const other = recommendation({ namespace: NS, type: 'Boot' });
    await system.write('IndexRecommendation', [closed, other]);
    const base = { namespace: NS, type: 'Sneaker', action: 'add' };
    expect(code(await proposeIndex(engine, { ...base, recommendationId: closed.id }))).toBe(
      'recommendation_closed'
    );
    expect(code(await proposeIndex(engine, { ...base, recommendationId: other.id }))).toBe(
      'invalid_params'
    );
    expect(code(await proposeIndex(engine, { ...base, recommendationId: 'missing' }))).toBe(
      'unknown_recommendation'
    );
  });
});

const POSTGRES_URL = process.env.POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)('propose_index (pg)', () => {
  const APP = 'kidxapp';
  const CODE = 'kidxcode';
  let sql: Sql;
  let engine: Engine;
  let system: Dataset;
  let codeDataset: PgDataset;
  /** The code-defined types' declarations, changed by the tests to retract an index. */
  const codeTypes = new Map<string, NamespaceTypeDef>();

  const ref = { kind: 'crossRef', ns: CODE, type: 'Maker', onDelete: 'set_null' } as const;
  const fields: Record<string, FieldDef> = {
    brand: { kind: 'scalar', type: 'string' },
    size: { kind: 'scalar', type: 'number' },
    maker: ref
  };

  beforeAll(async () => {
    sql = postgres(POSTGRES_URL as string, { onnotice: () => {} });
    if ((await detectLayout(sql)) !== 'tables') throw new Error('test schema is not migrated');
    const edges = new PgEdgesStore({ sql });
    const datasets = new MemoryDatasetRegistry();
    let live: Engine | undefined;
    // As the binary wires it: a proposed type's fields, order and indexes from its registry entry.
    const fromRegistry = (type: string): NamespaceTypeDef | undefined => {
      const e = live?.registryFor(APP)?.get(type);
      if (e?.kind !== 'type') return undefined;
      return {
        fields: Object.fromEntries(
          Object.entries(e.fields).filter(([, d]) => !isReservedAutoCrudField(d))
        ),
        ...(e.orderedBy !== undefined ? { orderedBy: e.orderedBy } : {}),
        ...(e.indexes !== undefined ? { indexes: e.indexes } : {})
      };
    };
    codeDataset = new PgDataset({
      namespace: CODE,
      sql,
      edgesStore: edges,
      typeDefLookup: (type) => codeTypes.get(type)
    });
    datasets.set(CODE, codeDataset);
    datasets.set(
      APP,
      new PgDataset({ namespace: APP, sql, edgesStore: edges, typeDefLookup: fromRegistry })
    );
    datasets.set(
      '_system_proposals',
      new PgDataset({ namespace: '_system_proposals', sql, edgesStore: edges })
    );
    // As the binary wires it: one lookup answers for every namespace.
    datasets.set(
      '_system',
      new PgDataset({
        namespace: '_system',
        sql,
        edgesStore: edges,
        typeDefLookup: (type, ns) =>
          ns === CODE ? codeTypes.get(type) : ns === APP ? fromRegistry(type) : undefined
      })
    );
    engine = await boot(datasets, APP);
    live = engine;
    system = datasets.get('_system') as Dataset;
  });

  afterAll(async () => {
    await storageSettled();
    await sql.end();
  });

  async function indexNames(type: string, ns = CODE): Promise<string[]> {
    return (await typeIndexesOf(sql, ns, type)).map((i) => i.name);
  }

  /** A code-defined type built with `indexes`, then retracted to `keep`: returns the leftovers. */
  async function codeType(
    indexes: IndexDecl[],
    keep: IndexDecl[] = []
  ): Promise<{
    type: string;
    leftovers: string[];
    desired: string[];
  }> {
    const type = `Gadget${randomUUID().slice(0, 8)}`;
    codeTypes.set(type, { fields, indexes });
    await codeDataset.ensureTypeStorage(type);
    codeTypes.set(type, { fields, indexes: keep });
    const desired = desiredIndexKeys({
      namespace: CODE,
      type,
      fields,
      indexes: keep,
      orderedBy: { createdAt: 'desc' }
    }).map((d) => d.name);
    const owned = (await typeIndexesOf(sql, CODE, type)).filter((i) => i.engineOwned);
    return {
      type,
      desired: owned.map((i) => i.name).filter((n) => desired.includes(n)),
      leftovers: owned.map((i) => i.name).filter((n) => !desired.includes(n))
    };
  }

  it('removes an engine-owned non-unique index on a code-defined type', async () => {
    const { type, leftovers } = await codeType([{ fields: ['brand', 'size'] }]);
    expect(leftovers).toHaveLength(1);
    const name = leftovers[0] as string;
    const rec = recommendation({ namespace: CODE, type, action: 'remove', indexName: name });
    await system.write('IndexRecommendation', [rec]);
    const env = await proposeIndex(engine, {
      namespace: CODE,
      type,
      action: 'remove',
      recommendationId: rec.id
    });
    expect(env.errors ?? []).toEqual([]);
    expect(await indexNames(type)).not.toContain(name);
    expect(await recState(system, rec.id)).toBe('accepted');
  });

  it('refuses remove of a unique index, a non-engine index, and an accepted recommendation', async () => {
    const { type, leftovers } = await codeType(
      [{ fields: ['brand', 'size'] }, { fields: ['size'], unique: true }],
      [{ fields: ['size'], unique: true }]
    );
    const leftover = leftovers[0] as string;
    const unique = (await typeIndexesOf(sql, CODE, type)).find(
      (i) => i.unique && i.engineOwned
    )?.name;
    expect(unique).toBeDefined();
    const table = await relationOf(sql, CODE, type);
    const hand = `hand_${randomUUID().slice(0, 8)}`;
    await sql.unsafe(`CREATE INDEX ${hand} ON ${table} (id) WHERE deleted_at IS NULL`);

    const remove = (indexName: string) =>
      proposeIndex(engine, { namespace: CODE, type, action: 'remove', indexName });
    expect(code(await remove(unique as string))).toBe('unique_index');
    expect(code(await remove(hand))).toBe('not_engine_owned');
    expect(code(await remove('no_such_index'))).toBe('unknown_index');

    const rec = recommendation({
      namespace: CODE,
      type,
      action: 'remove',
      indexName: leftover,
      state: 'accepted'
    });
    await system.write('IndexRecommendation', [rec]);
    const closed = await proposeIndex(engine, {
      namespace: CODE,
      type,
      action: 'remove',
      recommendationId: rec.id
    });
    expect(code(closed)).toBe('recommendation_closed');

    const after = await indexNames(type);
    for (const name of [unique, hand, leftover]) expect(after).toContain(name);
  });

  it('removes an orphaned engine index, of an unregistered type or a namespace no longer registered', async () => {
    const { type, desired } = await codeType([]);
    const [derived] = desired.filter((n) => n.endsWith('_idx'));
    codeTypes.delete(type);
    const removed = await proposeIndex(engine, {
      namespace: CODE,
      type,
      action: 'remove',
      indexName: derived
    });
    expect(removed.errors ?? []).toEqual([]);
    expect(await indexNames(type)).not.toContain(derived);

    const gone = `kidxgone${randomUUID().slice(0, 8)}`;
    const left = new PgDataset({
      namespace: gone,
      sql,
      typeDefLookup: (t) => (t === 'Doc' ? { fields } : undefined)
    });
    await left.ensureTypeStorage('Doc');
    const orphan = (await typeIndexesOf(sql, gone, 'Doc')).find(
      (i) => i.engineOwned && i.name.endsWith('_idx')
    )?.name as string;
    expect(orphan).toBeDefined();
    const env = await proposeIndex(engine, {
      namespace: gone,
      type: 'Doc',
      action: 'remove',
      indexName: orphan
    });
    expect(env.errors ?? []).toEqual([]);
    expect(await indexNames('Doc', gone)).not.toContain(orphan);
  });

  it('refuses remove of a still-desired index, and supersedes a recommendation for one', async () => {
    const { type, desired } = await codeType([]);
    // The derived crossRef index, which a reconcile would only rebuild.
    const wanted = desired.find((n) => n.endsWith('_idx')) as string;
    expect(wanted).toBeDefined();
    expect(
      code(
        await proposeIndex(engine, { namespace: CODE, type, action: 'remove', indexName: wanted })
      )
    ).toBe('still_desired');
    // The engine's timestamp and tombstone indexes, never removable.
    for (const base of desired.filter((n) => n.endsWith('_base'))) {
      expect(
        code(
          await proposeIndex(engine, { namespace: CODE, type, action: 'remove', indexName: base })
        )
      ).toBe('still_desired');
    }
    expect(desired.some((n) => n.endsWith('_base'))).toBe(true);
    const rec = recommendation({ namespace: CODE, type, action: 'remove', indexName: wanted });
    await system.write('IndexRecommendation', [rec]);
    const env = await proposeIndex(engine, {
      namespace: CODE,
      type,
      action: 'remove',
      recommendationId: rec.id
    });
    expect(code(env)).toBe('recommendation_stale');
    expect(env.errors?.[0]?.details).toMatchObject({ reason: 'still_desired' });
    expect(await recState(system, rec.id)).toBe('superseded');
    expect(await indexNames(type)).toContain(wanted);
  });

  it('builds an added index on a proposed type in the background', async () => {
    const typeName = `Sneaker${randomUUID().slice(0, 8)}`;
    const proposed = await engine.mutate({
      frame: {
        [`${APP}/propose_type`]: {
          params: {
            typeName,
            fields: {
              brand: { kind: 'scalar', type: 'string' },
              size: { kind: 'scalar', type: 'number' }
            },
            proposedReason: 'r'
          },
          fields: { id: true }
        }
      },
      ctx: PROPOSER
    });
    expect(proposed.errors ?? []).toEqual([]);
    await storageSettled();
    const before = await indexNames(typeName, APP);
    const env = await proposeIndex(engine, {
      namespace: APP,
      type: typeName,
      action: 'add',
      declaration: { fields: ['brand', { field: 'updatedAt', dir: 'desc' }] }
    });
    expect(env.errors ?? []).toEqual([]);
    await storageSettled();
    const added = (await typeIndexesOf(sql, APP, typeName)).filter(
      (i) => i.engineOwned && !before.includes(i.name)
    );
    expect(added).toHaveLength(1);
    expect(added[0]?.unique).toBe(false);
    const name = added[0]?.name as string;

    // A recommendation for a shape that index now serves is stale, live.
    const rec = recommendation({
      namespace: APP,
      type: typeName,
      shape: JSON.stringify([APP, typeName, ['brand eq'], []]),
      declarationJson: JSON.stringify({ fields: ['brand'] })
    });
    await system.write('IndexRecommendation', [rec]);
    const served = await proposeIndex(engine, {
      namespace: APP,
      type: typeName,
      action: 'add',
      recommendationId: rec.id
    });
    expect(code(served)).toBe('recommendation_stale');
    expect(await recState(system, rec.id)).toBe('superseded');

    // Retract: the index is wanted only by the proposed declaration, so remove
    // takes the declaration out of the row and the registry, then drops it.
    const removed = await proposeIndex(engine, {
      namespace: APP,
      type: typeName,
      action: 'remove',
      indexName: name
    });
    expect(removed.errors ?? []).toEqual([]);
    expect(await indexNames(typeName, APP)).not.toContain(name);
    expect(engine.registryFor(APP)?.get(typeName)?.indexes).toBeUndefined();
    const [row] = (
      await (engine.datasetFor(APP) as Dataset).read('TypeProposal', {
        where: { typeName: { eq: typeName } }
      })
    ).rows.map((r) => ({ indexes: r.indexesJson ?? null }));
    expect(row?.indexes).toBeNull();
    // A reconcile does not bring it back.
    await (engine.datasetFor(APP) as PgDataset).ensureTypeStorage(typeName);
    expect(await indexNames(typeName, APP)).not.toContain(name);
    const [audit] = (await system.read('AuditEvent', {})).rows
      .map((r) => ({ details: r.details as Record<string, unknown> }))
      .filter((r) => r.details?.indexName === name);
    expect(audit?.details).toMatchObject({
      action: 'remove',
      retracted: { fields: ['brand', { field: 'updatedAt', dir: 'desc' }] }
    });
    // Its derived siblings are still wanted for other reasons, and stay refused.
    const derived = (await typeIndexesOf(sql, APP, typeName)).find(
      (i) => i.engineOwned && !i.unique
    )?.name;
    if (derived !== undefined) {
      expect(
        code(
          await proposeIndex(engine, {
            namespace: APP,
            type: typeName,
            action: 'remove',
            indexName: derived
          })
        )
      ).toBe('still_desired');
    }
  });

  it('leaves a proposal archived by a concurrent update archived, whichever lands first', async () => {
    const typeName = `Racer${randomUUID().slice(0, 8)}`;
    const proposed = await engine.mutate({
      frame: {
        [`${APP}/propose_type`]: {
          params: {
            typeName,
            fields: { brand: { kind: 'scalar', type: 'string' } },
            proposedReason: 'r'
          },
          fields: { id: true }
        }
      },
      ctx: PROPOSER
    });
    expect(proposed.errors ?? []).toEqual([]);
    await storageSettled();
    const id = (proposed.data[`${APP}/propose_type`] as { id: string }).id;
    const proposals = engine.datasetFor(APP) as Dataset;
    const archive = (archived: boolean) =>
      engine.mutate({
        frame: {
          [`${APP}/updateTypeProposal`]: { params: { id, archived }, fields: { id: true } }
        },
        ctx: PROPOSER
      });
    const audits = async (): Promise<number> =>
      (await system.read('AuditEvent', { where: { targetKid: { eq: `${APP}/${typeName}` } } })).rows
        .length;
    const tally: Record<string, number> = {};
    const violations: string[] = [];
    for (let i = 0; i < 40; i++) {
      expect((await archive(false)).errors ?? []).toEqual([]);
      const before = await audits();
      // Each side starts after its own 0-40 ms, so either can land first.
      const after = <T>(fn: () => Promise<T>): Promise<T> =>
        new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 40))).then(fn);
      const [archived, indexed] = await Promise.all([
        after(() => archive(true)),
        after(() =>
          proposeIndex(engine, {
            namespace: APP,
            type: typeName,
            action: 'add',
            declaration: { fields: ['brand'] }
          })
        )
      ]);
      expect(archived.errors ?? []).toEqual([]);
      const row = (await proposals.read('TypeProposal', { id })).rows[0];
      const stored = code(indexed) === undefined;
      const audited = (await audits()) - before;
      const outcome = `propose_index=${code(indexed) ?? 'ok'} archived=${String(row?.archived)} audited=${audited}`;
      tally[outcome] = (tally[outcome] ?? 0) + 1;
      if (row?.archived !== true) violations.push(outcome);
      // An applied call audits once; a refused one, never.
      if (audited !== (stored ? 1 : 0)) violations.push(outcome);
      if (stored && row?.indexesJson == null) violations.push(outcome);
    }
    await storageSettled();
    const report = JSON.stringify(tally, null, 1);
    expect(violations, report).toEqual([]);
    // Both orders occurred: propose_index first, and the archive first.
    const stores = Object.entries(tally)
      .filter(([k]) => k.startsWith('propose_index=ok'))
      .reduce((n, [, v]) => n + v, 0);
    expect(stores, report).toBeGreaterThan(0);
    expect(stores, report).toBeLessThan(40);
  }, 120_000);

  it('refuses propose_index sharing its transaction with a write, and changes nothing', async () => {
    const { type, leftovers } = await codeType([{ fields: ['brand', 'size'] }]);
    const name = leftovers[0] as string;
    const noteType = `Note${randomUUID().slice(0, 8)}`;
    const proposed = await engine.mutate({
      frame: {
        [`${APP}/propose_type`]: {
          params: {
            typeName: noteType,
            fields: { brand: { kind: 'scalar', type: 'string' } },
            proposedReason: 'r'
          },
          fields: { id: true }
        }
      },
      ctx: PROPOSER
    });
    expect(proposed.errors ?? []).toEqual([]);
    await storageSettled();
    const env = await engine.mutate({
      frame: {
        [`${APP}/create${noteType}`]: { params: { brand: 'x' }, fields: { id: true } },
        '_system_proposals/propose_index': {
          params: { namespace: CODE, type, action: 'remove', indexName: name, reason: 'test' },
          fields: { id: true }
        }
      },
      ctx: REVIEWER
    });
    expect(env.errors?.map((e) => e.code)).toContain('propose_index_not_alone');
    const [count] = [
      { n: (await (engine.datasetFor(APP) as Dataset).read(noteType, {})).rows.length }
    ];
    expect(count?.n).toBe(0);
    expect(await indexNames(type)).toContain(name);
  });

  it('gives up a drop that waits on another transaction, and reopens its recommendation', async () => {
    const { type, leftovers } = await codeType([{ fields: ['brand', 'size'] }]);
    const name = leftovers[0] as string;
    const table = await relationOf(sql, CODE, type);
    const rec = recommendation({ namespace: CODE, type, action: 'remove', indexName: name });
    await system.write('IndexRecommendation', [rec]);
    const LOCK_TIMEOUT_MS = 500;
    const drop = codeDataset.dropEngineIndex.bind(codeDataset);
    codeDataset.dropEngineIndex = (t, n, opts) =>
      drop(t, n, { ...opts, lockTimeoutMs: LOCK_TIMEOUT_MS });
    // Another transaction holds a lock on the table until released.
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = sql.begin(async (tx) => {
      await tx.unsafe(`SELECT 1 FROM ${table} LIMIT 1`);
      locked();
      await released;
    });
    try {
      await holding;
      const t0 = performance.now();
      const env = await proposeIndex(engine, {
        namespace: CODE,
        type,
        action: 'remove',
        recommendationId: rec.id
      });
      const elapsed = performance.now() - t0;
      expect(code(env)).toBe('index_drop_timeout');
      // Bounded by the lock timeout, never by the holder: a wait per drop phase, plus the checks.
      expect(elapsed).toBeGreaterThanOrEqual(LOCK_TIMEOUT_MS);
      expect(elapsed).toBeLessThan(LOCK_TIMEOUT_MS * 3 + 5_000);
      expect(await recState(system, rec.id)).toBe('open');
    } finally {
      release();
      await holder;
      codeDataset.dropEngineIndex = drop;
    }
    // Once the holder ends, the same recommendation drops it.
    const retried = await proposeIndex(engine, {
      namespace: CODE,
      type,
      action: 'remove',
      recommendationId: rec.id
    });
    expect(retried.errors ?? []).toEqual([]);
    expect(await indexNames(type)).not.toContain(name);
    expect(await recState(system, rec.id)).toBe('accepted');
  });

  it('refuses remove of a list GIN index the engine does not own or still wants', async () => {
    const type = `Tagged${randomUUID().slice(0, 8)}`;
    const tags: FieldDef = { kind: 'list', of: { kind: 'scalar', type: 'string' }, indexed: true };
    codeTypes.set(type, { fields: { ...fields, tags } });
    await codeDataset.ensureTypeStorage(type);
    const gin = (await typeIndexesOf(sql, CODE, type)).find((i) => i.name.endsWith('_gin'));
    expect(gin).toBeDefined();
    const env = await proposeIndex(engine, {
      namespace: CODE,
      type,
      action: 'remove',
      indexName: gin?.name as string
    });
    expect(code(env)).toBe('still_desired');
    expect(await indexNames(type)).toContain(gin?.name);
  });
});
