/**
 * The check a value map gets when its rewrite waits for approval: everything
 * that can be known of it without reading stored rows.
 */

import type { ValueMap } from '@mnmal-ai/substrate-compose';
import { ProposalError } from './errors.js';

/** Why the entry `key → target` of a value map cannot apply, or undefined when it can. */
function problemWith(
  key: string,
  target: unknown,
  oldEnum: readonly string[] | null,
  newEnum: readonly string[]
): string | undefined {
  if (target !== null && typeof target !== 'string') return 'its target must be a string or null';
  if (oldEnum !== null && !oldEnum.includes(key)) {
    return 'it is not a value of the current vocabulary';
  }
  if (oldEnum !== null && newEnum.includes(key)) return 'the new vocabulary keeps it';
  if (typeof target === 'string' && !newEnum.includes(target)) {
    return `its target '${target}' is not in the new vocabulary`;
  }
  return undefined;
}

/**
 * What a value map can be checked for without reading stored rows: every key is a value of the
 * old vocabulary that the new one drops, and every non-null target is in the new vocabulary.
 * The keys go unchecked when the old field declares no vocabulary (`oldEnum` null).
 * @throws ProposalError 'invalid_params' naming the first offending key
 */
export function assertValueMapShape(
  oldEnum: readonly string[] | null,
  newEnum: readonly string[],
  map: ValueMap
): void {
  if (typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new ProposalError(
      'invalid_params',
      "'valueMap' must be an object from a stored value to its new value, or to null",
      { param: 'valueMap' }
    );
  }
  for (const [key, target] of Object.entries(map)) {
    const problem = problemWith(key, target, oldEnum, newEnum);
    if (problem !== undefined) {
      throw new ProposalError('invalid_params', `valueMap key '${key}': ${problem}`, {
        param: 'valueMap',
        key
      });
    }
  }
}
