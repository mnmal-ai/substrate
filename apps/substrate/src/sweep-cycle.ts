/**
 * Sweep-cycle step — runs the edge sweep, then (optionally) reaps expired
 * idempotency rows, then (optionally) purges tombstoned rows + edges past
 * their retention horizon, attributing any failure to the right stage so
 * stderr logging points operators at the real source.
 *
 * The chain is a five-step sequence:
 *   1. edge-sweep — reconciles cross-ref edges (§6.3).
 *   2. idempotency-reap — drops expired §5.13 dedup rows. Skipped when no
 *      idempotency store is configured.
 *   3. tombstone-purge — hard-deletes `rows` / `edges` whose
 *      `deleted_at` is older than `SUBSTRATE_TOMBSTONE_RETENTION_DAYS`. Skipped
 *      when not pg-backed (memory mode is ephemeral).
 *   4. embeddings-gc — reaps `embeddings` and `lexical` rows whose backing
 *      `rows` row is gone or soft-deleted (no delete path touches the
 *      plugin-owned tables, so vectors and text orphan without this). Skipped
 *      when not pg-backed.
 *   5. act-result-reap — drops expired `act` result records. Skipped when no
 *      act result store is supplied.
 *
 * An edge-sweep failure rejects with a `SweepStageError` and no later step
 * runs. A failure in any later step is collected in `failures` and the steps
 * after it still run, so one broken step cannot starve the others. The
 * caller formats each as `sweep cycle failed [stage]: …`.
 * Each step is a caller-supplied thunk.
 */

import type { SweepState } from '@mnmal-ai/substrate-types';

export type SweepStage =
  | 'edge-sweep'
  | 'idempotency-reap'
  | 'tombstone-purge'
  | 'embeddings-gc'
  | 'act-result-reap';

export class SweepStageError extends Error {
  override readonly name = 'SweepStageError';
  readonly stage: SweepStage;
  constructor(stage: SweepStage, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.stage = stage;
  }
}

export interface TombstonePurgeResult {
  rows: number;
  edges: number;
}

export interface SweepCycleResult {
  state: SweepState;
  /** `reapExpired()` return value if the reap arm ran; `undefined` otherwise. */
  reap?: unknown;
  /** Tombstone-purge counts when the purge arm ran; `undefined` otherwise. */
  tombstonePurge?: TombstonePurgeResult;
  /** Orphaned-embedding count when the embeddings-gc arm ran; `undefined` otherwise. */
  embeddingsGc?: number;
  /** `reapExpired()` return value of the act result store when that arm ran; `undefined` otherwise. */
  actReap?: unknown;
  /** One entry per step after the edge sweep that failed. The other steps still ran. */
  failures: SweepStageError[];
}

export async function runSweepCycle(
  sweepFn: () => Promise<SweepState>,
  reapFn: (() => Promise<unknown>) | null,
  purgeFn: (() => Promise<TombstonePurgeResult>) | null = null,
  embeddingsGcFn: (() => Promise<number>) | null = null,
  actReapFn: (() => Promise<unknown>) | null = null
): Promise<SweepCycleResult> {
  let nextState: SweepState;
  try {
    nextState = await sweepFn();
  } catch (err) {
    throw new SweepStageError('edge-sweep', err);
  }
  const failures: SweepStageError[] = [];
  const step = async <T>(
    stage: SweepStage,
    fn: (() => Promise<T>) | null
  ): Promise<T | undefined> => {
    if (fn === null) return undefined;
    try {
      return await fn();
    } catch (err) {
      failures.push(new SweepStageError(stage, err));
      return undefined;
    }
  };
  const reap = await step('idempotency-reap', reapFn);
  const tombstonePurge = await step('tombstone-purge', purgeFn);
  const embeddingsGc = await step('embeddings-gc', embeddingsGcFn);
  const actReap = await step('act-result-reap', actReapFn);
  const result: SweepCycleResult = { state: nextState, failures };
  if (actReap !== undefined) result.actReap = actReap;
  if (reap !== undefined) result.reap = reap;
  if (tombstonePurge !== undefined) result.tombstonePurge = tombstonePurge;
  if (embeddingsGc !== undefined) result.embeddingsGc = embeddingsGc;
  return result;
}
