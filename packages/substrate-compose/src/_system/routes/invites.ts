/**
 * POST /substrate/v1/_system/invites — invite mint, for an admin or a holder
 * of `substrate.invite` on `_system`.
 *
 * Mints a Invite row with a server-generated 32-byte base64url code.
 * Dispatched through the engine's `createInvite` mutation, whose policy and
 * interceptor decide who may mint and how wide; the route gate only asks for
 * `mutate`.
 */

import { randomBytes } from 'node:crypto';
import type { Engine } from '@mnmal-ai/substrate-core';
import { encodeList } from '@mnmal-ai/substrate-policy';
import type { HttpHandler } from '@mnmal-ai/substrate-types';
import { buildContext, jsonResponse, refusalStatus } from '../../routes/helpers.js';
import { inviteRowId, SYSTEM_NAMESPACE } from '../types.js';
import {
  asStringArray,
  badRequest,
  base64Url,
  DEFAULT_TTL_MS,
  grantRefusal,
  type KeysRouteOptions,
  kidProblem,
  MAX_TTL_MS,
  parseBody,
  refuseUnhosted,
  unhostedNamespaces
} from './shared.js';

export function invitesRoute(engine: Engine, opts: KeysRouteOptions): HttpHandler {
  return async (req) => {
    const parsed = parseBody(req);
    if (!('ok' in parsed)) return parsed;
    const body = parsed.value;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return badRequest('invalid_body', 'request body must be a JSON object');
    }
    const b = body as Record<string, unknown>;

    const namespaces = asStringArray(b.namespaces);
    if (namespaces === null) {
      return badRequest('invalid_namespaces', 'namespaces must be a non-empty array of strings');
    }
    const capabilities = asStringArray(b.capabilities);
    if (capabilities === null) {
      return badRequest(
        'invalid_capabilities',
        'capabilities must be a non-empty array of strings'
      );
    }
    // A redeemed invite becomes a key, so it passes the checks POST /keys runs.
    const grantError = grantRefusal(
      namespaces,
      capabilities,
      opts.adminCapability ?? 'admin',
      b.allowAdmin === true
    );
    if (grantError !== null) return grantError;
    const unknownNs = unhostedNamespaces(engine, namespaces);
    if (unknownNs.length > 0 && b.allowUnknownNs !== true) {
      return refuseUnhosted(engine, unknownNs);
    }
    if (b.kid !== undefined) {
      const problem = kidProblem(b.kid);
      if (problem !== null) return badRequest(problem.code, problem.message);
    }
    let ttlMs = DEFAULT_TTL_MS;
    if (b.ttlMs !== undefined) {
      const raw = b.ttlMs;
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0 || raw > MAX_TTL_MS) {
        return badRequest(
          'invalid_ttl',
          `ttlMs must be a positive integer <= ${MAX_TTL_MS}ms (30 days)`
        );
      }
      ttlMs = raw;
    }

    // crypto.randomBytes, not Math.random: the code is a bearer secret.
    const code = base64Url(randomBytes(32));
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    // Encode namespaces / capabilities via the shared comma-separated helper —
    // the autoCRUD surface stores them as scalar strings (see types.ts).
    const params: Record<string, unknown> = {
      id: inviteRowId(code),
      namespaces: encodeList(namespaces),
      capabilities: encodeList(capabilities),
      expiresAt: expiresAt.toISOString()
    };
    // The `createInvite` interceptor repeats the admin check, so it needs the opt-in too.
    if (b.allowAdmin === true) params.allowAdmin = true;
    if (b.kid !== undefined) params.kid = b.kid;

    // Dispatch through the engine: the policy on the mutation is what
    // authorises the mint.
    const envelope = await engine.mutate({
      frame: {
        [`${SYSTEM_NAMESPACE}/createInvite`]: {
          params,
          fields: { id: true }
        }
      },
      ctx: buildContext(req, opts.trustedProxies, opts.authEnabled),
      ...(req.signal !== undefined ? { signal: req.signal } : {})
    });

    if (envelope.errors !== undefined && envelope.errors.length > 0) {
      const first = envelope.errors[0];
      const code = first?.code ?? 'internal_error';
      const status =
        code === 'kid_already_live' || code === 'kid_invite_pending' ? 409 : refusalStatus(code);
      return jsonResponse(status, {
        code,
        message: first?.message ?? 'invite creation failed'
      });
    }

    return jsonResponse(201, {
      code,
      expiresAt: expiresAt.toISOString(),
      namespaces,
      capabilities,
      ...(b.kid !== undefined ? { kid: b.kid } : {})
    });
  };
}
