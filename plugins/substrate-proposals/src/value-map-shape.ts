/**
 * The check a value map gets when its rewrite waits for approval: what the
 * rewrite would refuse from the map and the new vocabulary alone, without
 * reading stored rows.
 */

import type { ValueMap } from '@mnmal-ai/substrate-compose';
import { ProposalError } from './errors.js';
import { enumValueProblem } from './field-spec-json.js';

/**
 * Refuse a value map whose key or target `enumValueProblem` names. Anything
 * but an object of entries is left for `assertValueMapShape`. The propose
 * resolver calls it, not the rewrite: a stored map still replays.
 * @throws ProposalError 'invalid_params' naming the first offending key
 */
export function assertValueMapText(map: unknown): void {
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return;
  for (const [key, target] of Object.entries(map)) {
    const problem =
      enumValueProblem(key) ?? (typeof target === 'string' ? enumValueProblem(target) : undefined);
    if (problem !== undefined) {
      throw new ProposalError(
        'invalid_params',
        `valueMap entry ${JSON.stringify(key)}: its key and target each ${problem}`,
        { param: 'valueMap', key }
      );
    }
  }
}

/**
 * What a value map can be checked for without reading stored rows: it maps
 * each key to a string or null, and every non-null target is in the new
 * vocabulary. Keys are not checked: which stored values need a key, a value
 * the old vocabulary no longer holds included, is known only by reading the
 * rows, and the rewrite never consults a key that no stored row carries.
 * @throws ProposalError 'invalid_params' naming the first offending key
 */
export function assertValueMapShape(newEnum: readonly string[], map: ValueMap): void {
  if (typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new ProposalError(
      'invalid_params',
      "'valueMap' must be an object from a stored value to its new value, or to null",
      { param: 'valueMap' }
    );
  }
  for (const [key, target] of Object.entries(map)) {
    const problem =
      target !== null && typeof target !== 'string'
        ? 'its target must be a string or null'
        : typeof target === 'string' && !newEnum.includes(target)
          ? `its target '${target}' is not in the new vocabulary`
          : undefined;
    if (problem !== undefined) {
      throw new ProposalError('invalid_params', `valueMap key '${key}': ${problem}`, {
        param: 'valueMap',
        key
      });
    }
  }
}
