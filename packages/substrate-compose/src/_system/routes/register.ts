/**
 * POST /substrate/v1/_system/register — public, rate-limited invite redemption.
 *
 * Consumes an invite and issues a Key. Implemented against the raw dataset
 * inside a `withTransaction` so the invite consumption and the key insertion
 * either both land or both don't. The admin gate on `createKey` is
 * intentionally bypassed here — access control IS the invite. Race-safety comes
 * from `dataset.conditionalUpdate` which enforces "consumedAt IS NULL"
 * atomically against concurrent registers.
 */

import { randomBytes } from 'node:crypto';
import type { JwtAlgorithm } from '@mnmal-ai/substrate-policy';
import type { Dataset, HttpHandler, SubstrateResponse } from '@mnmal-ai/substrate-types';
import { extractClientIp, ipCapKey, jsonResponse } from '../../routes/helpers.js';
import { buildAuditRow } from '../install.js';
import type { RateLimiter } from '../rate-limit.js';
import type { KeyRegistry } from '../registry.js';
import { AUDIT_EVENT_TYPE, INVITE_TYPE, inviteRowId, KEY_TYPE } from '../types.js';
import {
  algorithmMatchesKey,
  badRequest,
  base64Url,
  keyTextProblem,
  parseBody,
  parsePublicKeyInfo,
  type RegisterAlgorithm,
  resolveAlgorithm,
  weakKeyResponse
} from './shared.js';

const UUID_SHAPE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface RegisterBody {
  code: string;
  publicKey: string;
  keyName: string;
  algorithm: RegisterAlgorithm;
}

function validateRegisterBody(raw: unknown): RegisterBody | SubstrateResponse {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return badRequest('invalid_body', 'request body must be a JSON object');
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.code !== 'string' || b.code.length === 0) {
    return badRequest('invalid_code', 'code must be a non-empty string');
  }
  if (typeof b.publicKey !== 'string' || b.publicKey.length === 0) {
    return badRequest('invalid_public_key', 'publicKey must be a non-empty PEM string');
  }
  const nameProblem = keyTextProblem('keyName', b.keyName);
  if (typeof b.keyName !== 'string' || nameProblem !== null) {
    return badRequest('invalid_key_name', nameProblem ?? 'keyName must be a non-empty string');
  }
  const algorithm = resolveAlgorithm(b.algorithm, b.publicKey);
  if (typeof algorithm !== 'string') return algorithm;
  return {
    code: b.code,
    publicKey: b.publicKey,
    keyName: b.keyName,
    algorithm
  };
}

export function registerRoute(
  dataset: Dataset,
  registry: KeyRegistry,
  rateLimiter: RateLimiter,
  opts: {
    now?: () => Date;
    trustedProxies: Set<string>;
    acceptedAlgorithms?: ReadonlySet<JwtAlgorithm>;
  }
): HttpHandler {
  const now = opts.now ?? ((): Date => new Date());
  const trustedProxies = opts.trustedProxies;
  return async (req) => {
    // The audit row keeps the raw `string | undefined`; the rate limiter needs
    // a string bucket key, so peer-less requests share an `'unknown'` bucket.
    const clientIp = extractClientIp(req, trustedProxies);
    const ip = clientIp ?? 'unknown';
    const gate = rateLimiter.check(ipCapKey(ip));
    if (!gate.allowed) {
      const retrySeconds = Math.max(1, Math.ceil(gate.retryAfterMs / 1000));
      // Fresh headers object: helpers.ts's shared JSON_HEADERS is frozen.
      return {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': String(retrySeconds)
        },
        body: Buffer.from(
          JSON.stringify({ code: 'rate_limited', retryAfterMs: gate.retryAfterMs }),
          'utf8'
        )
      };
    }

    const parsed = parseBody(req);
    if (!('ok' in parsed)) return parsed;
    const validated = validateRegisterBody(parsed.value);
    if ('status' in validated) return validated;
    const body = validated;
    // Refused before the invite is read, so it stays redeemable.
    if (opts.acceptedAlgorithms !== undefined && !opts.acceptedAlgorithms.has(body.algorithm)) {
      return jsonResponse(422, {
        code: 'algorithm_not_accepted',
        message: `algorithm '${body.algorithm}' is outside this deployment's accepted set (${[...opts.acceptedAlgorithms].join(', ')})`
      });
    }

    const keyInfo = parsePublicKeyInfo(body.publicKey);
    if (keyInfo === null) {
      return badRequest('invalid_public_key', 'publicKey failed to parse as a PEM public key');
    }
    if (!algorithmMatchesKey(body.algorithm, keyInfo)) {
      return badRequest(
        'algorithm_key_mismatch',
        `publicKey type '${keyInfo.kind}${keyInfo.namedCurve ? `:${keyInfo.namedCurve}` : ''}' does not match declared algorithm '${body.algorithm}'`
      );
    }
    const weak = weakKeyResponse(keyInfo);
    if (weak !== null) return weak;

    // Early checks give distinct status codes (400 / 409 / 410) for a missing,
    // consumed or expired invite; the conditional update below re-asserts
    // `consumedAt IS NULL` atomically.
    // An invite minted before row ids were derived has the code itself as its id.
    // A UUID is never such a code: it is a row id, which audit rows show, and
    // must not redeem the invite it names.
    const invite =
      (await dataset.read(INVITE_TYPE, { id: inviteRowId(body.code), limit: 1 })).rows[0] ??
      (UUID_SHAPE.test(body.code)
        ? undefined
        : (await dataset.read(INVITE_TYPE, { id: body.code, limit: 1 })).rows[0]);
    if (invite === undefined) {
      return jsonResponse(400, {
        code: 'invite_not_found',
        message: 'invite code not recognised'
      });
    }
    const inviteId = invite.id as string;
    if (invite.consumedAt != null) {
      return jsonResponse(409, {
        code: 'invite_already_consumed',
        message: 'invite has already been consumed'
      });
    }
    const expired = (): SubstrateResponse =>
      jsonResponse(410, {
        code: 'invite_expired',
        message: 'invite has expired'
      });
    if (inviteExpired(invite, now())) return expired();

    // A named invite's kid, set by the operator at mint; the request body never chooses it.
    // Otherwise 16 random bytes → a 22-char base64url kid; collisions are negligible.
    const named = typeof invite.kid === 'string' && invite.kid.length > 0 ? invite.kid : null;
    const kid = named ?? base64Url(randomBytes(16));
    const kidKeys = async (ds: Dataset): Promise<Array<Record<string, unknown>>> =>
      (await ds.read(KEY_TYPE, { where: { kid: { eq: kid } }, includeDeleted: true })).rows;
    const live = (r: Record<string, unknown>): boolean =>
      r.revokedAt == null && r._deletedAt == null;
    // A named invite stands for the kid as it was at mint, when no key for it was live. A key
    // row created, changed, revoked or deleted since then means the name has been used. Written
    // so an unreadable time on either side counts as used.
    const mintedAt = stampMs((invite._metadata as { createdAt?: unknown } | undefined)?.createdAt);
    const superseded = (keys: Array<Record<string, unknown>>): boolean =>
      keys.some((r) => !(lastTouchedMs(r) < mintedAt));
    const inviteSuperseded = (): SubstrateResponse =>
      jsonResponse(409, {
        code: 'invite_superseded',
        message: `a key was registered for kid '${kid}' after this invite was minted, so the invite no longer redeems — the operator must mint a new one`
      });
    const kidTaken = (): SubstrateResponse =>
      jsonResponse(409, {
        code: 'kid_already_live',
        message: `this invite is for kid '${kid}', which is already registered and live — the operator must revoke that key, or mint an invite for another kid`
      });
    if (named !== null) {
      const keys = await kidKeys(dataset);
      // Refused before the invite is consumed.
      if (keys.some(live)) return kidTaken();
      if (superseded(keys)) return inviteSuperseded();
    }
    const createdAt = now();

    const inviteNamespacesRaw = invite.namespaces;
    const inviteCapabilitiesRaw = invite.capabilities;
    const inviteNamespaces = typeof inviteNamespacesRaw === 'string' ? inviteNamespacesRaw : '';
    const inviteCapabilities =
      typeof inviteCapabilitiesRaw === 'string' ? inviteCapabilitiesRaw : '';

    try {
      await dataset.withTransaction(async (tx) => {
        // Consume the invite first — the conditional predicate is the
        // double-spend guard. A lost race aborts the tx and maps to 409.
        const consumed = await tx.conditionalUpdate(
          INVITE_TYPE,
          inviteId,
          { consumedAt: null },
          { consumedAt: createdAt.toISOString(), consumedBy: kid },
          { kind: 'agent', id: kid }
        );
        if (!consumed.matched) {
          throw new RegisterRaceError();
        }
        // The consumed row is the invite as this transaction holds it, so an
        // invite voided after the early check still redeems nothing.
        if (inviteExpired(consumed.row, now())) throw new InviteExpiredError();
        // Two invites can name one kid. Memory runs a transaction body in one piece, so
        // this read is the guard there; pg's live-kid unique index refuses the write below.
        if (named !== null) {
          const keys = await kidKeys(tx);
          if (keys.some(live)) throw new KidTakenError();
          if (superseded(keys)) throw new InviteSupersededError();
        }

        // Raw dataset write, bypassing the admin policy on `createKey`
        // by design: the invite is the access control. `{ identity, now }`
        // lets the substrate auto-fill `_metadata`.
        await tx.write(
          KEY_TYPE,
          [
            {
              kid,
              name: named ?? body.keyName,
              algorithm: body.algorithm,
              publicKey: body.publicKey,
              namespaces: inviteNamespaces,
              capabilities: inviteCapabilities,
              revokedAt: null
            }
          ],
          { identity: { kind: 'agent', id: kid }, now: createdAt }
        );

        // Audit in the same tx — if this throws, invite consumption and key
        // creation both roll back. The actor is the new kid itself.
        await tx.write(
          AUDIT_EVENT_TYPE,
          [
            buildAuditRow({
              actorKid: kid,
              kind: 'invite_consumed',
              targetKid: inviteId,
              clientIp,
              details: { consumedBy: kid },
              now: createdAt
            })
          ],
          { identity: { kind: 'agent', id: kid }, now: createdAt }
        );
      });
    } catch (err) {
      if (err instanceof RegisterRaceError) {
        return jsonResponse(409, {
          code: 'invite_already_consumed',
          message: 'invite has already been consumed'
        });
      }
      if (err instanceof InviteExpiredError) return expired();
      if (err instanceof InviteSupersededError) return inviteSuperseded();
      if (
        err instanceof KidTakenError ||
        (named !== null && (err as { code?: unknown } | null)?.code === 'unique_violation')
      ) {
        return kidTaken();
      }
      throw err;
    }

    // Post-commit: prime the in-memory key registry so the new kid is
    // immediately verifiable on subsequent requests.
    await registry.refresh(kid);

    const responseNamespaces = inviteNamespaces.length > 0 ? inviteNamespaces.split(',') : [];
    const responseCapabilities = inviteCapabilities.length > 0 ? inviteCapabilities.split(',') : [];
    return jsonResponse(201, {
      kid,
      namespaces: responseNamespaces,
      capabilities: responseCapabilities
    });
  };
}

/** Whether an invite row's `expiresAt` is missing, unreadable or not after `at`. */
function inviteExpired(invite: Record<string, unknown> | null, at: Date): boolean {
  const expiresAt = invite?.expiresAt;
  const expires =
    expiresAt instanceof Date
      ? expiresAt.getTime()
      : typeof expiresAt === 'string'
        ? new Date(expiresAt).getTime()
        : Number.NaN;
  return !(expires > at.getTime());
}

/** Aborts the register tx when the invite expired before it was consumed; surfaces as a 410. */
class InviteExpiredError extends Error {
  override readonly name = 'InviteExpiredError';
  constructor() {
    super('invite expired');
  }
}

/** Aborts the register tx when a key was registered for the invite's kid after the mint. */
class InviteSupersededError extends Error {
  override readonly name = 'InviteSupersededError';
  constructor() {
    super('invite superseded');
  }
}

/** A stored time in ms, or NaN when it is missing or unreadable. */
function stampMs(at: unknown): number {
  return at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : Number.NaN;
}

/** The latest of a key row's created, updated, revoked and deleted times, or NaN with none. */
function lastTouchedMs(row: Record<string, unknown>): number {
  const meta = row._metadata as { createdAt?: unknown; updatedAt?: unknown } | undefined;
  const stamps = [meta?.createdAt, meta?.updatedAt, row.revokedAt, row._deletedAt]
    .map(stampMs)
    .filter((n) => !Number.isNaN(n));
  return stamps.length === 0 ? Number.NaN : Math.max(...stamps);
}

/** Sentinel that aborts the register tx on a lost race; surfaces as a 409. */
class RegisterRaceError extends Error {
  override readonly name = 'RegisterRaceError';
  constructor() {
    super('invite already consumed (race)');
  }
}

/** Aborts the register tx when a named invite's kid became live; surfaces as a 409. */
class KidTakenError extends Error {
  override readonly name = 'KidTakenError';
  constructor() {
    super('kid already live');
  }
}
