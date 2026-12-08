/**
 * A store whose proposal records carry no decision boots as it did. The
 * records hold none of `status`, `decidedBy`, `decidedAt`, `decisionReason`
 * and `gated`: on memory the stored rows lack the fields, and on Postgres
 * (skipped without POSTGRES_URL) the record tables lack their columns, as a
 * store created with the record types' earlier field lists has them. Boot
 * still installs every applied type, field and namespace, and an ungated
 * `propose_type` still applies at once.
 */

import { randomUUID } from 'node:crypto';
import { Engine, loadPlugins, MemoryEdgesStore } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import {
  PgDataset,
  PgEdgesStore,
  runMigrations,
  type TypeDefLookup
} from '@mnmal-ai/substrate-dataset-pg';
import {
  pgTestSchemaName,
  pgTestSchemaUrl,
  recreatePgTestSchema
} from '@mnmal-ai/substrate-dataset-pg/testing';
import { defineNamespace, field, isReservedAutoCrudField } from '@mnmal-ai/substrate-sdk';
import type { Dataset, EdgesStore, NamespaceDefinition } from '@mnmal-ai/substrate-types';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTROL_NAMESPACE } from '../src/control-plane.js';
import { createNoopPubSub, createProposalsPlugin, storageSettled } from '../src/index.js';
import { PROPOSER } from './_gate.js';

const CP = CONTROL_NAMESPACE;
/** The owned namespace, and one a NamespaceProposal row created. */
const OWNED = 'kupgrade';
const LAB = 'kupgradelab';
const T0 = new Date('2026-05-06T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string' };
const DECISION_FIELDS = ['status', 'decidedBy', 'decidedAt', 'decisionReason'];
/** The fields each record type gained to carry a decision. */
const ADDED: Record<string, string[]> = {
  TypeProposal: DECISION_FIELDS,
  FieldProposal: DECISION_FIELDS,
  NamespaceProposal: [...DECISION_FIELDS, 'gated'],
  ActionProposal: ['decidedBy', 'decidedAt']
};

/** TypeProposal and FieldProposal with the fields they had before they carried a decision. */
const earlierProposalTypes = (namespace: string): NamespaceDefinition =>
  defineNamespace(namespace, {
    TypeProposal: {
      fields: {
        typeName: field.string(),
        fieldsJson: field.string({ indexed: false }),
        proposedBy: field.string(),
        proposedAt: field.date(),
        proposedReason: field.string({ indexed: false }),
        applied: field.boolean(),
        appliedAt: field.date({ nullable: true }),
        resultingSchemaVersion: field.string({ nullable: true }),
        supersededByCode: field.boolean(),
        archived: field.boolean(),
        indexesJson: field.string({ indexed: false, nullable: true }),
        orderedByJson: field.string({ indexed: false, nullable: true }),
        expectedSize: field.enum(['small', 'large'], { indexed: false, nullable: true }),
        actionsJson: field.string({ indexed: false, nullable: true })
      }
    },
    FieldProposal: {
      fields: {
        targetType: field.string(),
        fieldName: field.string(),
        fieldSpecJson: field.string({ indexed: false }),
        proposedBy: field.string(),
        proposedAt: field.date(),
        proposedReason: field.string({ indexed: false }),
        valueMapJson: field.string({ indexed: false, nullable: true }),
        applied: field.boolean(),
        appliedAt: field.date({ nullable: true }),
        resultingSchemaVersion: field.string({ nullable: true }),
        supersededByCode: field.boolean(),
        archived: field.boolean()
      }
    }
  });

/** The control plane's record types with the fields they had before they carried a decision. */
const EARLIER_CONTROL_PLANE = defineNamespace(CP, {
  NamespaceProposal: {
    fields: {
      ns: field.string(),
      proposedBy: field.string(),
      proposedAt: field.date(),
      proposedReason: field.string({ indexed: false }),
      applied: field.boolean(),
      appliedAt: field.date({ nullable: true }),
      supersededByCode: field.boolean(),
      archived: field.boolean()
    }
  },
  ActionProposal: {
    fields: {
      targetNamespace: field.string(),
      targetType: field.string(),
      name: field.string(),
      declJson: field.string({ indexed: false }),
      sketch: field.string({ indexed: false }),
      proposedBy: field.string(),
      proposedAt: field.date(),
      status: field.enum(['pending', 'promoted', 'vetoed', 'retired', 'superseded']),
      uses: field.number(),
      lastUseAt: field.date({ nullable: true }),
      promotedAt: field.date({ nullable: true }),
      resultingSchemaVersion: field.string({ nullable: true }),
      supersededByCode: field.boolean(),
      archived: field.boolean()
    }
  }
});

const EARLIER: NamespaceDefinition[] = [
  earlierProposalTypes(OWNED),
  earlierProposalTypes(LAB),
  EARLIER_CONTROL_PLANE
];

/** An applied proposal record with no decision fields. */
function applied(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: randomUUID(),
    proposedBy: 'agent',
    proposedAt: T0,
    proposedReason: 'seed',
    applied: true,
    appliedAt: T0,
    supersededByCode: false,
    archived: false,
    ...over
  };
}

/**
 * Writes applied records: type Widget and its field `size` in OWNED, the
 * namespace LAB, and type Gadget in LAB.
 */
async function seed(ds: (ns: string) => Dataset): Promise<void> {
  const typeRow = (typeName: string) =>
    applied({
      typeName,
      fieldsJson: JSON.stringify({ name: STRING }),
      resultingSchemaVersion: null
    });
  await ds(OWNED).write('TypeProposal', [typeRow('Widget')]);
  await ds(OWNED).write('FieldProposal', [
    applied({
      targetType: 'Widget',
      fieldName: 'size',
      fieldSpecJson: JSON.stringify(STRING),
      resultingSchemaVersion: null
    })
  ]);
  await ds(CP).write('NamespaceProposal', [applied({ ns: LAB })]);
  await ds(LAB).write('TypeProposal', [typeRow('Gadget')]);
}

/** Boots the plugin, owning OWNED and ungated, over `datasets`. */
async function boot(datasets: MemoryDatasetRegistry, edges: EdgesStore): Promise<Engine> {
  const datasetFor = (ns: string): Dataset | undefined => datasets.get(ns);
  const plugin = createProposalsPlugin({
    ownedNamespaces: [OWNED],
    pubsub: createNoopPubSub(),
    datasetFor
  });
  const loaded = await loadPlugins({ plugins: [plugin], datasetFor, edges });
  const engine = new Engine({ namespaces: loaded.namespaces, datasets, edges });
  await loaded.runOnStart(engine);
  return engine;
}

/** Widget with `size`, the namespace LAB and its Gadget are live, and a new type applies at once. */
async function expectLiveAndUngated(engine: Engine): Promise<void> {
  expect(Object.keys(engine.registryFor(OWNED)?.get('Widget')?.fields ?? {})).toEqual(
    expect.arrayContaining(['name', 'size'])
  );
  expect(engine.schemaFor(LAB).types.Gadget).toBeDefined();
  const key = `${OWNED}/propose_type`;
  const env = await engine.mutate({
    ctx: PROPOSER,
    frame: {
      [key]: {
        params: { typeName: 'Sprocket', fields: { t: STRING } },
        fields: { id: true, status: true, applied: true }
      }
    }
  });
  expect(env.errors).toBeUndefined();
  expect(env.data?.[key]).toMatchObject({ status: 'applied', applied: true });
  expect(engine.schemaFor(OWNED).types.Sprocket).toBeDefined();
}

describe('a store whose proposal records carry no decision (memory)', () => {
  it('boots every applied type, field and namespace, and an ungated proposal applies at once', async () => {
    const datasets = new MemoryDatasetRegistry();
    for (const ns of [OWNED, LAB, CP]) datasets.set(ns, new MemoryDataset({ namespace: ns }));
    const ds = (ns: string) => datasets.get(ns) as Dataset;
    await seed(ds);
    const type = (await ds(OWNED).read('TypeProposal', { limit: 10 })).rows[0];
    for (const f of ADDED.TypeProposal ?? []) expect(type).not.toHaveProperty(f);
    const space = (await ds(CP).read('NamespaceProposal', { limit: 10 })).rows[0];
    for (const f of ADDED.NamespaceProposal ?? []) expect(space).not.toHaveProperty(f);

    const edges = new MemoryEdgesStore({ now: () => T0 });
    await expectLiveAndUngated(await boot(datasets, edges));
    // The record written beside the earlier ones replays too.
    expect((await boot(datasets, edges)).schemaFor(OWNED).types.Sprocket).toBeDefined();
  });
});

const POSTGRES_URL = process.env.POSTGRES_URL;
const SCHEMA_OWNER = 'substrate-proposals-upgrade';

describe.skipIf(!POSTGRES_URL)(
  'a store whose proposal record tables have no decision columns (pg)',
  () => {
    let sql: Sql | undefined;
    const url = () => pgTestSchemaUrl(POSTGRES_URL as string, SCHEMA_OWNER);

    /** The fields `namespace`/`type`'s table has a column for. */
    async function columnsOf(namespace: string, type: string): Promise<string[]> {
      const rows = await (sql as Sql)<Array<{ field: string }>>`
      SELECT field FROM substrate_type_fields WHERE namespace = ${namespace} AND type = ${type}`;
      return rows.map((r) => r.field);
    }

    /** PgDatasets on `sql` for OWNED, LAB and the control plane, each resolving its types by `lookup`. */
    function pgDatasets(lookup: TypeDefLookup, edges: PgEdgesStore): MemoryDatasetRegistry {
      const datasets = new MemoryDatasetRegistry();
      for (const namespace of [OWNED, LAB, CP]) {
        datasets.set(
          namespace,
          new PgDataset({ namespace, sql: sql as Sql, edgesStore: edges, typeDefLookup: lookup })
        );
      }
      return datasets;
    }

    /** Prepares the storage of each of `types`, as a server boot does for every type it knows. */
    async function prepare(
      datasets: MemoryDatasetRegistry,
      types: ReadonlyArray<[string, string]>
    ) {
      for (const [ns, type] of types) {
        await datasets.get(ns)?.ensureTypeStorage?.(type, { indexes: 'unique' });
      }
    }

    const RECORDS: Array<[string, string]> = [
      [OWNED, 'TypeProposal'],
      [OWNED, 'FieldProposal'],
      [LAB, 'TypeProposal'],
      [CP, 'NamespaceProposal'],
      [CP, 'ActionProposal']
    ];
    const added = (type: string): string[] => ADDED[type] ?? [];

    beforeAll(async () => {
      await recreatePgTestSchema(url(), pgTestSchemaName(SCHEMA_OWNER));
      sql = postgres(url(), { onnotice: () => {}, max: 10 });
      await runMigrations(sql);
    }, 60_000);

    afterAll(async () => {
      await storageSettled();
      await sql?.end({ timeout: 5 });
      const admin = postgres(url(), { onnotice: () => {}, max: 1 });
      try {
        await admin.unsafe(`DROP SCHEMA IF EXISTS "${pgTestSchemaName(SCHEMA_OWNER)}" CASCADE`);
      } finally {
        await admin.end({ timeout: 5 });
      }
    });

    it('boots every applied record before any decision column exists, and after the columns are added', async () => {
      // The store: record tables with the earlier columns, holding applied rows.
      const earlierLookup: TypeDefLookup = (type, ns) =>
        EARLIER.find((d) => d.namespace === ns)?.types?.[type];
      const earlier = pgDatasets(earlierLookup, new PgEdgesStore({ sql: sql as Sql }));
      await prepare(earlier, RECORDS);
      await seed((ns) => earlier.get(ns) as Dataset);
      for (const [ns, type] of RECORDS) {
        const columns = await columnsOf(ns, type);
        expect(columns).toContain('proposedBy');
        for (const f of added(type)) expect(columns).not.toContain(f);
      }

      // The plugin registers its record types at install, so a server prepares
      // their storage only after start: replay reads the earlier tables.
      let live: Engine | undefined;
      const fromRegistry: TypeDefLookup = (type, ns) => {
        const entry = live?.registryFor(ns)?.get(type);
        if (entry?.kind !== 'type') return undefined;
        const fields = Object.entries(entry.fields).filter(([, d]) => !isReservedAutoCrudField(d));
        return { fields: Object.fromEntries(fields) };
      };
      const edges = new PgEdgesStore({ sql: sql as Sql });
      const datasets = pgDatasets(fromRegistry, edges);
      live = await boot(datasets, edges);
      await expectLiveAndUngated(live);
      await storageSettled();

      await prepare(datasets, RECORDS);
      for (const [ns, type] of RECORDS) {
        expect(await columnsOf(ns, type)).toEqual(expect.arrayContaining(added(type)));
      }
      // Earlier rows read a null decision, and the record written before the columns existed
      // keeps its status: all replay.
      live = await boot(datasets, edges);
      expect(Object.keys(live.registryFor(OWNED)?.get('Widget')?.fields ?? {})).toEqual(
        expect.arrayContaining(['name', 'size'])
      );
      expect(live.schemaFor(LAB).types.Gadget).toBeDefined();
      expect(live.schemaFor(OWNED).types.Sprocket).toBeDefined();
    });
  }
);
