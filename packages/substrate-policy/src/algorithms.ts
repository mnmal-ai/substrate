import { createHash, createVerify, type KeyObject, sign, verify } from 'node:crypto';

export type JwtAlgorithm = 'ML-DSA-65' | 'EdDSA' | 'RS256' | 'ES256' | 'HS256';
export type KeyRowAlgorithm = Exclude<JwtAlgorithm, 'HS256'>;
export type MintableAlgorithm = 'ML-DSA-65' | 'EdDSA';

export const JWT_ALGORITHMS: readonly JwtAlgorithm[] = [
  'ML-DSA-65',
  'EdDSA',
  'RS256',
  'ES256',
  'HS256'
];
export const KEY_ROW_ALGORITHMS: readonly KeyRowAlgorithm[] = [
  'ML-DSA-65',
  'EdDSA',
  'RS256',
  'ES256'
];
export const MINTABLE_ALGORITHMS: readonly MintableAlgorithm[] = ['ML-DSA-65', 'EdDSA'];
export const POST_QUANTUM_ALGORITHMS: ReadonlySet<JwtAlgorithm> = new Set<JwtAlgorithm>([
  'ML-DSA-65'
]);
export const DEFAULT_MINT_ALGORITHM: MintableAlgorithm = 'ML-DSA-65';

export function isJwtAlgorithm(v: unknown): v is JwtAlgorithm {
  return typeof v === 'string' && (JWT_ALGORITHMS as readonly string[]).includes(v);
}

export function isKeyRowAlgorithm(v: unknown): v is KeyRowAlgorithm {
  return typeof v === 'string' && (KEY_ROW_ALGORITHMS as readonly string[]).includes(v);
}

/** ed25519→EdDSA, ml-dsa-65→ML-DSA-65, rsa→RS256, ec prime256v1→ES256, anything else → null. */
export function algorithmOfKey(key: KeyObject): KeyRowAlgorithm | null {
  switch (key.asymmetricKeyType as string | undefined) {
    case 'ed25519':
      return 'EdDSA';
    case 'ml-dsa-65':
      return 'ML-DSA-65';
    case 'rsa':
      return 'RS256';
    case 'ec':
      return key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? 'ES256' : null;
    default:
      return null;
  }
}

export function keyMatchesAlgorithm(alg: KeyRowAlgorithm, key: KeyObject): boolean {
  return algorithmOfKey(key) === alg;
}

/** Never throws. Returns false when the key's type is not the alg's. */
export function verifyJws(
  alg: KeyRowAlgorithm,
  key: KeyObject,
  signingInput: Buffer,
  signature: Buffer
): boolean {
  if (!keyMatchesAlgorithm(alg, key)) return false;
  try {
    if (alg === 'EdDSA' || alg === 'ML-DSA-65') return verify(null, signingInput, key, signature);
    const verifier = createVerify(alg === 'RS256' ? 'RSA-SHA256' : 'sha256');
    verifier.update(signingInput);
    // JWT ES256 signatures are IEEE P1363 r||s; Node defaults to DER.
    return alg === 'ES256'
      ? verifier.verify({ key, dsaEncoding: 'ieee-p1363' }, signature)
      : verifier.verify(key, signature);
  } catch {
    return false;
  }
}

export function signJws(alg: MintableAlgorithm, key: KeyObject, signingInput: Buffer): Buffer {
  if (!keyMatchesAlgorithm(alg, key)) throw new Error(`key is not a ${nodeKeyType(alg)} key`);
  return sign(null, signingInput, key);
}

export function nodeKeyType(alg: MintableAlgorithm): 'ml-dsa-65' | 'ed25519' {
  return alg === 'ML-DSA-65' ? 'ml-dsa-65' : 'ed25519';
}

/** 'ml-dsa-65' | 'ML-DSA-65' → 'ML-DSA-65'; 'ed25519' | 'EdDSA' → 'EdDSA'; else null. */
export function parseAlgorithmFlag(v: string): MintableAlgorithm | null {
  if (v === 'ml-dsa-65' || v === 'ML-DSA-65') return 'ML-DSA-65';
  if (v === 'ed25519' || v === 'EdDSA') return 'EdDSA';
  return null;
}

/** `sha256:` + first 8 chars of base64url(sha256(pem)). */
export function keyFingerprint(pem: string): string {
  return `sha256:${createHash('sha256').update(pem).digest('base64url').slice(0, 8)}`;
}
