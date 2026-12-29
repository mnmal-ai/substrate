/**
 * `_system` admin + register route tests (spec §5.12).
 *
 * Coverage:
 *   - POST /substrate/v1/_system/invites — admin gate, body validation, ttl band.
 *   - POST /substrate/v1/_system/register — happy path, race safety, bad algorithm,
 *     PEM parse failures, expired / missing / consumed invites, rate limiter.
 *   - End-to-end: mint invite → register → sign JWT with the returned kid →
 *     the binary honours the new identity.
 */

import { generateKeyPairSync } from 'node:crypto';
import {
  AUDIT_EVENT_TYPE,
  type AuthConfig,
  type ComposeResult,
  compose,
  createRateLimiter,
  INVITE_TYPE,
  inviteRowId,
  KEY_TYPE,
  type RateLimiter,
  SYSTEM_NAMESPACE,
  signEdDSA,
  signHs256
} from '@mnmal-ai/substrate-compose';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { MemorySubstrateServer } from '@mnmal-ai/substrate-server-memory';
import type { PackEnvelope, SubstrateResponse } from '@mnmal-ai/substrate-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixturePlugin } from './_fixtures/fixture-plugin.js';

const ADMIN_CAP = 'admin';
const SECRET = 'dispatch-b-secret';
const FILE_KID = 'file-k1';

const authCfg: AuthConfig = {
  keys: [{ kid: FILE_KID, alg: 'HS256', publicKey: SECRET }],
  adminCapability: ADMIN_CAP
};

function bodyToString(res: SubstrateResponse): string {
  const b = res.body;
  if (b === undefined || b === null) return '';
  if (typeof b === 'string') return b;
  if (Buffer.isBuffer(b)) return b.toString('utf8');
  if (b instanceof Uint8Array) return Buffer.from(b).toString('utf8');
  return '';
}

function jsonBody<T>(res: SubstrateResponse): T {
  return JSON.parse(bodyToString(res)) as T;
}

function mkFileToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  return signHs256({ sub: 'tester', exp: now + 60, ...claims }, SECRET, { kid: FILE_KID });
}

function adminToken(): string {
  return mkFileToken({ capabilities: [ADMIN_CAP, 'read', 'mutate'], ns: ['*'] });
}

function nonAdminToken(): string {
  return mkFileToken({ capabilities: ['read', 'mutate'], ns: ['*'] });
}

interface Ctx {
  server: MemorySubstrateServer;
  composed: ComposeResult;
  substrateDataset: MemoryDataset;
  rateLimiter: RateLimiter;
}

async function mkServer(
  overrides: {
    rateLimiter?: RateLimiter;
    acceptedAlgorithms?: AuthConfig['acceptedAlgorithms'];
  } = {}
): Promise<Ctx> {
  const server = new MemorySubstrateServer();
  const dataset = new MemoryDataset({ namespace: 'default' });
  const substrateDataset = new MemoryDataset({ namespace: SYSTEM_NAMESPACE });
  const rateLimiter =
    overrides.rateLimiter ?? createRateLimiter({ maxRequests: 100, windowMs: 60_000 });
  const composed = await compose({
    systemActor: 'test',
    server,
    dataset,
    datasets: { [SYSTEM_NAMESPACE]: substrateDataset },
    auth: {
      ...authCfg,
      ...(overrides.acceptedAlgorithms !== undefined
        ? { acceptedAlgorithms: overrides.acceptedAlgorithms }
        : {})
    },
    registerRateLimiter: rateLimiter,
    coordinators: [fixturePlugin]
  });
  await server.start();
  return { server, composed, substrateDataset, rateLimiter };
}

async function post(
  ctx: Ctx,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<SubstrateResponse> {
  return ctx.server.inject({
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: Buffer.from(JSON.stringify(body))
  });
}

async function postAdmin(
  ctx: Ctx,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<SubstrateResponse> {
  return post(ctx, path, body, { authorization: `Bearer ${adminToken()}`, ...extraHeaders });
}

function edPem(): { publicKeyPem: string; privateKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  };
}

function rsaPem(): string {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

// ---------------------------------------------------------------------------
// POST /substrate/v1/_system/invites
// ---------------------------------------------------------------------------

describe('POST /substrate/v1/_system/invites', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });

  it('admin + valid body → 201 with code, expiresAt, namespaces, capabilities', async () => {
    ctx = await mkServer();
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', {
      namespaces: ['default', 'other'],
      capabilities: ['read'],
      ttlMs: 3600_000,
      allowUnknownNs: true
    });
    expect(res.status).toBe(201);
    const body = jsonBody<{
      code: string;
      expiresAt: string;
      namespaces: Array<string>;
      capabilities: Array<string>;
    }>(res);
    expect(body.code.length).toBeGreaterThan(20);
    expect(body.namespaces).toEqual(['default', 'other']);
    expect(body.capabilities).toEqual(['read']);
    // expiresAt must parse to a future timestamp.
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    // The row id is a UUID derived from the code: a store that enforces UUID ids takes it,
    // and the code itself is not stored.
    const inviteRead = await ctx.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(body.code) });
    expect(inviteRead.rows).toHaveLength(1);
    expect(inviteRead.rows[0]?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(JSON.stringify(inviteRead.rows[0])).not.toContain(body.code);
  });

  it('non-admin → 403', async () => {
    ctx = await mkServer();
    const res = await post(
      ctx,
      '/substrate/v1/_system/invites',
      { namespaces: ['default'], capabilities: ['read'] },
      { authorization: `Bearer ${nonAdminToken()}` }
    );
    expect(res.status).toBe(403);
  });

  it('missing body → 400', async () => {
    ctx = await mkServer();
    const res = await ctx.server.inject({
      method: 'POST',
      path: '/substrate/v1/_system/invites',
      headers: {
        authorization: `Bearer ${adminToken()}`,
        'content-type': 'application/json'
      },
      body: Buffer.alloc(0)
    });
    expect(res.status).toBe(400);
    const body = jsonBody<{ code: string }>(res);
    expect(body.code).toBe('invalid_body');
  });

  it('empty namespaces → 400', async () => {
    ctx = await mkServer();
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', {
      namespaces: [],
      capabilities: ['read']
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('invalid_namespaces');
  });

  it('ttlMs greater than 30 days → 400', async () => {
    ctx = await mkServer();
    const thirtyOneDays = 31 * 86_400_000;
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', {
      namespaces: ['default'],
      capabilities: ['read'],
      ttlMs: thirtyOneDays
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('invalid_ttl');
  });

  it('runs the POST /keys grant checks: admin opt-in, entry syntax, hosted namespaces', async () => {
    ctx = await mkServer();
    const mint = (body: Record<string, unknown>) =>
      postAdmin(ctx as Ctx, '/substrate/v1/_system/invites', body);
    const admin = await mint({ namespaces: ['default'], capabilities: ['admin'] });
    expect([admin.status, jsonBody<{ code: string }>(admin).code]).toEqual([
      400,
      'admin_requires_opt_in'
    ]);
    expect(
      (await mint({ namespaces: ['default'], capabilities: ['admin'], allowAdmin: true })).status
    ).toBe(201);
    const entry = await mint({ namespaces: ['default:'], capabilities: ['read'] });
    expect(jsonBody<{ code: string }>(entry).code).toBe('invalid_grant_entry');
    const unhosted = await mint({ namespaces: ['nosuchns'], capabilities: ['read'] });
    expect([unhosted.status, jsonBody<{ code: string }>(unhosted).code]).toEqual([
      422,
      'unknown_namespaces'
    ]);
  });

  it('ttlMs omitted → 24h default', async () => {
    ctx = await mkServer();
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', {
      namespaces: ['default'],
      capabilities: ['read']
    });
    expect(res.status).toBe(201);
    const body = jsonBody<{ expiresAt: string }>(res);
    const delta = new Date(body.expiresAt).getTime() - Date.now();
    // Default is 24h; allow generous slack for test wall-clock jitter.
    expect(delta).toBeGreaterThan(23 * 3600_000);
    expect(delta).toBeLessThanOrEqual(25 * 3600_000);
  });
});

describe('POST /substrate/v1/_system/invites — a substrate.invite key without admin', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });

  const INVITES = '/substrate/v1/_system/invites';
  /** Registers a key holding `namespaces` and returns headers signed by it. */
  async function inviter(
    c: Ctx,
    namespaces: string[] = ['_system:mutate+substrate.invite', 'default']
  ): Promise<Record<string, string>> {
    const { publicKeyPem, privateKeyPem } = edPem();
    const kid = `inviter-${namespaces.length}-${Math.random().toString(36).slice(2)}@host-a`;
    const reg = await postAdmin(c, '/substrate/v1/_system/keys', {
      kid,
      publicKey: publicKeyPem,
      algorithm: 'EdDSA',
      namespaces,
      capabilities: ['read', 'mutate']
    });
    expect(reg.status).toBe(201);
    const token = signEdDSA(
      {
        sub: kid,
        exp: Math.floor(Date.now() / 1000) + 60,
        ns: ['*'],
        capabilities: ['read', 'mutate', 'substrate.invite']
      },
      privateKeyPem,
      { kid }
    );
    return { authorization: `Bearer ${token}` };
  }
  const invites = async (c: Ctx) => (await c.substrateDataset.read(INVITE_TYPE, {})).rows;

  it('mints an invite inside its own grant → 201', async () => {
    ctx = await mkServer();
    const res = await post(
      ctx,
      INVITES,
      { namespaces: ['default'], capabilities: ['read', 'mutate'], kid: 'new-agent@host-a' },
      await inviter(ctx)
    );
    expect(res.status).toBe(201);
    expect(await invites(ctx)).toHaveLength(1);
  });

  it.each([
    ['another namespace', { namespaces: ['other'], capabilities: ['read'], allowUnknownNs: true }],
    ['a capability it lacks', { namespaces: ['default:read+extra'], capabilities: ['read'] }],
    ['every namespace', { namespaces: ['*'], capabilities: ['read'] }],
    [
      'its own mint capability',
      { namespaces: ['_system:mutate+substrate.invite'], capabilities: ['read'] }
    ],
    ['plain _system mutate', { namespaces: ['_system:mutate'], capabilities: ['read'] }],
    [
      'admin, opted in',
      { namespaces: ['default:read+admin'], capabilities: ['read'], allowAdmin: true }
    ],
    ['allowAdmin alone', { namespaces: ['default'], capabilities: ['read'], allowAdmin: true }],
    [
      'a life over 24 hours',
      { namespaces: ['default'], capabilities: ['read'], ttlMs: 86_400_000 + 60_000 }
    ]
  ])('refuses an invite for %s → 403, nothing written', async (_label, body) => {
    ctx = await mkServer();
    const res = await post(ctx, INVITES, body, await inviter(ctx));
    expect(res.status).toBe(403);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_exceeds_grant');
    expect(await invites(ctx)).toHaveLength(0);
  });

  it('a wildcard holder mints a named namespace, never the wildcard', async () => {
    ctx = await mkServer();
    const headers = await inviter(ctx, ['*:read+mutate+substrate.invite']);
    const wide = await post(ctx, INVITES, { namespaces: ['*'], capabilities: ['read'] }, headers);
    expect(wide.status).toBe(403);
    expect(jsonBody<{ code: string }>(wide).code).toBe('invite_exceeds_grant');
    expect(await invites(ctx)).toHaveLength(0);
    const named = await post(
      ctx,
      INVITES,
      { namespaces: ['default'], capabilities: ['read'] },
      headers
    );
    expect(named.status).toBe(201);
  });

  it('refuses a kid that a revoked key once held; an admin may reissue it', async () => {
    ctx = await mkServer();
    await seedKey(ctx, 'gone@host-a', true);
    const body = { namespaces: ['default'], capabilities: ['read'], kid: 'gone@host-a' };
    const res = await post(ctx, INVITES, body, await inviter(ctx));
    expect(res.status).toBe(403);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_exceeds_grant');
    expect(await invites(ctx)).toHaveLength(0);
    expect((await postAdmin(ctx, INVITES, body)).status).toBe(201);
  });

  it('one unredeemed invite per kid: a second is 409 until the first is redeemed, then 403', async () => {
    ctx = await mkServer();
    const headers = await inviter(ctx);
    const body = { namespaces: ['default'], capabilities: ['read'], kid: 'twice@host-a' };
    const first = await post(ctx, INVITES, body, headers);
    expect(first.status).toBe(201);
    const second = await post(ctx, INVITES, body, headers);
    expect(second.status).toBe(409);
    expect(jsonBody<{ code: string }>(second).code).toBe('kid_invite_pending');

    const redeemed = await post(ctx, '/substrate/v1/_system/register', {
      code: jsonBody<{ code: string }>(first).code,
      publicKey: edPem().publicKeyPem,
      keyName: 'twice',
      algorithm: 'EdDSA'
    });
    expect(redeemed.status, bodyToString(redeemed)).toBe(201);
    const revoked = await ctx.server.inject({
      method: 'PATCH',
      path: '/substrate/v1/_system/keys',
      headers: { authorization: `Bearer ${adminToken()}`, 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ kid: 'twice@host-a', revoke: true }))
    });
    expect(revoked.status).toBe(200);
    const third = await post(ctx, INVITES, body, headers);
    expect(third.status).toBe(403);
    expect(await invites(ctx)).toHaveLength(1);
  });

  it('_system mutate without the capability → 403', async () => {
    ctx = await mkServer();
    const res = await post(
      ctx,
      INVITES,
      { namespaces: ['default'], capabilities: ['read'] },
      await inviter(ctx, ['_system:mutate', 'default'])
    );
    expect(res.status).toBe(403);
    expect(await invites(ctx)).toHaveLength(0);
  });

  it('reaches nothing else on _system: keys, and reading or changing invites', async () => {
    ctx = await mkServer();
    const minted = await post(
      ctx,
      INVITES,
      { namespaces: ['default'], capabilities: ['read'] },
      await inviter(ctx)
    );
    expect(minted.status).toBe(201);
    const id = String((await invites(ctx))[0]?.id);

    const list = await ctx.server.inject({
      method: 'GET',
      path: '/substrate/v1/_system/keys',
      headers: await inviter(ctx)
    });
    expect(list.status).toBe(403);
    const register = await post(
      ctx,
      '/substrate/v1/_system/keys',
      {
        kid: 'x@host-a',
        publicKey: edPem().publicKeyPem,
        namespaces: ['default'],
        capabilities: ['read']
      },
      await inviter(ctx)
    );
    expect(register.status).toBe(403);

    const frames: Array<[string, Record<string, unknown>]> = [
      ['/substrate/v1/query', { '_system/Invite': { fields: { id: true } } }],
      ['/substrate/v1/query', { '_system/Key': { fields: { id: true } } }],
      [
        '/substrate/v1/mutate',
        { '_system/updateInvite': { params: { id, namespaces: '*' }, fields: { id: true } } }
      ],
      ['/substrate/v1/mutate', { '_system/deleteInvite': { params: { id }, fields: { id: true } } }]
    ];
    for (const [path, frame] of frames) {
      const res = await post(ctx, path, frame, await inviter(ctx));
      const out = jsonBody<{ data?: Record<string, unknown>; errors?: Array<{ code: string }> }>(
        res
      );
      expect(out.errors?.[0]?.code, JSON.stringify(frame)).toMatch(
        /^(policy_denied|unauthorized_)/
      );
      expect(Object.keys(out.data ?? {}), JSON.stringify(frame)).toHaveLength(0);
    }
    expect((await invites(ctx))[0]?.namespaces).toBe('default');
  });

  it('createInvite through plain mutate is held to the same bounds', async () => {
    ctx = await mkServer();
    const frame = (namespaces: string) => ({
      '_system/createInvite': {
        params: {
          id: `inv-${namespaces}`,
          namespaces,
          capabilities: 'read',
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        },
        fields: { id: true }
      }
    });
    const wide = await post(ctx, '/substrate/v1/mutate', frame('other'), await inviter(ctx));
    expect(jsonBody<{ errors?: Array<{ code: string }> }>(wide).errors?.[0]?.code).toBe(
      'invite_exceeds_grant'
    );
    const ok = await post(ctx, '/substrate/v1/mutate', frame('default'), await inviter(ctx));
    expect(jsonBody<{ errors?: unknown[] }>(ok).errors ?? []).toHaveLength(0);
    expect(await invites(ctx)).toHaveLength(1);
  });
});

const NAMED = 'repo-claude@host-a';

/** Seeds a Key row holding `kid`, live unless `revoked`; a revoked one is a minute old. */
async function seedKey(ctx: Ctx, kid: string, revoked = false): Promise<void> {
  const at = new Date(Date.now() - (revoked ? 60_000 : 0));
  await ctx.substrateDataset.write(
    KEY_TYPE,
    [
      {
        kid,
        name: kid,
        algorithm: 'EdDSA',
        publicKey: edPem().publicKeyPem,
        namespaces: 'default',
        capabilities: 'read',
        revokedAt: revoked ? at : null
      }
    ],
    { identity: { kind: 'system', id: 'test' }, now: at }
  );
}

describe('POST /substrate/v1/_system/invites — a named invite', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });
  const grant = { namespaces: ['default'], capabilities: ['read'] };

  it('kid given → 201 echoes it and the Invite row stores it', async () => {
    ctx = await mkServer();
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', { ...grant, kid: NAMED });
    expect(res.status).toBe(201);
    const body = jsonBody<{ code: string; kid?: string }>(res);
    expect(body.kid).toBe(NAMED);
    const row = (await ctx.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(body.code) }))
      .rows[0];
    expect(row?.kid).toBe(NAMED);
  });

  it('kid omitted → row.kid is null and the response has no kid key', async () => {
    ctx = await mkServer();
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', grant);
    expect(res.status).toBe(201);
    const body = jsonBody<{ code: string }>(res);
    expect('kid' in body).toBe(false);
    const row = (await ctx.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(body.code) }))
      .rows[0];
    expect(row?.kid ?? null).toBeNull();
  });

  it.each([
    '',
    'a'.repeat(129),
    'x\ny',
    'x\u001b[0m',
    "o'brien@host",
    'has space@host',
    'two@at@signs',
    '@host',
    42
  ])('kid %j → 400 invalid_kid, no row written', async (kid) => {
    ctx = await mkServer();
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', { ...grant, kid });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('invalid_kid');
    expect((await ctx.substrateDataset.read(INVITE_TYPE, {})).rows).toHaveLength(0);
  });

  it('kid held by a live key → 409 kid_already_live, no row written', async () => {
    ctx = await mkServer();
    await seedKey(ctx, NAMED);
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', { ...grant, kid: NAMED });
    expect(res.status).toBe(409);
    expect(jsonBody<{ code: string }>(res).code).toBe('kid_already_live');
    expect((await ctx.substrateDataset.read(INVITE_TYPE, {})).rows).toHaveLength(0);
  });

  it('kid held only by a revoked key → 201', async () => {
    ctx = await mkServer();
    await seedKey(ctx, NAMED, true);
    const res = await postAdmin(ctx, '/substrate/v1/_system/invites', { ...grant, kid: NAMED });
    expect(res.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
// POST /substrate/v1/_system/register
// ---------------------------------------------------------------------------

async function mintInvite(
  ctx: Ctx,
  body: {
    namespaces: Array<string>;
    capabilities: Array<string>;
    ttlMs?: number;
    allowUnknownNs?: boolean;
    kid?: string;
  } = {
    namespaces: ['default'],
    capabilities: ['read']
  }
): Promise<string> {
  const res = await postAdmin(ctx, '/substrate/v1/_system/invites', body);
  expect(res.status).toBe(201);
  return jsonBody<{ code: string }>(res).code;
}

describe('POST /substrate/v1/_system/register — happy path + validation', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });

  it('mint invite, register with matching Ed25519 key → 201 + kid, Key row, invite consumed', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const { publicKeyPem } = edPem();
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'my-laptop',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(201);
    const body = jsonBody<{ kid: string; namespaces: Array<string>; capabilities: Array<string> }>(
      res
    );
    expect(body.kid).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(body.namespaces).toEqual(['default']);
    expect(body.capabilities).toEqual(['read']);

    // Row id must be a UUID (constraint-safe); kid is stored in the kid field.
    const keyRows = await ctx.substrateDataset.read(KEY_TYPE, {
      where: { kid: { eq: body.kid } }
    });
    expect(keyRows.rows).toHaveLength(1);
    const keyRow = keyRows.rows[0] as Record<string, unknown>;
    expect(keyRow?.algorithm).toBe('EdDSA');
    // Row id is a UUID, not the kid.
    expect(typeof keyRow?.id).toBe('string');
    expect(keyRow?.id as string).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(keyRow?.id).not.toBe(body.kid);
    // kid field holds the principal identifier returned in the response.
    expect(keyRow?.kid).toBe(body.kid);

    const inviteRows = await ctx.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(code) });
    const invite = inviteRows.rows[0];
    expect(invite?.consumedBy).toBe(body.kid);
    expect(invite?.consumedAt).toBeDefined();
  });

  it('invalid code → 400 invite_not_found', async () => {
    ctx = await mkServer();
    const { publicKeyPem } = edPem();
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code: 'not-a-real-code',
      publicKey: publicKeyPem,
      keyName: 'x',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_not_found');
  });

  it('already-consumed invite → 409 invite_already_consumed', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const { publicKeyPem } = edPem();
    await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'first',
      algorithm: 'EdDSA'
    });
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'second',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(409);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_already_consumed');
  });

  it('expired invite → 410 invite_expired', async () => {
    ctx = await mkServer();
    // Seed an expired invite directly so we don't need to sleep.
    await ctx.substrateDataset.write(INVITE_TYPE, [
      {
        id: 'expired-code',
        namespaces: 'default',
        capabilities: 'read',
        expiresAt: new Date(Date.now() - 60_000),
        consumedAt: null,
        consumedBy: null
      }
    ]);
    const { publicKeyPem } = edPem();
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code: 'expired-code',
      publicKey: publicKeyPem,
      keyName: 'late',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(410);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_expired');
  });

  it('invite voided after the expiry check, before the transaction → 410, no key', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const ds = ctx.substrateDataset;
    const withTransaction = ds.withTransaction.bind(ds);
    vi.spyOn(ds, 'withTransaction').mockImplementationOnce(async (fn) => {
      await ds.conditionalUpdate(INVITE_TYPE, inviteRowId(code), {}, { expiresAt: new Date(0) });
      return withTransaction(fn);
    });
    const { publicKeyPem } = edPem();
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'raced',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(410);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_expired');
    expect((await ds.read(KEY_TYPE, { where: { name: { eq: 'raced' } } })).rows).toHaveLength(0);
    const invite = (await ds.read(INVITE_TYPE, { id: inviteRowId(code) })).rows[0];
    expect(invite?.consumedAt ?? null).toBeNull();
  });

  it('algorithm mismatches PEM type → 400 algorithm_key_mismatch', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const rsaPublicKeyPem = rsaPem();
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: rsaPublicKeyPem,
      keyName: 'mismatch',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('algorithm_key_mismatch');
  });

  it('ML-DSA-65 PEM with no algorithm registers ML-DSA-65', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const { publicKey } = generateKeyPairSync('ml-dsa-65');
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      keyName: 'pq'
    });
    expect(res.status).toBe(201);
    const { rows } = await ctx.substrateDataset.read(KEY_TYPE, {});
    expect(rows.some((r) => r.algorithm === 'ML-DSA-65')).toBe(true);
  });

  it('refuses an EdDSA key under an ML-DSA-65-only policy and leaves the invite usable', async () => {
    // HS256 stays accepted: the test's own admin token is signed with the file secret.
    ctx = await mkServer({ acceptedAlgorithms: new Set(['ML-DSA-65', 'HS256']) });
    const code = await mintInvite(ctx);
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: edPem().publicKeyPem,
      keyName: 'ed',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(422);
    expect(jsonBody<{ code: string }>(res).code).toBe('algorithm_not_accepted');
    expect((await ctx.substrateDataset.read(KEY_TYPE, {})).rows).toHaveLength(0);
    const { publicKey } = generateKeyPairSync('ml-dsa-65');
    const retry = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      keyName: 'pq'
    });
    expect(retry.status).toBe(201);
  });

  it('unknown algorithm → 400 unsupported_algorithm', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: edPem().publicKeyPem,
      keyName: 'x',
      algorithm: 'ML-DSA-44'
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('unsupported_algorithm');
  });

  it('HS256 → 400 hmac_not_allowed', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: 'fake',
      keyName: 'sym',
      algorithm: 'HS256'
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('hmac_not_allowed');
  });

  it('keyName with a line break or an escape → 400 invalid_key_name', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    for (const keyName of ['ci\nforged row', 'ci\u001b[1A']) {
      const res = await post(ctx, '/substrate/v1/_system/register', {
        code,
        publicKey: 'fake',
        keyName,
        algorithm: 'EdDSA'
      });
      expect(res.status).toBe(400);
      expect(jsonBody<{ code: string }>(res).code).toBe('invalid_key_name');
    }
  });

  it('malformed PEM → 400 invalid_public_key', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: '-----BEGIN PUBLIC KEY-----\nnot-a-real-key\n-----END PUBLIC KEY-----\n',
      keyName: 'bad-pem',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('invalid_public_key');
  });

  it('an invite stored under its raw code, as older servers wrote it, still redeems', async () => {
    ctx = await mkServer();
    const code = 'legacy-code-0123456789';
    await ctx.substrateDataset.write(INVITE_TYPE, [
      {
        id: code,
        namespaces: 'default',
        capabilities: 'read',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        consumedAt: null,
        consumedBy: null
      }
    ]);
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: edPem().publicKeyPem,
      keyName: 'legacy',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(201);
    const row = (await ctx.substrateDataset.read(INVITE_TYPE, { id: code })).rows[0];
    expect(row?.consumedAt).not.toBeNull();
  });

  it("an invite's row id does not redeem it", async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const res = await post(ctx, '/substrate/v1/_system/register', {
      code: inviteRowId(code),
      publicKey: edPem().publicKeyPem,
      keyName: 'thief',
      algorithm: 'EdDSA'
    });
    expect(res.status).toBe(400);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_not_found');
    const row = (await ctx.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(code) })).rows[0];
    expect(row?.consumedAt ?? null).toBeNull();
  });

  it('concurrent registrations on the same code → exactly one succeeds, the other 409s', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const a = edPem();
    const b = edPem();
    const [resA, resB] = await Promise.all([
      post(ctx, '/substrate/v1/_system/register', {
        code,
        publicKey: a.publicKeyPem,
        keyName: 'a',
        algorithm: 'EdDSA'
      }),
      post(ctx, '/substrate/v1/_system/register', {
        code,
        publicKey: b.publicKeyPem,
        keyName: 'b',
        algorithm: 'EdDSA'
      })
    ]);
    const successes = [resA, resB].filter((r) => r.status === 201);
    const conflicts = [resA, resB].filter((r) => r.status === 409);
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    const conflictRes = conflicts[0];
    if (conflictRes === undefined) throw new Error('expected exactly one 409');
    expect(jsonBody<{ code: string }>(conflictRes).code).toBe('invite_already_consumed');

    // Exactly one Key landed for this invite.
    const invite = (await ctx.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(code) }))
      .rows[0];
    expect(invite?.consumedBy).toBeDefined();
    const allKeys = await ctx.substrateDataset.read(KEY_TYPE, {});
    expect(allKeys.rows).toHaveLength(1);
  });
});

describe('POST /substrate/v1/_system/register — a named invite', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });
  const named = (c: Ctx, kid = NAMED) =>
    mintInvite(c, { namespaces: ['default'], capabilities: ['read'], kid });
  const redeem = (c: Ctx, code: string, extra: Record<string, unknown> = {}) =>
    post(c, '/substrate/v1/_system/register', {
      code,
      publicKey: edPem().publicKeyPem,
      keyName: 'my-laptop',
      algorithm: 'EdDSA',
      ...extra
    });
  const liveKeys = async (c: Ctx, kid: string) =>
    (await c.substrateDataset.read(KEY_TYPE, { where: { kid: { eq: kid } } })).rows.filter(
      (r) => r.revokedAt == null
    );
  const invite = async (c: Ctx, code: string) =>
    (await c.substrateDataset.read(INVITE_TYPE, { id: inviteRowId(code) })).rows[0];
  const revoke = (c: Ctx, kid: string) =>
    c.server.inject({
      method: 'PATCH',
      path: '/substrate/v1/_system/keys',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken()}` },
      body: Buffer.from(JSON.stringify({ kid, revoke: true }))
    });

  it('→ 201 with that kid; Key.kid and Key.name are the invite kid, not keyName', async () => {
    ctx = await mkServer();
    const code = await named(ctx);
    const res = await redeem(ctx, code);
    expect(res.status).toBe(201);
    expect(jsonBody<{ kid: string }>(res).kid).toBe(NAMED);
    const keys = await liveKeys(ctx, NAMED);
    expect(keys).toHaveLength(1);
    expect(keys[0]?.name).toBe(NAMED);
    expect((await invite(ctx, code))?.consumedBy).toBe(NAMED);

    // The audit row names the new kid, and holds the code only as its target.
    const audit = (await ctx.substrateDataset.read(AUDIT_EVENT_TYPE, {})).rows.filter(
      (r) => r.kind === 'invite_consumed'
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorKid).toBe(NAMED);
    expect(audit[0]?.targetKid).toBe(inviteRowId(code));
    expect(JSON.stringify({ ...audit[0], targetKid: null })).not.toContain(code);
  });

  it('→ the returned kid signs a JWT that /substrate/v1/query accepts, with no restart', async () => {
    ctx = await mkServer();
    const { publicKeyPem, privateKeyPem } = edPem();
    const res = await redeem(ctx, await named(ctx), { publicKey: publicKeyPem });
    expect(res.status).toBe(201);
    const token = signEdDSA(
      {
        sub: 'x',
        exp: Math.floor(Date.now() / 1000) + 60,
        capabilities: ['read'],
        ns: ['default']
      },
      privateKeyPem,
      { kid: NAMED }
    );
    const queryRes = await ctx.server.inject({
      method: 'POST',
      path: '/substrate/v1/query',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({ 'default/Todo': { params: { limit: 1 }, fields: { id: true } } })
      )
    });
    expect(queryRes.status).toBe(200);
  });

  it('whose kid is now live → 409 kid_already_live; the invite stays unconsumed; once that key is revoked → 409 invite_superseded', async () => {
    ctx = await mkServer();
    const code = await named(ctx);
    await seedKey(ctx, NAMED); // registered by hand after the mint
    const res = await redeem(ctx, code);
    expect(res.status).toBe(409);
    expect(jsonBody<{ code: string }>(res).code).toBe('kid_already_live');
    expect((await invite(ctx, code))?.consumedAt ?? null).toBeNull();
    expect(await liveKeys(ctx, NAMED)).toHaveLength(1);

    expect((await revoke(ctx, NAMED)).status).toBe(200);
    const late = await redeem(ctx, code);
    expect(late.status).toBe(409);
    expect(jsonBody<{ code: string }>(late).code).toBe('invite_superseded');
    expect((await invite(ctx, code))?.consumedAt ?? null).toBeNull();
    expect(await liveKeys(ctx, NAMED)).toHaveLength(0);
  });

  it('two invites for one kid: after the first is redeemed and its key revoked, the second → 409 invite_superseded', async () => {
    ctx = await mkServer();
    const [first, second] = [await named(ctx), await named(ctx)];
    expect((await redeem(ctx, first)).status).toBe(201);
    expect((await revoke(ctx, NAMED)).status).toBe(200);
    const res = await redeem(ctx, second);
    expect(res.status).toBe(409);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_superseded');
    expect(await liveKeys(ctx, NAMED)).toHaveLength(0);

    // A fresh invite, minted after the revoke, reissues the kid.
    await new Promise((r) => setTimeout(r, 5));
    expect((await redeem(ctx, await named(ctx))).status).toBe(201);
  });

  it('a revoked key brought back in place after the mint, then revoked again → 409 invite_superseded', async () => {
    ctx = await mkServer();
    await seedKey(ctx, NAMED, true);
    const code = await named(ctx);
    // Same row, so its creation time still predates the mint.
    const row = (await ctx.substrateDataset.read(KEY_TYPE, { where: { kid: { eq: NAMED } } }))
      .rows[0];
    await ctx.substrateDataset.write(KEY_TYPE, [{ ...row, revokedAt: null }]);
    await ctx.substrateDataset.write(KEY_TYPE, [{ ...row, revokedAt: new Date() }]);
    const res = await redeem(ctx, code);
    expect(res.status).toBe(409);
    expect(jsonBody<{ code: string }>(res).code).toBe('invite_superseded');
  });

  it('whose kid is held only by a revoked key → 201', async () => {
    ctx = await mkServer();
    await seedKey(ctx, NAMED, true);
    expect((await redeem(ctx, await named(ctx))).status).toBe(201);
  });

  it('two invites naming one kid redeemed concurrently → one 201, one 409; one live Key; the loser unconsumed', async () => {
    ctx = await mkServer();
    const codes = [await named(ctx), await named(ctx)];
    const results = await Promise.all(codes.map((c) => redeem(ctx as Ctx, c)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.findIndex((r) => r.status === 409);
    expect(jsonBody<{ code: string }>(results[loser] as SubstrateResponse).code).toBe(
      'kid_already_live'
    );
    expect(await liveKeys(ctx, NAMED)).toHaveLength(1);
    expect((await invite(ctx, codes[loser] as string))?.consumedAt ?? null).toBeNull();
    expect((await invite(ctx, codes[1 - loser] as string))?.consumedBy).toBe(NAMED);
  });

  it('unnamed invite → kid is 22 base64url characters and Key.name is keyName', async () => {
    ctx = await mkServer();
    const res = await redeem(ctx, await mintInvite(ctx));
    const { kid } = jsonBody<{ kid: string }>(res);
    expect(kid).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await liveKeys(ctx, kid))[0]?.name).toBe('my-laptop');
  });

  it('a kid field in the request body is ignored', async () => {
    ctx = await mkServer();
    const res = await redeem(ctx, await mintInvite(ctx), { kid: 'evil@host' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ kid: string }>(res).kid).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await liveKeys(ctx, 'evil@host')).toHaveLength(0);
  });
});

describe('POST /substrate/v1/_system/register — end-to-end + intersection', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });

  it('end-to-end: mint → register → sign a JWT with the returned kid → /substrate/v1/query succeeds', async () => {
    ctx = await mkServer();
    const code = await mintInvite(ctx);
    const { publicKeyPem, privateKeyPem } = edPem();
    const regRes = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'e2e',
      algorithm: 'EdDSA'
    });
    expect(regRes.status).toBe(201);
    const { kid } = jsonBody<{ kid: string }>(regRes);

    const token = signEdDSA(
      {
        sub: 'e2e',
        exp: Math.floor(Date.now() / 1000) + 60,
        capabilities: ['read'],
        ns: ['default']
      },
      privateKeyPem,
      { kid }
    );
    const queryRes = await ctx.server.inject({
      method: 'POST',
      path: '/substrate/v1/query',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: Buffer.from(
        JSON.stringify({
          'default/Todo': { params: { limit: 1 }, fields: { id: true } }
        })
      )
    });
    expect(queryRes.status).toBe(200);
  });

  it('claim vs row intersection: JWT claims more namespaces than the invite granted → stripped', async () => {
    ctx = await mkServer();
    // Mint an invite scoped to ONLY 'default'.
    const code = await mintInvite(ctx, {
      namespaces: ['default'],
      capabilities: ['read']
    });
    const { publicKeyPem, privateKeyPem } = edPem();
    const regRes = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'intersected',
      algorithm: 'EdDSA'
    });
    expect(regRes.status).toBe(201);
    const { kid } = jsonBody<{ kid: string }>(regRes);

    // Token over-claims: asks for 'default' + 'other'. Intersection should
    // leave only 'default' — asking for something in the `other` namespace is
    // rejected at the per-frame gate.
    const token = signEdDSA(
      {
        sub: 'greedy',
        exp: Math.floor(Date.now() / 1000) + 60,
        capabilities: ['read'],
        ns: ['default', 'other']
      },
      privateKeyPem,
      { kid }
    );
    const res = await ctx.server.inject({
      method: 'POST',
      path: '/substrate/v1/query',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: Buffer.from(
        JSON.stringify({
          'default/Todo': { params: { limit: 1 }, fields: { id: true } },
          'other/Thing': { params: { limit: 1 }, fields: { id: true } }
        })
      )
    });
    expect(res.status).toBe(200);
    const env = jsonBody<PackEnvelope>(res);
    // `default/Todo` succeeds (no errors for that key).
    const defaultErr = (env.errors ?? []).find((e) => e.path?.[0] === 'default/Todo');
    expect(defaultErr).toBeUndefined();
    // `other/Thing` is stripped from the authorised ns list → unauthorized.
    const otherErr = (env.errors ?? []).find((e) => e.path?.[0] === 'other/Thing');
    expect(otherErr?.code).toBe('unauthorized_namespace');
  });
});

// ---------------------------------------------------------------------------
// Rate limiter integration
// ---------------------------------------------------------------------------

describe('POST /substrate/v1/_system/register — rate limiter', () => {
  let ctx: Ctx | null = null;
  let limiter: RateLimiter;

  beforeEach(() => {
    limiter = createRateLimiter({ maxRequests: 2, windowMs: 60_000 });
  });

  afterEach(async () => {
    limiter.dispose();
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });

  it('over-quota request from the same IP → 429 with Retry-After header', async () => {
    ctx = await mkServer({ rateLimiter: limiter });
    const headers = { 'x-forwarded-for': '203.0.113.7' };
    // Fire two successful (bad-body, but counted) requests — the rate limiter
    // runs before body validation, so even malformed bodies count.
    for (let i = 0; i < 2; i++) {
      await post(ctx, '/substrate/v1/_system/register', { code: 'x' }, headers);
    }
    const res = await post(ctx, '/substrate/v1/_system/register', { code: 'x' }, headers);
    expect(res.status).toBe(429);
    const body = jsonBody<{ code: string; retryAfterMs: number }>(res);
    expect(body.code).toBe('rate_limited');
    expect(body.retryAfterMs).toBeGreaterThan(0);
    expect(res.headers?.['retry-after']).toBeDefined();
    expect(Number.parseInt(res.headers?.['retry-after'] ?? '0', 10)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// GET /substrate/v1/whoami
// ---------------------------------------------------------------------------

describe('GET /substrate/v1/whoami', () => {
  let ctx: Ctx | null = null;
  afterEach(async () => {
    if (ctx !== null) {
      await ctx.composed.stop();
      ctx = null;
    }
  });

  it('reports the resolved identity for an authenticated caller, intersected against the invite row', async () => {
    ctx = await mkServer();
    // Mint an invite scoped to ONLY 'demo' + 'read'.
    const code = await mintInvite(ctx, {
      namespaces: ['demo'],
      capabilities: ['read'],
      allowUnknownNs: true
    });
    const { publicKeyPem, privateKeyPem } = edPem();
    const regRes = await post(ctx, '/substrate/v1/_system/register', {
      code,
      publicKey: publicKeyPem,
      keyName: 'bridge from a',
      algorithm: 'EdDSA'
    });
    expect(regRes.status).toBe(201);
    const { kid } = jsonBody<{ kid: string }>(regRes);

    // Claim MORE than the invite granted: wildcard namespaces + every
    // capability. The verifier intersects claims against the Key row, so
    // whoami must echo back the row's NARROWER grant, not the token's claim.
    // The intersection is unit-tested at `verifyBearerToken` (_system.test.ts);
    // this pins the full HTTP round-trip.
    const token = signEdDSA(
      {
        sub: kid,
        exp: Math.floor(Date.now() / 1000) + 60,
        ns: ['*'],
        capabilities: ['read', 'mutate', 'admin']
      },
      privateKeyPem,
      { kid }
    );
    const res = await ctx.server.inject({
      method: 'GET',
      path: '/substrate/v1/whoami',
      headers: { authorization: `Bearer ${token}` }
    });

    expect(res.status).toBe(200);
    const body = jsonBody<{
      authEnabled: boolean;
      identity: { id: string; grants: Record<string, string[]> } | null;
    }>(res);
    expect(body.authEnabled).toBe(true);
    expect(body.identity?.id).toBe(kid);
    expect(body.identity?.grants).toEqual({ demo: ['read'] });
  });

  it('ANSWERS an unauthenticated caller rather than refusing, when auth is enabled', async () => {
    // The route is deliberately ungated: a caller with no credential is the one
    // most needing an answer. `authEnabled: true` with `identity: null` says
    // "auth is on here and you are nobody".
    ctx = await mkServer();
    const res = await ctx.server.inject({ method: 'GET', path: '/substrate/v1/whoami' });
    expect(res.status).toBe(200);
    expect(jsonBody<{ authEnabled: boolean; identity: unknown }>(res)).toEqual({
      authEnabled: true,
      identity: null
    });
  });

  it('401s a present-but-INVALID token, distinctly from sending none', async () => {
    // Absent and broken credentials are different facts with different fixes.
    ctx = await mkServer();
    const res = await ctx.server.inject({
      method: 'GET',
      path: '/substrate/v1/whoami',
      headers: { authorization: 'Bearer not-a-real-token' }
    });
    expect(res.status).toBe(401);
  });
});

describe('GET /substrate/v1/whoami — auth disabled', () => {
  it('reports authEnabled:false when the instance has auth disabled', async () => {
    // No `auth` config at all. Must be distinguishable from an anonymous caller
    // on an auth-enabled instance (the attribute-mode block below): this one
    // means "this peer verifies nothing", that one "your credential never
    // arrived".
    const server = new MemorySubstrateServer();
    const dataset = new MemoryDataset({ namespace: 'default' });
    const composed = await compose({
      // Auth is off, so the deployment must declare who it writes as.
      systemActor: 'test',
      server,
      dataset,
      coordinators: [fixturePlugin]
    });
    await server.start();
    try {
      const res = await server.inject({ method: 'GET', path: '/substrate/v1/whoami' });
      expect(res.status).toBe(200);
      expect(jsonBody<{ authEnabled: boolean; identity: unknown }>(res)).toEqual({
        authEnabled: false,
        identity: null
      });
    } finally {
      await composed.stop();
    }
  });
});

describe('GET /substrate/v1/whoami — attribute mode', () => {
  // Attribute mode is a supported rollout posture. `authEnabled` separates
  // "auth is on and you are nobody" from "this deployment verifies nothing".
  //
  // A present-but-invalid token still 401s in this mode, which keeps the
  // endpoint meaningful to a caller that always sends a bearer token, like
  // `substrate federate check`.
  const attributeAuthCfg: AuthConfig = {
    keys: [{ kid: FILE_KID, alg: 'HS256', publicKey: SECRET }],
    adminCapability: ADMIN_CAP,
    mode: 'attribute'
  };

  async function mkAttributeServer(): Promise<{
    server: MemorySubstrateServer;
    composed: ComposeResult;
  }> {
    const server = new MemorySubstrateServer();
    const dataset = new MemoryDataset({ namespace: 'default' });
    const composed = await compose({
      systemActor: 'test',
      server,
      dataset,
      auth: attributeAuthCfg,
      coordinators: [fixturePlugin]
    });
    await server.start();
    return { server, composed };
  }

  it('anonymous caller (no Authorization header) → 200 { authEnabled: true, identity: null }', async () => {
    const { server, composed } = await mkAttributeServer();
    try {
      const res = await server.inject({ method: 'GET', path: '/substrate/v1/whoami' });
      expect(res.status).toBe(200);
      // `authEnabled: TRUE` — the distinction from the auth-disabled block
      // above, and the reason the field exists.
      expect(jsonBody<{ authEnabled: boolean; identity: unknown }>(res)).toEqual({
        authEnabled: true,
        identity: null
      });
    } finally {
      await composed.stop();
    }
  });

  it('present-but-invalid token → 401 even in attribute mode', async () => {
    const { server, composed } = await mkAttributeServer();
    try {
      const res = await server.inject({
        method: 'GET',
        path: '/substrate/v1/whoami',
        headers: { authorization: 'Bearer not-a-real-token' }
      });
      expect(res.status).toBe(401);
    } finally {
      await composed.stop();
    }
  });
});
