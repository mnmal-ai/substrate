import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  algorithmOfKey,
  keyFingerprint,
  parseAlgorithmFlag,
  signJws,
  verifyJws
} from '../src/algorithms.js';

const input = Buffer.from('header.payload');
const flip = Buffer.from(input);
flip[0] = (flip[0] ?? 0) ^ 1;

const ml = generateKeyPairSync('ml-dsa-65');
const ed = generateKeyPairSync('ed25519');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

describe('signJws / verifyJws round trip', () => {
  for (const [alg, pair] of [
    ['ML-DSA-65', ml],
    ['EdDSA', ed]
  ] as const) {
    it(`${alg}`, () => {
      const sig = signJws(alg, pair.privateKey, input);
      expect(verifyJws(alg, pair.publicKey, input, sig)).toBe(true);
      expect(verifyJws(alg, pair.publicKey, flip, sig)).toBe(false);
    });
  }
});

describe('verifyJws', () => {
  it('refuses a key of the wrong type', () => {
    const mlSig = signJws('ML-DSA-65', ml.privateKey, input);
    const edSig = signJws('EdDSA', ed.privateKey, input);
    expect(verifyJws('EdDSA', ml.publicKey, input, mlSig)).toBe(false);
    expect(verifyJws('ML-DSA-65', ed.publicKey, input, edSig)).toBe(false);
  });

  it('keeps RS256 and ES256 semantics', () => {
    const rs = createSign('RSA-SHA256').update(input).sign(rsa.privateKey);
    expect(verifyJws('RS256', rsa.publicKey, input, rs)).toBe(true);
    const es = createSign('sha256')
      .update(input)
      .sign({ key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
    expect(es.length).toBe(64);
    expect(verifyJws('ES256', ec.publicKey, input, es)).toBe(true);
    expect(verifyJws('ES256', ec.publicKey, flip, es)).toBe(false);
  });
});

describe('algorithmOfKey', () => {
  it('maps each type', () => {
    expect(algorithmOfKey(ed.publicKey)).toBe('EdDSA');
    expect(algorithmOfKey(ml.publicKey)).toBe('ML-DSA-65');
    expect(algorithmOfKey(rsa.publicKey)).toBe('RS256');
    expect(algorithmOfKey(ec.publicKey)).toBe('ES256');
    expect(
      algorithmOfKey(generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey)
    ).toBeNull();
    expect(algorithmOfKey(generateKeyPairSync('ml-dsa-44').publicKey)).toBeNull();
  });
});

describe('parseAlgorithmFlag', () => {
  it('accepts four spellings', () => {
    expect(parseAlgorithmFlag('ml-dsa-65')).toBe('ML-DSA-65');
    expect(parseAlgorithmFlag('ML-DSA-65')).toBe('ML-DSA-65');
    expect(parseAlgorithmFlag('ed25519')).toBe('EdDSA');
    expect(parseAlgorithmFlag('EdDSA')).toBe('EdDSA');
    expect(parseAlgorithmFlag('rs256')).toBeNull();
    expect(parseAlgorithmFlag('')).toBeNull();
  });
});

describe('keyFingerprint', () => {
  it('matches the keys route computation', () => {
    const pem = '-----BEGIN PUBLIC KEY-----\nexample\n-----END PUBLIC KEY-----\n';
    const expected = `sha256:${createHash('sha256').update(pem).digest('base64url').slice(0, 8)}`;
    expect(keyFingerprint(pem)).toBe(expected);
    expect(keyFingerprint(pem)).toMatch(/^sha256:[A-Za-z0-9_-]{8}$/);
  });
});
