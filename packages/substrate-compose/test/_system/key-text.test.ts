import { generateKeyPairSync } from 'node:crypto';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { MemorySubstrateServer } from '@mnmal-ai/substrate-server-memory';
import { afterEach, describe, expect, it } from 'vitest';
import { keyTextProblem, MAX_KEY_NAME } from '../../src/_system/routes/shared.js';
import { KEY_TYPE, SYSTEM_NAMESPACE } from '../../src/_system/types.js';
import { signHs256 } from '../../src/auth.js';
import { compose } from '../../src/compose.js';

const SECRET = 'key-text-secret-0123456789abcdefghij';
/** A stored kid no route would accept now: stored rows must keep working. */
const OLD_KID = 'old​kid@host';

const pem = (): string =>
  generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

describe('keyTextProblem', () => {
  it.each([
    'repo-claude@Host',
    '0191f3a2-7c1e-7b4a-9d3e-5a6b7c8d9e0f',
    'ops.team+ci@example.com',
    'Zoë’s laptop',
    'x'.repeat(MAX_KEY_NAME)
  ])('accepts %j', (value) => {
    expect(keyTextProblem('kid', value)).toBeNull();
  });

  it.each([
    ['an escape', 'ops\u001b[2K'],
    ['a line break', 'ops\nadmin'],
    ['DEL', 'ops\u007f'],
    ['a C1 control', 'ops\u009b2K'],
    ['a line separator', 'ops x'],
    ['a bidi override', 'claude‮nimda'],
    ['a bidi isolate', 'claude⁦x'],
    ['a zero-width space', 'ad​min'],
    ['a byte-order mark', '﻿admin'],
    ['a soft hyphen', 'ad­min']
  ])('refuses %s', (_what, value) => {
    expect(keyTextProblem('kid', value)).toMatch(/^kid must not contain/);
  });

  it('refuses an empty value, a non-string and one over the cap', () => {
    expect(keyTextProblem('name', '')).toMatch(/non-empty/);
    expect(keyTextProblem('name', 7)).toMatch(/non-empty/);
    expect(keyTextProblem('name', 'x'.repeat(MAX_KEY_NAME + 1))).toMatch(/128 characters/);
  });
});

describe('the key routes', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  async function stack() {
    const server = new MemorySubstrateServer();
    const sys = new MemoryDataset({ namespace: SYSTEM_NAMESPACE });
    await sys.write(
      KEY_TYPE,
      [
        {
          id: '00000000-0000-4000-8000-000000000001',
          kid: OLD_KID,
          name: 'old',
          algorithm: 'EdDSA',
          namespaces: '*',
          capabilities: 'read',
          publicKey: pem(),
          revokedAt: null
        }
      ],
      { identity: { kind: 'agent' as const, id: 'seed' }, now: new Date() }
    );
    const composed = await compose({
      server,
      dataset: new MemoryDataset({ namespace: 'default' }),
      datasets: { [SYSTEM_NAMESPACE]: sys },
      auth: { keys: [{ kid: 'file', alg: 'HS256', publicKey: SECRET }], adminCapability: 'admin' }
    });
    await server.start();
    stop = () => composed.stop();
    const admin = signHs256(
      {
        sub: 'op',
        exp: Math.floor(Date.now() / 1000) + 60,
        capabilities: ['admin', 'read', 'mutate'],
        ns: ['*']
      },
      SECRET,
      { kid: 'file' }
    );
    return async (method: 'POST' | 'PATCH', body: unknown) => {
      const res = await server.inject({
        method,
        path: '/substrate/v1/_system/keys',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
        body: Buffer.from(JSON.stringify(body))
      });
      return { status: res.status, body: JSON.parse(String(res.body)) as { code?: string } };
    };
  }

  const grant = { namespaces: ['default'], capabilities: ['read'] };

  it('POST refuses a kid holding an escape sequence', async () => {
    const call = await stack();
    const res = await call('POST', { kid: 'ops\u001b[2K\u001b[1A', publicKey: pem(), ...grant });
    expect(res).toMatchObject({ status: 400, body: { code: 'invalid_kid' } });
  });

  it('POST refuses a name holding a bidi override', async () => {
    const call = await stack();
    const res = await call('POST', {
      kid: 'ci@host',
      name: 'claude‮nimda',
      publicKey: pem(),
      ...grant
    });
    expect(res).toMatchObject({ status: 400, body: { code: 'invalid_key_name' } });
  });

  it('POST registers an ordinary kid and name', async () => {
    const call = await stack();
    const res = await call('POST', {
      kid: 'repo-claude@Host',
      name: 'Repo agent',
      publicKey: pem(),
      ...grant
    });
    expect(res.status).toBe(201);
  });

  it('PATCH refuses a new name that is too long or holds a line break', async () => {
    const call = await stack();
    for (const name of ['x'.repeat(MAX_KEY_NAME + 1), 'ci\nkid-admin  root']) {
      const res = await call('PATCH', { kid: OLD_KID, name });
      expect(res).toMatchObject({ status: 400, body: { code: 'invalid_key_name' } });
    }
  });

  it('PATCH still renames a stored key whose kid would be refused today', async () => {
    const call = await stack();
    expect((await call('PATCH', { kid: OLD_KID, name: 'renamed' })).status).toBe(200);
  });
});
