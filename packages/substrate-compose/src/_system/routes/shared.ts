/**
 * Shared helpers for the `_system` admin + registration routes: small
 * validators, the `_system` wire-shape `badRequest`, key-material checks and
 * the hosted-namespace guard. `../routes.ts` re-exports the public surface.
 */

import { createPublicKey, type KeyObject } from 'node:crypto';
import type { Engine } from '@mnmal-ai/substrate-core';
import {
  algorithmOfKey,
  grantEntriesConfer,
  grantEntryError,
  isKeyRowAlgorithm,
  KEY_ROW_ALGORITHMS,
  type KeyRowAlgorithm,
  keyMatchesAlgorithm
} from '@mnmal-ai/substrate-policy';
import type { HttpHandler, SubstrateResponse } from '@mnmal-ai/substrate-types';
import { jsonResponse, parseJsonBody } from '../../routes/helpers.js';
import type { IdentityDirectoryConfig } from '../types.js';

// Re-exported for the `_system/index.ts` barrel; defined in `routes/helpers.ts`.
export { extractClientIp } from '../../routes/helpers.js';

export const MAX_TTL_MS = 30 * 86_400_000;
export const DEFAULT_TTL_MS = 86_400_000;
export const MAX_KEY_NAME = 128;

/** Control characters, format characters (bidi controls, zero-width and other invisible marks) and line separators. */
const NOT_DISPLAYABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * Why `value` cannot be stored as a key's kid or name, or `null`. Both are shown to
 * operators, so each is non-empty, at most `MAX_KEY_NAME` characters, and holds nothing
 * that hides, reorders or breaks the text around it. `param` names the value in the message.
 */
export function keyTextProblem(param: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return `${param} must be a non-empty string`;
  if (value.length > MAX_KEY_NAME) return `${param} must be ${MAX_KEY_NAME} characters or fewer`;
  if (NOT_DISPLAYABLE.test(value)) {
    return `${param} must not contain control characters, bidi controls or zero-width characters`;
  }
  return null;
}

export type RegisterAlgorithm = KeyRowAlgorithm;

// `_system` routes return `{ code, message }` rather than helpers.ts's
// `{ error }` shape.
export function badRequest(code: string, message: string): SubstrateResponse {
  return jsonResponse(400, { code, message });
}

export function parseBody(
  req: Parameters<HttpHandler>[0]
): { ok: true; value: unknown } | SubstrateResponse {
  const result = parseJsonBody(req);
  if (result.ok) return { ok: true, value: result.value };
  // helpers.ts surfaces { error: '<message>' }; map to the _system wire shape.
  return badRequest('invalid_body', 'request body must be valid JSON');
}

export function asStringArray(value: unknown): Array<string> | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: Array<string> = [];
  for (const v of value) {
    if (typeof v !== 'string' || v.length === 0) return null;
    out.push(v);
  }
  return out;
}

export function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface AsymmetricKeyInfo {
  key: KeyObject;
  kind: 'rsa' | 'ec' | 'ed25519' | 'ml-dsa-65';
  namedCurve?: string;
  modulusLength?: number;
}

/** RSA keys below this are factorable; NIST retired 1024-bit RSA in 2013. */
export const MIN_RSA_MODULUS_BITS = 2048;

/** A refusal for key material too weak to register, or null when it is fine. */
export function weakKeyResponse(info: AsymmetricKeyInfo): SubstrateResponse | null {
  if (info.kind !== 'rsa' || (info.modulusLength ?? 0) >= MIN_RSA_MODULUS_BITS) return null;
  return badRequest(
    'weak_public_key',
    `RSA publicKey is ${info.modulusLength ?? 'unknown'} bits; at least ${MIN_RSA_MODULUS_BITS} are required`
  );
}

/** The public key a PEM holds, or null when it is unreadable or is a private key. */
export function readPublicKey(pem: string): KeyObject | null {
  // `createPublicKey` accepts a PRIVATE key PEM and silently derives the public
  // half, so a caller who pastes the wrong file would publish their signing
  // key and get a working credential. Refuse any private-key PEM header.
  if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/.test(pem)) return null;
  try {
    return createPublicKey(pem);
  } catch {
    return null;
  }
}

/**
 * The key-row algorithm for a registration: the declared one, or the PEM's own
 * when omitted. A refusal response when it is symmetric, unknown, or underivable.
 */
export function resolveAlgorithm(
  declared: unknown,
  pem: string
): RegisterAlgorithm | SubstrateResponse {
  let algorithm: unknown = declared;
  if (algorithm === undefined) {
    const key = readPublicKey(pem);
    if (key === null) {
      return badRequest('invalid_public_key', 'publicKey failed to parse as a PEM public key');
    }
    algorithm = algorithmOfKey(key) ?? undefined;
  }
  if (algorithm === 'HS256') {
    return badRequest(
      'hmac_not_allowed',
      `symmetric algorithms (e.g. HS256) are rejected at the registration boundary; use ${KEY_ROW_ALGORITHMS.join(' / ')}`
    );
  }
  if (!isKeyRowAlgorithm(algorithm)) {
    return badRequest(
      'unsupported_algorithm',
      `algorithm must be one of ${KEY_ROW_ALGORITHMS.join(' / ')}`
    );
  }
  return algorithm;
}

export function parsePublicKeyInfo(pem: string): AsymmetricKeyInfo | null {
  const key = readPublicKey(pem);
  if (key === null) return null;
  const kind = key.asymmetricKeyType as string | undefined;
  if (kind === 'rsa' || kind === 'ec' || kind === 'ed25519' || kind === 'ml-dsa-65') {
    const info: AsymmetricKeyInfo = { key, kind };
    const namedCurve = key.asymmetricKeyDetails?.namedCurve;
    if (namedCurve !== undefined) info.namedCurve = namedCurve;
    const modulusLength = key.asymmetricKeyDetails?.modulusLength;
    if (modulusLength !== undefined) info.modulusLength = modulusLength;
    return info;
  }
  return null;
}

export function algorithmMatchesKey(alg: RegisterAlgorithm, info: AsymmetricKeyInfo): boolean {
  return keyMatchesAlgorithm(alg, info.key);
}

/**
 * Namespaces in `requested` that this deployment does not host, with any
 * `:capability` suffix stripped. The wildcard `*` is never unhosted.
 *
 * The frame-time namespace gate is a bare string equality, so a misspelt grant
 * would otherwise be stored, reported by `whoami`, and refuse every frame.
 */
export function unhostedNamespaces(
  engine: Engine,
  requested: ReadonlyArray<string>
): Array<string> {
  const hosted = new Set(Object.keys(engine.federatedSchema()));
  // Entries may carry a per-namespace capability suffix: `tasks:read` names
  // the namespace `tasks`.
  const names = requested.map((entry) => {
    const colon = entry.indexOf(':');
    return colon === -1 ? entry : entry.slice(0, colon);
  });
  return [...new Set(names.filter((ns) => ns !== '*' && !hosted.has(ns)))];
}

/** The hosted set, for a refusal that tells the operator the correct spelling. */
export function hostedNamespaces(engine: Engine): Array<string> {
  return Object.keys(engine.federatedSchema()).sort();
}

/**
 * A refusal the caller can lift by saying they meant it — 422, the same
 * confirmable class as `--widen` and `--allow-admin`. A HARD refusal would make
 * this guard the thing operators route around, and registering a kid for a
 * plugin that is about to be installed is legitimate.
 */
export function refuseUnhosted(engine: Engine, unknown: Array<string>): SubstrateResponse {
  return jsonResponse(422, {
    code: 'unknown_namespaces',
    message:
      `this deployment does not host namespace(s): ${unknown.join(', ')}. ` +
      'A grant naming a namespace nobody hosts is accepted by the store and ' +
      'refused at every frame, so it reads as granted and reaches nothing. ' +
      'Fix the spelling, or pass allowUnknownNs to register ahead of a plugin ' +
      'that is not installed yet.',
    unknownNamespaces: unknown,
    hosted: hostedNamespaces(engine)
  });
}

/** A named invite's kid: `<name>` or `<name>@<host>`, each of letters, digits, `.`, `_` and `-`. */
const INVITE_KID = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

/**
 * Why `kid` cannot name an invite's key, or `null`. Narrower than what
 * `POST /_system/keys` takes: the invitee pastes this kid into shells and env files.
 */
export function kidProblem(kid: unknown): { code: 'invalid_kid'; message: string } | null {
  if (typeof kid === 'string' && kid.length <= MAX_KEY_NAME && INVITE_KID.test(kid)) return null;
  return {
    code: 'invalid_kid',
    message: `kid must be '<name>' or '<name>@<host>' of letters, digits, '.', '_' and '-', at most ${MAX_KEY_NAME} characters`
  };
}

/**
 * Refuse a grant that would store but not parse, or that confers admin
 * without `allowAdmin`. `null` when the grant is acceptable.
 */
export function grantRefusal(
  namespaces: Array<string>,
  capabilities: Array<string>,
  adminCapability: string,
  allowAdmin: boolean
): SubstrateResponse | null {
  const problem = grantProblem(namespaces, capabilities, adminCapability, allowAdmin);
  return problem === null ? null : badRequest(problem.code, problem.message);
}

/** {@link grantRefusal}'s verdict as a code and message, for callers that are not routes. */
export function grantProblem(
  namespaces: Array<string>,
  capabilities: Array<string>,
  adminCapability: string,
  allowAdmin: boolean
): { code: string; message: string } | null {
  // An unparseable grant would store, and the key verifier skips a key row
  // whose grant does not parse, so the key would verify nothing.
  const entryError = grantEntryError(namespaces, capabilities);
  if (entryError !== null) {
    return {
      code: 'invalid_grant_entry',
      message: `${entryError} — each entry is '<namespace>' or '<namespace>:<cap>[+<cap>...]'.`
    };
  }
  // Asked of the resolved grant, not the flat list: `namespaces: ['_system:admin']`
  // with `capabilities: ['read']` confers admin.
  if (grantEntriesConfer(namespaces, capabilities, adminCapability) && !allowAdmin) {
    return {
      code: 'admin_requires_opt_in',
      message: `granting the '${adminCapability}' capability requires allowAdmin: true (substrate-admin bootstrap is the deliberate admin path)`
    };
  }
  return null;
}

export interface KeysRouteOptions {
  trustedProxies: Set<string>;
  /**
   * Whether the deployment verifies credentials, so a refusal for want of an
   * identity can say auth is off rather than blame the key.
   */
  authEnabled?: boolean;
  /** Absent → credential-only registration, reported as such in the response. */
  identityDirectory?: IdentityDirectoryConfig;
  /**
   * Capability that counts as admin. Mirrors `SUBSTRATE_ADMIN_CAPABILITY`;
   * defaults to `'admin'`. The POST route's `allowAdmin` opt-in and the PATCH
   * route's guards both ask it, so the two cannot disagree on what is admin.
   */
  adminCapability?: string;
}
