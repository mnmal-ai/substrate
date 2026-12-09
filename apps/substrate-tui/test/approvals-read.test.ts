import type { QualifiedFrame } from '@mnmal-ai/substrate/client';
import type { PackEnvelope, Schema } from '@mnmal-ai/substrate/sdk';
import { describe, expect, it } from 'vitest';
import {
  CONTROL_NS,
  DECIDED_ROWS,
  decideFrame,
  gateOf,
  MAX_ROWS,
  type ProposalRow,
  proposalNamespaces,
  readDecided,
  readWaiting
} from '../src/approvals/read.js';

type Frames = Record<string, { params?: Record<string, unknown>; fields?: unknown }>;
const env = (
  data: Record<string, unknown>,
  extra: Partial<PackEnvelope> & { errors?: unknown } = {}
): PackEnvelope => ({ schemaVersion: 'v', data, shapes: {}, ...extra }) as PackEnvelope;

/** A fake server: answers each asked key from `answer`, and records every frame. */
function recorder(answer: (key: string, params: Record<string, unknown>) => unknown[] = () => []) {
  const frames: Frames[] = [];
  const run = async (frame: QualifiedFrame) => {
    const f = frame as unknown as Frames;
    frames.push(f);
    return env(
      Object.fromEntries(Object.entries(f).map(([k, v]) => [k, answer(k, v.params ?? {})]))
    );
  };
  return { run, frames };
}
const where = (f: Frames | undefined, key: string) =>
  (f?.[key]?.params?.where ?? {}) as Record<string, unknown>;

const ID = '01a258ba-3f7c-72b2-93f7-9674ec9450f8';
const typeDef = { types: { TypeProposal: {} } } as unknown as Schema;

describe('proposalNamespaces', () => {
  it('takes the namespaces declaring TypeProposal, sorted, without the control plane', () => {
    const schema = {
      shop: typeDef,
      app: typeDef,
      notes: { types: { Note: {} } } as unknown as Schema,
      [CONTROL_NS]: typeDef
    };
    expect(proposalNamespaces(schema)).toEqual(['app', 'shop']);
  });
});

describe('readWaiting', () => {
  it('asks each record type for live waiting rows only', async () => {
    const r = recorder();
    await readWaiting(r.run, ['app']);
    const f = r.frames[0];
    expect(Object.keys(f ?? {}).sort()).toEqual([
      '_system_proposals/ActionProposal',
      '_system_proposals/NamespaceProposal',
      'app/FieldProposal',
      'app/TypeProposal'
    ]);
    for (const k of [
      'app/TypeProposal',
      'app/FieldProposal',
      '_system_proposals/NamespaceProposal'
    ]) {
      expect(where(f, k)).toEqual({
        status: { eq: 'awaiting' },
        archived: { eq: false },
        supersededByCode: { eq: false }
      });
    }
    expect(where(f, '_system_proposals/ActionProposal')).toEqual({
      status: { eq: 'earned' },
      archived: { eq: false }
    });
  });

  it('maps each kind to a row', async () => {
    const at = '2026-01-02T03:04:05.000Z';
    const r = recorder((k) => {
      const base = { id: ID, proposedBy: 'agent-a@box', proposedAt: at, status: 'awaiting' };
      if (k === 'app/TypeProposal')
        return [{ ...base, typeName: 'Shipment', proposedReason: 'why', fieldsJson: '{}' }];
      if (k === 'app/FieldProposal')
        return [{ ...base, targetType: 'Order', fieldName: 'carrier' }];
      if (k.endsWith('NamespaceProposal')) return [{ ...base, ns: 'billing' }];
      return [
        {
          ...base,
          status: 'earned',
          targetNamespace: 'app',
          targetType: 'Todo',
          name: 'start',
          uses: 5
        }
      ];
    });
    const { rows } = await readWaiting(r.run, ['app']);
    const by = (kind: string) => rows.find((x) => x.kind === kind) as ProposalRow;
    expect(by('type')).toMatchObject({
      id: ID,
      group: 'app',
      decideIn: 'app',
      name: 'Shipment',
      reason: 'why',
      proposedBy: 'agent-a@box',
      proposedAt: Date.parse(at),
      uses: null
    });
    expect(by('type').def.fieldsJson).toBe('{}');
    expect(by('field')).toMatchObject({ group: 'app', decideIn: 'app', name: 'Order.carrier' });
    expect(by('namespace')).toMatchObject({
      group: CONTROL_NS,
      decideIn: CONTROL_NS,
      name: 'billing'
    });
    expect(by('word')).toMatchObject({
      group: 'app',
      decideIn: CONTROL_NS,
      name: 'Todo.start',
      uses: 5,
      reason: null
    });
  });

  it('turns a refused frame key into a note and keeps the others', async () => {
    const run = async () =>
      env(
        {
          'app/TypeProposal': [
            { id: ID, typeName: 'Shipment', proposedBy: 'a', status: 'awaiting' }
          ],
          '_system_proposals/NamespaceProposal': [],
          '_system_proposals/ActionProposal': []
        },
        { errors: [{ code: 'policy_denied', message: 'no', path: ['app/FieldProposal'] }] }
      );
    const out = await readWaiting(run, ['app']);
    expect(out.notes.app).toBe('policy_denied: no');
    expect(out.rows.map((x) => x.name)).toEqual(['Shipment']);
  });

  it('pages a key to its end', async () => {
    const frames: Frames[] = [];
    const run = async (frame: QualifiedFrame) => {
      const f = frame as unknown as Frames;
      frames.push(f);
      const cursor = f['app/TypeProposal']?.params?.cursor;
      const data: Record<string, unknown> = {};
      for (const k of Object.keys(f)) data[k] = [];
      if ('app/TypeProposal' in f) {
        data['app/TypeProposal'] = [
          { id: cursor === undefined ? 'one' : 'two', typeName: 'T', proposedBy: 'a' }
        ];
      }
      return env(data, {
        _pagination: {
          'app/TypeProposal':
            cursor === undefined ? { hasMore: true, nextCursor: 'c1' } : { hasMore: false }
        }
      });
    };
    const out = await readWaiting(run, ['app']);
    expect(out.rows.map((x) => x.id)).toEqual(['one', 'two']);
    expect(frames).toHaveLength(2);
    // The second request asks only for the key that had more, with its cursor.
    expect(Object.keys(frames[1] ?? {})).toEqual(['app/TypeProposal']);
    expect(frames[1]?.['app/TypeProposal']?.params?.cursor).toBe('c1');
    expect(out.truncated).toEqual([]);
  });

  it('stops at the cap and says which group was cut', async () => {
    let n = 0;
    const run = async (frame: QualifiedFrame) => {
      const f = frame as unknown as Frames;
      const data: Record<string, unknown> = {};
      for (const k of Object.keys(f)) data[k] = [];
      const page = Array.from({ length: 400 }, () => ({
        id: `r${n++}`,
        typeName: 'T',
        proposedBy: 'a'
      }));
      if ('app/TypeProposal' in f) data['app/TypeProposal'] = page;
      return env(data, {
        _pagination: { 'app/TypeProposal': { hasMore: true, nextCursor: `c${n}` } }
      });
    };
    const out = await readWaiting(run, ['app']);
    expect(out.rows).toHaveLength(MAX_ROWS);
    expect(out.truncated).toEqual(['app']);
  });
});

describe('readDecided', () => {
  it('asks for the newest decided rows, and for words only promoted and withdrawn', async () => {
    const r = recorder();
    await readDecided(r.run, ['app']);
    const f = r.frames[0];
    expect(r.frames).toHaveLength(1);
    for (const k of Object.keys(f ?? {})) {
      expect(f?.[k]?.params?.limit).toBe(DECIDED_ROWS);
      expect(f?.[k]?.params?.orderBy).toEqual([{ decidedAt: 'desc' }]);
      expect(where(f, k).decidedAt).toEqual({ neq: null });
    }
    expect(where(f, 'app/TypeProposal').status).toEqual({
      in: ['applied', 'rejected', 'withdrawn']
    });
    const words = where(f, '_system_proposals/ActionProposal');
    expect(words.status).toEqual({ in: ['promoted', 'withdrawn'] });
    expect('archived' in words).toBe(false);
  });

  it('drops a row with no decision time and does not page', async () => {
    const run = async (frame: QualifiedFrame) =>
      env(
        Object.fromEntries(
          Object.keys(frame).map((k) => [
            k,
            k === 'app/TypeProposal'
              ? [
                  { id: 'a', typeName: 'A', status: 'applied', decidedAt: null },
                  {
                    id: 'b',
                    typeName: 'B',
                    status: 'rejected',
                    decidedAt: '2026-01-02T00:00:00Z',
                    decidedBy: 'owner-b@box',
                    decisionReason: 'no'
                  }
                ]
              : []
          ])
        ),
        { _pagination: { 'app/TypeProposal': { hasMore: true, nextCursor: 'x' } } }
      );
    const out = await readDecided(run, ['app']);
    expect(out.rows.map((x) => x.id)).toEqual(['b']);
    expect(out.rows[0]).toMatchObject({ decidedBy: 'owner-b@box', decisionReason: 'no' });
  });
});

describe('gateOf', () => {
  const doc = (gatedNamespaces: unknown, newNamespacesWait: boolean) => ({
    approvalGate: { gatedNamespaces, newNamespacesWait, approveCapability: 'substrate.approve' }
  });
  it('is on for a listed namespace, every namespace, or waiting new namespaces', () => {
    expect(gateOf(doc(['app'], false))).toEqual({ on: true, capability: 'substrate.approve' });
    expect(gateOf(doc('every namespace', false))?.on).toBe(true);
    expect(gateOf(doc([], true))?.on).toBe(true);
    expect(gateOf(doc([], false))?.on).toBe(false);
  });
  it('is null for a document without the section', () => {
    expect(gateOf('x')).toBeNull();
    expect(gateOf({})).toBeNull();
  });
});

describe('decideFrame', () => {
  const row = (over: Partial<ProposalRow>): ProposalRow => ({
    kind: 'type',
    id: ID,
    group: 'app',
    decideIn: 'app',
    name: 'Shipment',
    proposedBy: 'agent-a@box',
    proposedAt: null,
    reason: null,
    status: 'awaiting',
    uses: null,
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    def: {},
    ...over
  });
  const fields = {
    id: true,
    status: true,
    decidedBy: true,
    decidedAt: true,
    resultingSchemaVersion: true
  };
  it('approves a type in its namespace by id', () => {
    expect(decideFrame(row({}), 'approve')).toEqual({
      'app/approve_proposal': { params: { id: ID }, fields }
    });
  });
  it('rejects a field with the reason', () => {
    expect(decideFrame(row({ kind: 'field' }), 'reject', 'not needed')).toEqual({
      'app/reject_proposal': { params: { id: ID, reason: 'not needed' }, fields }
    });
  });
  it('decides a namespace on the control plane', () => {
    const f = decideFrame(row({ kind: 'namespace', decideIn: CONTROL_NS }), 'approve');
    expect(Object.keys(f)).toEqual(['_system_proposals/approve_proposal']);
    // A NamespaceProposal has no resultingSchemaVersion to ask for.
    expect((f as Frames)['_system_proposals/approve_proposal']?.fields).toEqual({
      id: true,
      status: true,
      decidedBy: true,
      decidedAt: true
    });
  });
  it('never sends a reason for a word', () => {
    const f = decideFrame(row({ kind: 'word', decideIn: CONTROL_NS }), 'approve', 'x') as Frames;
    expect(f['_system_proposals/approve_proposal']?.params).toEqual({ id: ID });
  });
});
