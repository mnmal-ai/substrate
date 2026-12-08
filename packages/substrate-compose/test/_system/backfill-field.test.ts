import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import type {
  FieldDef,
  HttpHandler,
  Schema,
  SubstrateRequest,
  SubstrateResponse
} from '@mnmal-ai/substrate-types';
import { beforeEach, describe, expect, it } from 'vitest';
import { backfillFieldRoute, PROPOSAL_NOTE_FIELDS } from '../../src/_system/backfill-field.js';
import { AUDIT_EVENT_TYPE, SYSTEM_NAMESPACE } from '../../src/_system/types.js';

const resolution: FieldDef = {
  kind: 'scalar',
  type: 'string',
  indexed: true,
  nullable: true,
  enum: ['completed', 'wont_do', 'superseded'],
  aliases: { shipped: 'completed' }
};
const bool: FieldDef = { kind: 'scalar', type: 'boolean', indexed: true };
const text: FieldDef = { kind: 'scalar', type: 'string', indexed: true, nullable: true };
const str: FieldDef = { kind: 'scalar', type: 'string', indexed: false };
const date: FieldDef = { kind: 'scalar', type: 'date', indexed: true };
const schema: Schema = {
  schemaVersion: 'v',
  mutations: {},
  types: {
    Todo: {
      fields: {
        resolution,
        title: { kind: 'scalar', type: 'string', indexed: true },
        status: text,
        shortId: { kind: 'scalar', type: 'number', indexed: true, readonly: true }
      }
    },
    TypeProposal: {
      fields: {
        typeName: { kind: 'scalar', type: 'string', indexed: true },
        fieldsJson: str,
        proposedBy: str,
        proposedReason: str,
        applied: bool,
        archived: bool,
        supersededByCode: bool,
        status: { ...text, enum: ['awaiting', 'applied', 'rejected', 'withdrawn'] },
        decidedBy: text,
        decidedAt: { kind: 'scalar', type: 'date', indexed: true, nullable: true },
        decisionReason: text,
        gated: { ...bool, nullable: true }
      }
    },
    FieldProposal: {
      fields: { fieldSpecJson: str, valueMapJson: { ...str, nullable: true }, proposedReason: str }
    },
    NamespaceProposal: { fields: { ns: str, proposedReason: str } },
    ActionProposal: { fields: { proposedAt: date } }
  }
};
/** A value each liveness or decision field would take to make a proposal look approved. */
const FORGED: Record<string, unknown> = {
  applied: true,
  archived: true,
  supersededByCode: true,
  status: 'applied',
  decidedBy: 'forger',
  decidedAt: '2026-10-03T00:00:00.000Z',
  decisionReason: 'forged',
  gated: true
};
/** Every field above, and the fields that say what a proposal is or who proposed it when. */
const REFUSED: Array<[type: string, field: string, id: string, value: unknown]> = [
  ...Object.entries(FORGED).map(([f, v]): [string, string, string, unknown] => [
    'TypeProposal',
    f,
    'p',
    v
  ]),
  ['TypeProposal', 'proposedBy', 'p', 'someone-else'],
  ['TypeProposal', 'typeName', 'p', 'Other'],
  ['TypeProposal', 'fieldsJson', 'p', '{"u":"STRING"}'],
  ['FieldProposal', 'fieldSpecJson', 'f', '{"kind":"scalar","type":"number"}'],
  ['FieldProposal', 'valueMapJson', 'f', '{"a":"b"}'],
  ['NamespaceProposal', 'ns', 'n', 'other'],
  ['ActionProposal', 'proposedAt', 'x', '2026-10-03T00:00:00.000Z']
];

function req(body: unknown): SubstrateRequest {
  return {
    method: 'POST',
    path: '/substrate/v1/_system/backfill-field',
    headers: {},
    query: {},
    params: {},
    body: Buffer.from(JSON.stringify(body), 'utf8'),
    identity: { kid: 'test-admin', capabilities: ['admin'], namespaces: ['*'] }
  } as unknown as SubstrateRequest;
}
const json = (res: SubstrateResponse) =>
  JSON.parse(res.body!.toString('utf8')) as Record<string, unknown>;

describe('backfillFieldRoute', () => {
  let ns: MemoryDataset;
  let substrate: MemoryDataset;
  let handler: HttpHandler;
  let announced: string[];
  let storeAdmin: boolean;
  const past = new Date('2026-01-01T00:00:00Z');
  const base = { namespace: 'journal', type: 'Todo', field: 'resolution' };
  const meta = async (id: string) =>
    (await ns.read('Todo', { id })).rows[0]?._metadata as { updatedAt?: string } | undefined;

  beforeEach(async () => {
    announced = [];
    storeAdmin = false;
    ns = new MemoryDataset({ namespace: 'journal' });
    substrate = new MemoryDataset({ namespace: SYSTEM_NAMESPACE });
    await ns.write(
      'Todo',
      [
        { id: 'a', title: 'ship it' },
        { id: 'b', title: 'drop it' },
        { id: 'c', title: 'already set', resolution: 'superseded' }
      ],
      { identity: { kind: 'agent', id: 'seed' }, now: past }
    );
    await ns.write(
      'TypeProposal',
      [
        {
          id: 'p',
          typeName: 'Shipment',
          fieldsJson: '{"t":"STRING"}',
          proposedBy: 'agent',
          proposedReason: 'r',
          applied: false,
          archived: false,
          supersededByCode: false,
          status: 'awaiting'
        }
      ],
      { identity: { kind: 'agent', id: 'seed' }, now: past }
    );
    const seed = { identity: { kind: 'agent' as const, id: 'seed' }, now: past };
    await ns.write(
      'FieldProposal',
      [{ id: 'f', fieldSpecJson: '{"kind":"scalar"}', valueMapJson: null, proposedReason: 'r' }],
      seed
    );
    await ns.write('NamespaceProposal', [{ id: 'n', ns: 'journal', proposedReason: 'r' }], seed);
    await ns.write('ActionProposal', [{ id: 'x', proposedAt: '2026-01-01T00:00:00.000Z' }], seed);
    handler = backfillFieldRoute({
      resolveDataset: (n) => (n === 'journal' ? ns : n === SYSTEM_NAMESPACE ? substrate : null),
      schemaFor: (n) => (n === 'journal' ? schema : null),
      now: () => new Date('2026-10-03T12:00:00Z'),
      trustedProxies: [],
      storeAdmin: () => storeAdmin,
      announce: async (events) => void announced.push(...events.map((e) => String(e.id)))
    });
  });

  it('announces the rows it wrote', async () => {
    await handler(req({ ...base, apply: true, values: { a: 'shipped', c: 'completed' } }));
    expect(announced).toEqual(['a']);
  });

  it('edits proposal records only for a caller with admin everywhere', async () => {
    const edit = { ...base, type: 'TypeProposal', field: 'proposedReason', values: { p: 'x' } };
    const res = await handler(req(edit));
    expect(res.status).toBe(403);
    expect(json(res)).toEqual({ code: 'forbidden', required: '*:admin' });
    storeAdmin = true;
    const ok = await handler(req(edit));
    expect(ok.status).not.toBe(403);
  });

  it('writes only the reason of a proposal record', () => {
    expect([...PROPOSAL_NOTE_FIELDS]).toEqual(['proposedReason']);
  });

  it.each(REFUSED)(
    'refuses %s.%s even to a caller with admin everywhere, dry run or not',
    async (type, field, id, value) => {
      storeAdmin = true;
      const before = { ...(await ns.read(type, { id })).rows[0] };
      for (const apply of [false, true]) {
        const res = await handler(
          req({
            namespace: 'journal',
            type,
            field,
            values: { [id]: value },
            overwrite: true,
            apply
          })
        );
        expect(res.status).toBe(403);
        expect(json(res)).toMatchObject({ code: 'forbidden_field' });
      }
      expect({ ...(await ns.read(type, { id })).rows[0] }).toEqual(before);
      expect(await substrate.read(AUDIT_EVENT_TYPE, {})).toMatchObject({ rows: [] });
    }
  );

  it('writes proposedReason, the one field it may, of a proposal record for a caller with admin everywhere', async () => {
    storeAdmin = true;
    const res = await handler(
      req({
        namespace: 'journal',
        type: 'TypeProposal',
        field: 'proposedReason',
        values: { p: 'clearer' },
        overwrite: true,
        apply: true
      })
    );
    expect(res.status).toBe(200);
    expect((await ns.read('TypeProposal', { id: 'p' })).rows[0]?.proposedReason).toBe('clearer');
  });

  it('writes a field named like a decision field on a type that is not a proposal record', async () => {
    const res = await handler(
      req({ ...base, field: 'status', values: { a: 'done' }, apply: true })
    );
    expect(res.status).toBe(200);
    expect((await ns.read('Todo', { id: 'a' })).rows[0]?.status).toBe('done');
  });

  it('dry-runs by default: counts, missing ids and kept values, nothing written', async () => {
    const res = await handler(
      req({ ...base, values: { a: 'shipped', b: 'wont_do', c: 'completed', zz: 'completed' } })
    );
    expect(res.status).toBe(200);
    expect(json(res)).toMatchObject({
      applied: false,
      write: 2,
      counts: { completed: 1, wont_do: 1 },
      missing: ['zz'],
      kept: 1
    });
    expect((await ns.read('Todo', { id: 'a' })).rows[0]?.resolution).toBeUndefined();
  });

  it('applies canonical values, never clobbers by default, preserves updatedAt, and audits', async () => {
    const before = await meta('a');
    const res = await handler(
      req({ ...base, apply: true, values: { a: 'shipped', b: 'wont_do', c: 'completed' } })
    );
    expect(json(res)).toMatchObject({ applied: true, write: 2, kept: 1 });
    const rows = (await ns.read('Todo', { ids: ['a', 'b', 'c'] })).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.resolution]))).toEqual({
      a: 'completed',
      b: 'wont_do',
      c: 'superseded'
    });
    expect((await meta('a'))?.updatedAt).toBe(before?.updatedAt);
    const audit = (await substrate.read(AUDIT_EVENT_TYPE, {})).rows;
    expect(audit.map((r) => r.kind)).toEqual(['field_backfilled']);
    expect(audit[0]?.details).toMatchObject({ ids: ['a', 'b'], idsTruncated: false });
  });

  it('refuses _system, whose keys and audit trail it would otherwise rewrite', async () => {
    const res = await handler(
      req({
        namespace: SYSTEM_NAMESPACE,
        type: 'Key',
        field: 'revokedAt',
        values: { k1: null },
        apply: true,
        overwrite: true
      })
    );
    expect(res.status).toBe(403);
    expect(json(res)).toMatchObject({ code: 'forbidden_namespace' });
  });

  it('overwrite: true replaces an existing value', async () => {
    await handler(req({ ...base, apply: true, overwrite: true, values: { c: 'completed' } }));
    expect((await ns.read('Todo', { id: 'c' })).rows[0]?.resolution).toBe('completed');
  });

  it('refuses the whole request when any value is outside the vocabulary', async () => {
    const res = await handler(req({ ...base, apply: true, values: { a: 'completed', b: 'nope' } }));
    expect(res.status).toBe(400);
    expect(json(res)).toMatchObject({ code: 'invalid_values' });
    expect((await ns.read('Todo', { id: 'a' })).rows[0]?.resolution).toBeUndefined();
  });

  it('refuses a readonly field', async () => {
    const res = await handler(req({ ...base, field: 'shortId', values: { a: 1 } }));
    expect(json(res)).toMatchObject({ code: 'not_backfillable' });
  });
});
