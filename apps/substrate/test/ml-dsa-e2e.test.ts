/**
 * ML-DSA-65 agent keys, END TO END over a real HTTP/2 listener.
 *
 * An ML-DSA-65 bearer token is about 4.5 KB, so this proves the whole path
 * carries it: the register exchange, a query, whoami, a frame-stream subscribe,
 * and the `SUBSTRATE_AUTH_ALGORITHMS` policy applied across a restart.
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ComposeResult,
  compose,
  KEY_TYPE,
  parseAuthAlgorithms,
  SYSTEM_NAMESPACE
} from '@mnmal-ai/substrate-compose';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { adminClaimCapabilities, makeAuthorizationProvider } from '@mnmal-ai/substrate-policy';
import { defineNamespace, field } from '@mnmal-ai/substrate-sdk';
import { FastifySubstrateServer } from '@mnmal-ai/substrate-server-fastify';
import type { CoordinatorPlugin } from '@mnmal-ai/substrate-types';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const ADMIN_KID = 'admin@example';

const notes = {
  name: 'notes',
  contractVersion: '>=1.0.0',
  namespaces: [defineNamespace('notes', { Note: { fields: { text: field.string() } } })]
} as unknown as CoordinatorPlugin;

interface Reply {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test reads loosely-typed JSON replies
  body: Record<string, any>;
}

describe('ML-DSA-65 agent keys over HTTP/2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ml-dsa-e2e-'));
  const systemDs = new MemoryDataset({ namespace: SYSTEM_NAMESPACE });
  let server: FastifySubstrateServer;
  let composed: ComposeResult;
  let port = 0;

  const pem = (k: KeyObject, kind: 'public' | 'private'): string =>
    kind === 'public'
      ? k.export({ type: 'spki', format: 'pem' }).toString()
      : k.export({ type: 'pkcs8', format: 'pem' }).toString();

  /** Writes a private key to disk and returns the `Authorization` header provider for it. */
  function authFor(kid: string, privateKey: KeyObject, caps?: ReadonlyArray<string>) {
    const keyPath = join(dir, `${kid}.key`);
    writeFileSync(keyPath, pem(privateKey, 'private'), { mode: 0o600 });
    return makeAuthorizationProvider({ keyPath, kid }, caps ? { capabilities: caps } : {});
  }

  async function boot(algorithms?: string): Promise<void> {
    server = new FastifySubstrateServer({});
    const accepted = parseAuthAlgorithms(algorithms);
    composed = await compose({
      systemActor: 'test',
      server,
      dataset: new MemoryDataset({ namespace: 'default' }),
      datasets: { [SYSTEM_NAMESPACE]: systemDs, notes: new MemoryDataset({ namespace: 'notes' }) },
      coordinators: [notes],
      auth: { keys: [], ...(accepted !== undefined ? { acceptedAlgorithms: accepted } : {}) }
    });
    ({ port } = await server.start({ host: '127.0.0.1', port: 0 }));
  }

  async function shutdown(): Promise<void> {
    await composed?.stop();
    await server?.stop({ grace: 1000 });
  }

  function call(
    method: string,
    path: string,
    authorization: string,
    body?: unknown
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const session = http2.connect(`http://127.0.0.1:${port}`);
      session.on('error', reject);
      const headers: Record<string, string> = { ':method': method, ':path': path, authorization };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const req = session.request(headers);
      let status = 0;
      let text = '';
      req.on('response', (h) => {
        status = Number(h[':status']);
      });
      req.setEncoding('utf8');
      req.on('data', (c: string) => {
        text += c;
      });
      req.on('end', () => {
        session.close();
        resolve({ status, body: text === '' ? null : JSON.parse(text) });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }

  /** Opens a frame-stream subscribe and returns the status and the first chunk. */
  function subscribe(authorization: string): Promise<{ status: number; first: string }> {
    return new Promise((resolve, reject) => {
      const session = http2.connect(`http://127.0.0.1:${port}`);
      session.on('error', reject);
      const req = session.request({
        ':method': 'POST',
        ':path': '/substrate/v1/subscribe',
        authorization,
        'content-type': 'application/json',
        accept: 'application/vnd.substrate.frames+json'
      });
      let status = 0;
      req.on('response', (h) => {
        status = Number(h[':status']);
        if (status !== 200) req.resume();
      });
      req.once('data', (c: Buffer) => {
        session.destroy();
        resolve({ status, first: c.toString('utf8') });
      });
      req.on('end', () => {
        session.destroy();
        resolve({ status, first: '' });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ 'notes/Note': { params: {}, fields: { id: true } } }));
    });
  }

  const admin = generateKeyPairSync('ml-dsa-65');
  const mlAgent = generateKeyPairSync('ml-dsa-65');
  const edAgent = generateKeyPairSync('ed25519');
  let adminAuth: () => string;
  let mlKid = '';
  let edKid = '';

  beforeAll(async () => {
    // The bootstrap: an admin Key row, as `substrate-admin bootstrap` writes it.
    await systemDs.write(
      KEY_TYPE,
      [
        {
          id: '0f9a1c22-2222-4222-8222-222222222222',
          kid: ADMIN_KID,
          name: 'admin',
          algorithm: 'ML-DSA-65',
          publicKey: pem(admin.publicKey, 'public'),
          namespaces: '*',
          capabilities: 'read,mutate,admin',
          revokedAt: null
        }
      ],
      { identity: { kind: 'system', id: 'test' }, now: new Date() }
    );
    adminAuth = authFor(ADMIN_KID, admin.privateKey, adminClaimCapabilities({}));
    await boot();
  });

  afterEach(() => undefined);
  afterAll(async () => {
    await shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  async function register(
    alg: 'ML-DSA-65' | 'EdDSA',
    pub: KeyObject,
    name: string
  ): Promise<string> {
    const invite = await call('POST', '/substrate/v1/_system/invites', adminAuth(), {
      namespaces: ['notes'],
      capabilities: ['read', 'mutate']
    });
    expect(invite, JSON.stringify(invite.body)).toMatchObject({ status: 201 });
    const reg = await call('POST', '/substrate/v1/_system/register', '', {
      code: invite.body.code,
      publicKey: pem(pub, 'public'),
      keyName: name,
      algorithm: alg
    });
    expect(reg.status).toBe(201);
    return reg.body.kid as string;
  }

  it('an ML-DSA-65 agent registers, queries, is named by whoami, and subscribes', async () => {
    mlKid = await register('ML-DSA-65', mlAgent.publicKey, 'ml-agent');
    const auth = authFor(mlKid, mlAgent.privateKey);
    const header = auth();
    // The size is the point: a header this big must cross HTTP/2 intact.
    expect(Buffer.byteLength(header)).toBeGreaterThan(4000);

    const q = await call('POST', '/substrate/v1/query', header, {
      'notes/Note': { params: {}, fields: { id: true } }
    });
    expect(q.status).toBe(200);
    expect(q.body.errors ?? []).toEqual([]);
    expect(q.body.data['notes/Note']).toBeDefined();

    const who = await call('GET', '/substrate/v1/whoami', header);
    expect(who.status).toBe(200);
    expect(who.body, JSON.stringify(who.body)).toMatchObject({ identity: { id: mlKid } });

    const sub = await subscribe(header);
    expect(sub.status).toBe(200);
  });

  it('after restarting with SUBSTRATE_AUTH_ALGORITHMS=ML-DSA-65, EdDSA is refused and ML-DSA is not', async () => {
    edKid = await register('EdDSA', edAgent.publicKey, 'ed-agent');
    const edAuth = authFor(edKid, edAgent.privateKey);
    const mlAuth = authFor(mlKid, mlAgent.privateKey);
    const frame = { 'notes/Note': { params: {}, fields: { id: true } } };
    expect((await call('POST', '/substrate/v1/query', edAuth(), frame)).status).toBe(200);

    await shutdown();
    await boot('ML-DSA-65');

    const ed = await call('POST', '/substrate/v1/query', edAuth(), frame);
    expect(ed.status).toBe(401);
    expect(JSON.stringify(ed.body)).toContain('algorithm_not_accepted');
    const ml = await call('POST', '/substrate/v1/query', mlAuth(), frame);
    expect(ml.status).toBe(200);
  });
});
