/**
 * `POST /substrate/v1/_system/keys` re-registering a REVOKED kid, and
 * `PATCH` re-keying a LIVE one, on memory and on pg (where
 * `substrate_key_live_kid_uniq` is enforced per statement).
 *
 * The revoked row stays as the audit record; the new key is a fresh row, so
 * the old key stops verifying and the new one starts.
 *
 * The pg half is skipped unless `POSTGRES_URL` is set.
 */

import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { compose, KEY_TYPE, SYSTEM_NAMESPACE, signHs256 } from '@mnmal-ai/substrate-compose';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { PgDataset, runMigrations } from '@mnmal-ai/substrate-dataset-pg';
import { MemorySubstrateServer } from '@mnmal-ai/substrate-server-memory';
import type { Dataset } from '@mnmal-ai/substrate-types';
import postgres, { type Sql } from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootStore } from '../src/serve/boot-store.js';
import { parseEnv } from '../src/serve/config.js';
import { purgeWhere } from './_layout.js';

const POSTGRES_URL = process.env.POSTGRES_URL;
const SECRET = 'keys-reregister-secret';
const KID = 'reregister-fixture@TestHost';

function keyPair(): { pem: string; privateKey: KeyObject } {
  const kp = generateKeyPairSync('ed25519');
  return {
    pem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: kp.privateKey
  };
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length > 0) await stops.pop()?.();
});

async function harness(sys: Dataset) {
  const server = new MemorySubstrateServer();
  const composed = await compose({
    server,
    dataset: new MemoryDataset({ namespace: 'default' }),
    datasets: { [SYSTEM_NAMESPACE]: sys },
    auth: { keys: [{ kid: 'file', alg: 'HS256', publicKey: SECRET }], adminCapability: 'admin' }
  });
  await server.start();
  stops.push(async () => {
    await composed.stop();
    await server.stop();
  });
  const now = Math.floor(Date.now() / 1000);
  const admin = signHs256(
    { sub: 'op', exp: now + 60, capabilities: ['admin', 'read', 'mutate'], ns: ['*'] },
    SECRET,
    { kid: 'file' }
  );
  const call = (method: 'POST' | 'PATCH', body: unknown) =>
    server.inject({
      method,
      path: '/substrate/v1/_system/keys',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
      body: Buffer.from(JSON.stringify(body))
    });
  const register = (pem: string) =>
    call('POST', {
      kid: KID,
      publicKey: pem,
      name: 'fixture',
      namespaces: ['*'],
      capabilities: ['read'],
      directory: { create: false }
    });
  // Signs with whichever algorithm the private key is for: EdDSA or ML-DSA-65.
  const whoami = (privateKey: KeyObject) => {
    const alg = privateKey.asymmetricKeyType === 'ml-dsa-65' ? 'ML-DSA-65' : 'EdDSA';
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    const claims = { sub: KID, exp: now + 60, ns: ['*'], capabilities: ['read'] };
    const input = `${b64({ alg, typ: 'JWT', kid: KID })}.${b64(claims)}`;
    const token = `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
    return server.inject({
      method: 'GET',
      path: '/substrate/v1/whoami',
      headers: { authorization: `Bearer ${token}` },
      body: null
    });
  };
  return { call, register, whoami };
}

async function scenario(sys: Dataset): Promise<void> {
  const { call, register, whoami } = await harness(sys);
  const oldKey = keyPair();
  expect((await register(oldKey.pem)).status).toBe(201);
  expect((await whoami(oldKey.privateKey)).status).toBe(200);
  const revoked = await call('PATCH', { kid: KID, revoke: true });
  expect(revoked.status, String(revoked.body)).toBe(200);

  const newKey = keyPair();
  const res = await register(newKey.pem);
  expect(res.status, String(res.body)).toBe(201);
  expect((await whoami(oldKey.privateKey)).status).toBe(401);
  expect((await whoami(newKey.privateKey)).status).toBe(200);

  const { rows } = await sys.read(KEY_TYPE, { where: { kid: { eq: KID } } });
  expect(rows.filter((r) => r.revokedAt == null)).toHaveLength(1);
  expect(rows).toHaveLength(2);
}

/** A LIVE kid re-keyed in place: the old row is revoked before the new one is inserted. */
async function rekeyScenario(sys: Dataset): Promise<void> {
  const { call, register, whoami } = await harness(sys);
  const oldKey = keyPair();
  expect((await register(oldKey.pem)).status).toBe(201);
  expect((await whoami(oldKey.privateKey)).status).toBe(200);

  const ml = generateKeyPairSync('ml-dsa-65');
  const res = await call('PATCH', {
    kid: KID,
    publicKey: ml.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  });
  expect(res.status, String(res.body)).toBe(200);
  expect((await whoami(oldKey.privateKey)).status).toBe(401);
  expect((await whoami(ml.privateKey)).status).toBe(200);

  const { rows } = await sys.read(KEY_TYPE, { where: { kid: { eq: KID } } });
  expect(rows.filter((r) => r.revokedAt == null).map((r) => r.algorithm)).toEqual(['ML-DSA-65']);
  expect(rows).toHaveLength(2);
}

describe('re-registering a revoked kid through the route', () => {
  it('memory', async () => {
    await scenario(new MemoryDataset({ namespace: SYSTEM_NAMESPACE }));
  });

  it('re-key, memory', async () => {
    await rekeyScenario(new MemoryDataset({ namespace: SYSTEM_NAMESPACE }));
  });

  describe.skipIf(!POSTGRES_URL)('pg', () => {
    let sql: Sql;
    const clear = async () => {
      await purgeWhere(sql, SYSTEM_NAMESPACE, KEY_TYPE, { kid: { eq: KID } });
    };
    beforeAll(async () => {
      sql = postgres(POSTGRES_URL as string);
      await runMigrations(sql);
      // A boot builds `substrate_key_live_kid_uniq`, the index these cases exist to meet.
      const booted = await bootStore({
        config: parseEnv({
          SUBSTRATE_DATABASE_URL: POSTGRES_URL as string,
          SUBSTRATE_SYSTEM_ACTOR: 'keys-reregister-test'
        }),
        pluginDir: null,
        background: false
      });
      await booted.close();
      const [index] = await sql`
        SELECT 1 FROM pg_indexes
        WHERE schemaname = current_schema() AND indexname = 'substrate_key_live_kid_uniq'`;
      expect(index).toBeDefined();
    });
    beforeEach(clear);
    afterAll(async () => {
      await clear();
      await sql.end();
    });

    it('pg', async () => {
      await scenario(new PgDataset({ namespace: SYSTEM_NAMESPACE, sql }));
    });

    it('re-key, pg', async () => {
      await rekeyScenario(new PgDataset({ namespace: SYSTEM_NAMESPACE, sql }));
    });
  });
});
