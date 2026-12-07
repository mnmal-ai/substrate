import { MemoryEdgesStore, Registry } from '@mnmal-ai/substrate-core';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext } from '@mnmal-ai/substrate-types';
import { describe, expect, it } from 'vitest';
import { createNoopPubSub } from '../src/config.js';
import { makeProposeFieldResolver } from '../src/propose-field-resolver.js';
import { makeProposeTypeResolver } from '../src/propose-type-resolver.js';
import { RegistryStore } from '../src/registry-store.js';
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
    expect(ok.errors).toBeUndefined();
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

  it.each([
    ['status', 'awaiting'],
    ['decidedBy', 'someone'],
    ['decidedAt', new Date()],
    ['decisionReason', 'because'],
    ['gated', true]
  ])('refuses a client write that sets %s on a NamespaceProposal', async (f, value) => {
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
            [f]: value
          },
          fields: { id: true }
        }
      }
    });
    expect(env.errors?.[0]?.code).toBe('client_supplied_server_field');
  });

  it('an ungated propose_namespace ends applied', async () => {
    const { engine } = await bootGated({}, [
      new MemoryDataset({ namespace: 'app' }),
      new MemoryDataset({ namespace: '_system_proposals' }),
      new MemoryDataset({ namespace: 'tenant-x' })
    ]);
    const env = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        '_system_proposals/propose_namespace': {
          params: { ns: 'tenant-x', proposedReason: 'r' },
          fields: { id: true, applied: true, status: true }
        }
      }
    });
    expect(env.errors).toBeUndefined();
    expect(env.data?.['_system_proposals/propose_namespace']).toMatchObject({
      applied: true,
      status: 'applied'
    });
  });

  it.each([
    ['status', 'awaiting'],
    ['decidedBy', 'someone'],
    ['decidedAt', new Date()],
    ['decisionReason', 'because']
  ])('refuses a client write that sets %s on a FieldProposal', async (f, value) => {
    const { engine } = await bootGated();
    const env = await engine.mutate({
      ctx: ADMIN,
      frame: {
        'app/createFieldProposal': {
          params: {
            targetType: 'T',
            fieldName: 'f',
            fieldSpecJson: '{}',
            proposedAt: new Date(),
            proposedReason: '',
            applied: false,
            supersededByCode: false,
            archived: false,
            [f]: value
          },
          fields: { id: true }
        }
      }
    });
    expect(env.errors?.[0]?.code).toBe('client_supplied_server_field');
  });

  it('an ungated propose_field ends applied', async () => {
    const { engine } = await bootGated();
    const type = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'app/propose_type': {
          params: { typeName: 'Note', fields: { t: { kind: 'scalar', type: 'string' } } },
          fields: { id: true }
        }
      }
    });
    expect(type.errors).toBeUndefined();
    const env = await engine.mutate({
      ctx: PROPOSER,
      frame: {
        'app/propose_field': {
          params: {
            targetType: 'Note',
            fieldName: 'color',
            fieldSpec: { kind: 'scalar', type: 'string', nullable: true }
          },
          fields: { id: true, applied: true, status: true }
        }
      }
    });
    expect(env.errors).toBeUndefined();
    expect(env.data?.['app/propose_field']).toMatchObject({ applied: true, status: 'applied' });
  });

  describe('with no engine wired', () => {
    const NS = 'fashion';
    const ctx: RequestContext = {
      identity: { id: 'a', tokenId: 'a', grants: { [NS]: ['substrate.propose'] } },
      namespace: NS,
      operation: 'mutate',
      now: new Date(),
      headers: {},
      meta: {}
    };
    const wire = () => {
      const registry = new Registry();
      const dataset = new MemoryDataset({ namespace: NS });
      const edges = new MemoryEdgesStore({ now: () => new Date() });
      const registryStore = new RegistryStore();
      registryStore.set(NS, { registry, dataset, edges });
      return {
        namespace: NS,
        ownedNamespaces: new Set([NS]),
        registryStore,
        dataset,
        edges,
        pubsub: createNoopPubSub(),
        channelFor: (ns: string) => `c_${ns}`
      };
    };

    it('propose_type and propose_field return rows with status applied', async () => {
      const deps = wire();
      const type = await makeProposeTypeResolver(deps)(ctx, {
        params: { typeName: 'Dress', fields: { name: { kind: 'scalar', type: 'string' } } }
      });
      expect(type.status).toBe('applied');
      const field = await makeProposeFieldResolver(deps)(ctx, {
        params: {
          targetType: 'Dress',
          fieldName: 'color',
          fieldSpec: { kind: 'scalar', type: 'string' }
        }
      });
      expect(field.status).toBe('applied');
    });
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
