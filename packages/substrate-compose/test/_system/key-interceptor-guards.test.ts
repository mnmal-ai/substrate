/**
 * The key mutations are reachable through plain `mutate` as well as the
 * `/_system/keys` routes, so the guards that must hold whatever the caller
 * asked for live in the interceptors: no write may leave zero active admins,
 * and no write may store a grant that will not parse. And a write to an OLD,
 * already-revoked row of a rotated kid must not touch the live key's cache entry.
 */

import { MemoryEdgesStore, Registry } from '@mnmal-ai/substrate-core';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext, ResolverArgs, Row } from '@mnmal-ai/substrate-types';
import { describe, expect, it } from 'vitest';
import { installSystemNamespace } from '../../src/_system/install.js';
import { SYSTEM_NAMESPACE } from '../../src/_system/types.js';
import { edPublicPem } from './key-fixtures.js';

const CTX = {
  identity: {
    kind: 'agent',
    id: 'admin@test',
    agentKeyId: 'admin@test',
    kid: 'admin@test',
    capabilities: ['admin'],
    namespaces: ['*']
  },
  now: new Date()
} as unknown as RequestContext;

async function setup() {
  const store = new MemoryDataset({ namespace: SYSTEM_NAMESPACE });
  const registry = new Registry();
  const { keyRegistry } = await installSystemNamespace({
    registry,
    dataset: store,
    edges: new MemoryEdgesStore({ now: () => new Date() })
  });
  const call = (op: string, params: Record<string, unknown>) =>
    registry.get(op)?.resolver(CTX, { params, dataset: store } as unknown as ResolverArgs);
  const create = async (kid: string, overrides: Record<string, unknown> = {}) =>
    (await call('createKey', {
      kid,
      name: kid,
      algorithm: 'EdDSA',
      publicKey: edPublicPem(),
      namespaces: '*',
      capabilities: 'read,mutate,admin',
      revokedAt: null,
      ...overrides
    })) as Row;
  return { store, keyRegistry, registry, call, create };
}

const LATER = new Date(Date.now() - 1000).toISOString();

describe('_system key interceptors — kid and name text', () => {
  it('createKey refuses a kid or a name holding a control or bidi character', async () => {
    const { create, store } = await setup();
    await expect(create('ops\u001b[2K\u001b[1A')).rejects.toMatchObject({ code: 'invalid_kid' });
    await expect(create('ops\nadmin@test')).rejects.toMatchObject({ code: 'invalid_kid' });
    await expect(create('ci@test', { name: 'claude\u202enimda' })).rejects.toMatchObject({
      code: 'invalid_key_name'
    });
    await expect(create('ci@test', { name: 'x'.repeat(129) })).rejects.toMatchObject({
      code: 'invalid_key_name'
    });
    expect((await store.read('Key', {})).rows).toHaveLength(0);
  });

  it('updateKey refuses such a new name, and leaves a write that sets no name alone', async () => {
    const { call, create, store } = await setup();
    await create('root@test');
    const row = await create('ci@test', { capabilities: 'read' });
    // A row stored before the rule: its name is not re-checked by a later write.
    await store.write('Key', [{ ...row, name: 'old\u200bname' }], {
      identity: { kind: 'agent', id: 'seed' },
      now: new Date()
    });
    await expect(call('updateKey', { id: row.id, name: 'ci\u0007' })).rejects.toMatchObject({
      code: 'invalid_key_name'
    });
    await expect(
      call('updateKey', { id: row.id, capabilities: 'read,mutate' })
    ).resolves.toBeDefined();
    await expect(call('updateKey', { id: row.id, name: 'CI runner' })).resolves.toBeDefined();
  });
});

describe('_system key interceptors — lockout guard', () => {
  it('refuses updateManyKey and deleteManyKey: by filter would skip every guard here', async () => {
    const { call, create, keyRegistry } = await setup();
    await create('root@test');
    const where = { kid: { eq: 'root@test' } };
    await expect(call('updateManyKey', { where, set: { revokedAt: LATER } })).rejects.toMatchObject(
      { code: 'capability_unsupported' }
    );
    await expect(call('deleteManyKey', { where })).rejects.toMatchObject({
      code: 'capability_unsupported'
    });
    expect(keyRegistry.lookup('root@test')).not.toBeNull();
  });

  it('refuses revoking the last active admin key through updateKey', async () => {
    const { call, create, keyRegistry } = await setup();
    const admin = await create('root@test');
    await expect(call('updateKey', { id: admin.id, revokedAt: LATER })).rejects.toMatchObject({
      code: 'last_active_admin'
    });
    expect(keyRegistry.lookup('root@test')).not.toBeNull();
  });

  it('writes nothing when updateKey names an id that matches no key', async () => {
    // The grant and last-admin checks need the stored row, so they are skipped
    // here. That is safe only while the update itself refuses a missing row.
    const { call, create, store, keyRegistry } = await setup();
    const admin = await create('root@test');
    const stored = async () => JSON.stringify((await store.read('Key', {})).rows);
    const before = await stored();
    for (const params of [
      { id: 'no-such-id', namespaces: 'notes:', capabilities: 'admin', revokedAt: null },
      { id: 'no-such-id', revokedAt: LATER }
    ]) {
      await expect(call('updateKey', params)).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(await stored()).toBe(before);
    expect(keyRegistry.lookup('root@test')).not.toBeNull();
    expect(admin.id).not.toBe('no-such-id');
  });

  it('refuses dropping admin from the last active admin key', async () => {
    const { call, create } = await setup();
    const admin = await create('root@test');
    await expect(
      call('updateKey', { id: admin.id, capabilities: 'read,mutate' })
    ).rejects.toMatchObject({ code: 'last_active_admin' });
  });

  it('refuses deleting the last active admin key', async () => {
    const { call, create } = await setup();
    const admin = await create('root@test');
    await expect(call('deleteKey', { id: admin.id })).rejects.toMatchObject({
      code: 'last_active_admin'
    });
  });

  it('allows revoking an admin while another stays active', async () => {
    const { call, create, keyRegistry } = await setup();
    const a = await create('a@test');
    await create('b@test');
    await call('updateKey', { id: a.id, revokedAt: LATER });
    expect(keyRegistry.lookup('a@test')).toBeNull();
  });

  it('of two concurrent revokes of the last two admins, refuses one', async () => {
    const { call, create, keyRegistry } = await setup();
    const a = await create('a@test');
    const b = await create('b@test');
    const results = await Promise.allSettled([
      call('updateKey', { id: a.id, revokedAt: LATER }),
      call('updateKey', { id: b.id, revokedAt: LATER })
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const live = ['a@test', 'b@test'].filter((k) => keyRegistry.lookup(k) !== null);
    expect(live).toHaveLength(1);
  });
});

describe('_system key interceptors — grant parsing', () => {
  it('refuses storing a grant that will not parse', async () => {
    const { call, create } = await setup();
    await create('root@test');
    const agent = await create('agent@test', { capabilities: 'read' });
    await expect(call('updateKey', { id: agent.id, namespaces: 'notes:' })).rejects.toMatchObject({
      code: 'invalid_grant_entry'
    });
    await expect(create('bad@test', { namespaces: 'notes:' })).rejects.toMatchObject({
      code: 'invalid_grant_entry'
    });
  });
});

describe('_system key interceptors — rotated kid', () => {
  async function rotated() {
    const ctx = await setup();
    await ctx.create('root@test');
    const old = await ctx.create('agent@test', { capabilities: 'read' });
    await ctx.call('updateKey', { id: old.id, revokedAt: LATER });
    const newKey = edPublicPem();
    await ctx.create('agent@test', { capabilities: 'read', publicKey: newKey });
    expect(ctx.keyRegistry.lookup('agent@test')?.publicKey).toBe(newKey);
    return { ...ctx, old, newKey };
  }

  it('deleting the old revoked row keeps the live key', async () => {
    const { call, keyRegistry, old, newKey } = await rotated();
    await call('deleteKey', { id: old.id });
    expect(keyRegistry.lookup('agent@test')?.publicKey).toBe(newKey);
  });

  it('renaming the old revoked row keeps the live key', async () => {
    const { call, keyRegistry, old, newKey } = await rotated();
    await call('updateKey', { id: old.id, name: 'retired' });
    expect(keyRegistry.lookup('agent@test')?.publicKey).toBe(newKey);
  });
});

describe('_system key interceptors — revokedAt', () => {
  const FUTURE = new Date(Date.now() + 60 * 60_000).toISOString();

  it('refuses a future revokedAt on create and update: the live-kid index would read it as revoked', async () => {
    const { call, create, store } = await setup();
    await create('root@test');
    await expect(create('later@test', { revokedAt: FUTURE })).rejects.toMatchObject({
      code: 'invalid_params'
    });
    const other = await create('other@test');
    await expect(call('updateKey', { id: other.id, revokedAt: FUTURE })).rejects.toMatchObject({
      code: 'invalid_params'
    });
    const { rows } = await store.read('Key', { id: other.id as string });
    expect(rows[0]?.revokedAt ?? null).toBeNull();
  });

  it('accepts a revokedAt of now or in the past', async () => {
    const { call, create } = await setup();
    await create('root@test');
    const a = await create('a@test');
    await expect(
      call('updateKey', { id: a.id, revokedAt: new Date().toISOString() })
    ).resolves.toBeTruthy();
    await expect(create('b@test', { revokedAt: LATER })).resolves.toBeTruthy();
  });
});

describe('_system key interceptors — re-key', () => {
  const newPem = () => edPublicPem();

  it('announces the inserted row as well as the revoke, so key subscribers see both', async () => {
    const { store, registry, create } = await setup();
    await create('root@test');
    const target = await create('agent@test', { capabilities: 'read' });
    const events: Array<{ id: unknown; operation: string }> = [];
    await registry.get('updateKey')?.resolver(CTX, {
      params: { id: target.id, publicKey: newPem() },
      dataset: store,
      onWrite: (e: { id: unknown; operation: string }) => events.push(e)
    } as unknown as ResolverArgs);
    expect(events.map((e) => e.operation).sort()).toEqual(['create', 'update']);
    expect(events.find((e) => e.operation === 'update')?.id).toBe(target.id);
    expect(events.find((e) => e.operation === 'create')?.id).not.toBe(target.id);
  });
});
