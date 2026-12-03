import { type createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_CAPABILITIES,
  adminClaimCapabilities,
  explainKeyLoadFailure,
  makeAuthorizationProvider,
  makeTokenProvider
} from '../src/agent-token.js';
import { verifyJws } from '../src/algorithms.js';

function writeKey(): string {
  const { privateKey } = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'substrate-token-'));
  const path = join(dir, 'test.key');
  writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  return path;
}

function decode(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

describe('makeTokenProvider', () => {
  // Return format (a bare JWT, no `Bearer ` prefix) is asserted BEFORE the
  // claims: a prefixed token passes a claim-set assertion and a segment count.
  // The header-decodes assertion catches any prefix, because it corrupts
  // segment[0] while leaving segment[1] readable.
  it('returns the BARE jwt — no `Bearer ` prefix, and segment[0] decodes', () => {
    const provider = makeTokenProvider({ keyPath: writeKey(), kid: 'labs-prime@host' });
    const jwt = provider();

    expect(jwt.startsWith('Bearer ')).toBe(false);

    const segments = jwt.split('.');
    expect(segments).toHaveLength(3);
    expect(() => decode(segments[0]!)).not.toThrow();
  });

  it('mints the full agent claim set — the contract three copies of this signer must agree on', () => {
    const provider = makeTokenProvider({ keyPath: writeKey(), kid: 'labs-prime@host' });
    const [encodedHeader, encodedPayload] = provider().split('.');
    const header = decode(encodedHeader!);
    const payload = decode(encodedPayload!);

    expect(header.alg).toBe('EdDSA');
    expect(header.typ).toBe('JWT');
    expect(header.kid).toBe('labs-prime@host');

    expect(payload.sub).toBe('labs-prime@host');
    expect(payload.ns).toEqual(['*']);
    expect(payload.capabilities).toEqual(['read', 'mutate']);
    expect((payload.exp as number) - (payload.iat as number)).toBe(3600);
  });

  it('caches — two calls in the same window return the identical token', () => {
    const provider = makeTokenProvider({ keyPath: writeKey(), kid: 'k@h' });
    expect(provider()).toBe(provider());
  });

  // WHEN it throws is part of the contract: the key is read at construction.
  // A lazy read turns an unreadable credential into a component that boots
  // green and fails on the first authenticated request.
  it('throws at CONSTRUCTION when the key file is unreadable — fail closed, never anonymous', () => {
    expect(() => makeTokenProvider({ keyPath: '/nonexistent/no.key', kid: 'k@h' })).toThrow();
  });

  it('lazyKey defers the read to the first mint — for callers a throw would strand', () => {
    // Constructing must NOT throw; the same failure has to arrive at the mint.
    const provider = makeTokenProvider(
      { keyPath: '/nonexistent/no.key', kid: 'k@h' },
      { lazyKey: true }
    );
    expect(() => provider()).toThrow();
  });
});

describe('makeAuthorizationProvider', () => {
  it('prefixes exactly once, over the same token the bare provider yields', () => {
    const keyPath = writeKey();
    const header = makeAuthorizationProvider({ keyPath, kid: 'k@h' })();

    expect(header.startsWith('Bearer ')).toBe(true);
    expect(header.slice('Bearer '.length).startsWith('Bearer ')).toBe(false);

    const [encodedHeader] = header.slice('Bearer '.length).split('.');
    expect(decode(encodedHeader!).kid).toBe('k@h');
  });

  it('throws at construction on an unreadable key — the wrapper does not soften fail-closed', () => {
    expect(() =>
      makeAuthorizationProvider({ keyPath: '/nonexistent/no.key', kid: 'k@h' })
    ).toThrow();
  });

  it('forwards lazyKey — the wrapper must not silently re-eager its callers', () => {
    expect(() =>
      makeAuthorizationProvider({ keyPath: '/nonexistent/no.key', kid: 'k@h' }, { lazyKey: true })
    ).not.toThrow();
  });
});

describe('adminClaimCapabilities', () => {
  it('is ADMIN_CAPABILITIES when SUBSTRATE_ADMIN_CAPABILITY is unset or empty', () => {
    expect(adminClaimCapabilities({})).toEqual(ADMIN_CAPABILITIES);
    expect(adminClaimCapabilities({ SUBSTRATE_ADMIN_CAPABILITY: '' })).toEqual(ADMIN_CAPABILITIES);
  });

  it('adds a custom admin capability to the claim, keeping read and mutate', () => {
    expect(adminClaimCapabilities({ SUBSTRATE_ADMIN_CAPABILITY: 'superuser' })).toEqual([
      'read',
      'mutate',
      'admin',
      'superuser'
    ]);
  });

  it('does not duplicate a capability the default set already claims', () => {
    expect(adminClaimCapabilities({ SUBSTRATE_ADMIN_CAPABILITY: 'admin' })).toEqual(
      ADMIN_CAPABILITIES
    );
  });
});

describe('makeTokenProvider algorithm from the key', () => {
  function writeAs(
    type: 'ml-dsa-65' | 'rsa',
    enc?: string
  ): { path: string; pub: ReturnType<typeof createPublicKey> } {
    const { privateKey, publicKey } =
      type === 'rsa'
        ? generateKeyPairSync('rsa', { modulusLength: 2048 })
        : generateKeyPairSync('ml-dsa-65');
    const path = join(mkdtempSync(join(tmpdir(), 'substrate-token-')), 'test.key');
    writeFileSync(
      path,
      privateKey
        .export({
          type: 'pkcs8',
          format: 'pem',
          ...(enc ? { cipher: 'aes-256-cbc', passphrase: enc } : {})
        })
        .toString()
    );
    return { path, pub: publicKey };
  }

  function check(jwt: string, pub: ReturnType<typeof createPublicKey>) {
    const [h, p, s] = jwt.split('.');
    expect(decode(h!).alg).toBe('ML-DSA-65');
    return verifyJws(
      'ML-DSA-65',
      pub,
      Buffer.from(`${h}.${p}`, 'utf8'),
      Buffer.from(s!, 'base64url')
    );
  }

  it('mints ML-DSA-65 tokens from an ML-DSA key', () => {
    const { path, pub } = writeAs('ml-dsa-65');
    expect(check(makeTokenProvider({ keyPath: path, kid: 'k@h' })(), pub)).toBe(true);
  });

  it('mints from a passphrase-encrypted ML-DSA key', () => {
    const { path, pub } = writeAs('ml-dsa-65', 'pw');
    const jwt = makeTokenProvider({ keyPath: path, kid: 'k@h' }, { passphrase: 'pw' })();
    expect(check(jwt, pub)).toBe(true);
  });

  it('refuses an RSA key at construction', () => {
    const { path } = writeAs('rsa');
    expect(() => makeTokenProvider({ keyPath: path, kid: 'k@h' })).toThrow(
      new RegExp(`${path}.*rsa.*ML-DSA-65 or EdDSA`)
    );
  });

  it('lazyKey defers the refusal to the first mint', () => {
    const { path } = writeAs('rsa');
    const provider = makeTokenProvider({ keyPath: path, kid: 'k@h' }, { lazyKey: true });
    expect(() => provider()).toThrow(/rsa/);
  });
});

describe('explainKeyLoadFailure', () => {
  const unsupported = new Error('error:1E08010C:DECODER routines::unsupported');

  it('names OpenSSL and the 3.5 floor for an ML-DSA-65 key the runtime cannot decode', () => {
    const pem = generateKeyPairSync('ml-dsa-65')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const out = explainKeyLoadFailure(unsupported, pem, '/keys/agent.key') as Error;
    expect(out.message).toContain('/keys/agent.key');
    expect(out.message).toContain(process.versions.openssl);
    expect(out.message).toContain('OpenSSL 3.5+');
    expect(out.cause).toBe(unsupported);
  });

  it('leaves a failure on any other key untouched', () => {
    const pem = generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(explainKeyLoadFailure(unsupported, pem, '/keys/agent.key')).toBe(unsupported);
  });
});
