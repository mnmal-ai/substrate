import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { describe, expect, it } from 'vitest';
import { ADMIN, bootGated, PROPOSER } from './_gate.js';

const typeCreate = (extra: Record<string, unknown>) => ({
  'app/createTypeProposal': {
    params: {
      typeName: 'X',
      fieldsJson: '{}',
      proposedAt: new Date(),
      proposedReason: '',
      applied: false,
      supersededByCode: false,
      archived: false,
      ...extra
    },
    fields: { id: true }
  }
});

describe('decision fields on proposal records', () => {
  it('an ungated proposal ends applied with no decision', async () => {
    const { engine } = await bootGated();
    const env = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'app/propose_type': {
          params: { typeName: 'Note', fields: { t: { kind: 'scalar', type: 'string' } } },
          fields: { id: true, applied: true, status: true, decidedBy: true, decidedAt: true }
        }
      }
    });
    expect(env.errors).toBeUndefined();
    const row = env.data?.['app/propose_type'] as Record<string, unknown>;
    expect(row).toMatchObject({ applied: true, status: 'applied' });
    // A never-written nullable field reads as absent on memory and null on Postgres.
    expect(row.decidedBy ?? null).toBeNull();
    expect(row.decidedAt ?? null).toBeNull();
  });

  it.each([
    ['status', 'awaiting'],
    ['decidedBy', 'someone'],
    ['decidedAt', new Date()],
    ['decisionReason', 'because']
  ])('refuses a client create or update that sets %s', async (f, value) => {
    const { engine } = await bootGated();
    const create = await engine.mutate({ ctx: ADMIN, frame: typeCreate({ [f]: value }) });
    expect(create.errors?.[0]?.code).toBe('client_supplied_server_field');

    const ok = await engine.mutate({ ctx: ADMIN, frame: typeCreate({}) });
    const id = (ok.data?.['app/createTypeProposal'] as { id: string } | undefined)?.id;
    const update = await engine.mutate({
      ctx: ADMIN,
      frame: {
        'app/updateTypeProposal': { params: { id, [f]: value }, fields: { id: true } }
      }
    });
    expect(update.errors?.[0]?.code).toBe('client_supplied_server_field');
  });

  it('refuses a decision field inside a mutate array', async () => {
    const { engine } = await bootGated();
    const env = await engine.mutate({
      ctx: ADMIN,
      frame: {
        'app/createTypeProposal': [typeCreate({ status: 'awaiting' })['app/createTypeProposal']]
      }
    });
    expect(env.errors?.[0]?.code).toBe('client_supplied_server_field');
  });

  it('refuses a client write that sets gated on a NamespaceProposal', async () => {
    const { engine } = await bootGated();
    const env = await engine.mutate({
      ctx: ADMIN,
      frame: {
        '_system_proposals/createNamespaceProposal': {
          params: {
            ns: 'x',
            proposedAt: new Date(),
            proposedReason: '',
            applied: false,
            supersededByCode: false,
            archived: false,
            gated: true
          },
          fields: { id: true }
        }
      }
    });
    expect(env.errors?.[0]?.code).toBe('client_supplied_server_field');
  });

  it('a row stored before the gate, with no status, still replays', async () => {
    const app = new MemoryDataset({ namespace: 'app' });
    await app.write('TypeProposal', [
      {
        id: 'old',
        typeName: 'Legacy',
        fieldsJson: JSON.stringify({ t: { kind: 'scalar', type: 'string' } }),
        proposedBy: 'home',
        proposedAt: new Date(),
        proposedReason: '',
        applied: true,
        appliedAt: new Date(),
        supersededByCode: false,
        archived: false
      }
    ]);
    const { engine } = await bootGated({}, [
      app,
      new MemoryDataset({ namespace: '_system_proposals' })
    ]);
    expect(engine.schemaFor('app').types.Legacy).toBeDefined();
  });
});
