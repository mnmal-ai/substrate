/**
 * GET /health — unauthenticated liveness probe.
 *
 * Returns 200 + `{ status: 'ok', warnings, version, uptimeSeconds, pool? }` unconditionally
 * when the server is up. Probes and load balancers just need a 200 — the body
 * is a small diagnostic for humans running `curl /health` from the terminal.
 *
 * Deliberately shallow: this endpoint does NOT ping the dataset. If the server
 * process is running, the Fastify event loop is alive, and probes should get
 * an immediate 200. Readiness (dataset reachable, migrations applied) is a
 * separate concern.
 *
 * No auth: probes shouldn't need tokens, and version + uptime are meant to be
 * public.
 */

import type { HttpHandler, PoolStats } from '@mnmal-ai/substrate-types';
import { jsonResponse } from './helpers.js';

export interface HealthDeps {
  version: string;
  /** `Date.now()` timestamp at server start. Set once in compose(). */
  startedAt: number;
  /**
   * Standing faults that do not make the server unhealthy, e.g. a coordinator's
   * post-write hook failing. They never change `status`.
   */
  warnings: () => Promise<string[]>;
  /** The store's connection pool counts, when the store has a pool. */
  pool?: () => PoolStats;
  /** File-registry keys the algorithm policy left out. A count only: /health is open. */
  skippedFileKeys?: number;
}

export function healthRoute(deps: HealthDeps): HttpHandler {
  return async () =>
    jsonResponse(200, {
      status: 'ok',
      warnings: await deps.warnings(),
      version: deps.version,
      // Kept for older MCP bridges, which read it to decide whether to teach walks.
      walks: true,
      uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
      ...(deps.pool !== undefined ? { pool: deps.pool() } : {}),
      ...(deps.skippedFileKeys !== undefined && deps.skippedFileKeys > 0
        ? { auth: { skippedFileKeys: deps.skippedFileKeys } }
        : {})
    });
}
