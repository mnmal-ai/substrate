/**
 * autoCRUD `get<T>` resolver. Spec: §5.1.
 *
 * Requires `params.id`. Returns the matching row or null. Missing id surfaces
 * as a thrown `ResolverFrameError('missing_id', …)` — policy is a separate
 * concern; a missing id is a programmer/client bug, not an authz event. The
 * engine projects the frame error's code into `envelope.errors` so the client
 * gets a clean validation error rather than internal_error / HTTP 500.
 *
 * The `id` param may be a UUID/legacy id OR a numeric short-form id (e.g.
 * "1"). The raw id is read first, with the frame's fields (common path, one
 * read), and the sidecar is asked only if that misses and the input looks
 * like a short-form integer.
 * A null result means not found — the resolver returns null.
 */

import type {
  Dataset,
  FieldInput,
  ReadParams,
  Row,
  TypedResolver
} from '@mnmal-ai/substrate-types';
import { ResolverFrameError } from '@mnmal-ai/substrate-types';
import { parseShortForm } from '../short-id-resolver.js';
import { coerceId, rejectUnknownParams } from './internal.js';

const KNOWN_GET_PARAMS: ReadonlySet<string> = new Set(['id']);

export function getResolver<T extends Row = Row>(
  typeName: string,
  dataset: Dataset
): TypedResolver<T | null> {
  return async (_ctx, args) => {
    rejectUnknownParams('get', typeName, args.params, KNOWN_GET_PARAMS);
    // Prefer the engine-supplied handle (tx view on mutate-path gets-after-writes).
    const ds = args.dataset ?? dataset;
    const id = coerceId(args.params?.id);
    if (id === undefined) {
      throw new ResolverFrameError(
        'missing_id',
        `getResolver('${typeName}'): params.id is required`,
        { field: 'id' }
      );
    }
    // Forward the caller's field selection so substrates can narrow the
    // body keys materialised from storage. Substrates MAY ignore — memory
    // dataset has no wire to save.
    const readParams: ReadParams = { id };
    const fields = args.fields as FieldInput | undefined;
    if (fields !== undefined) readParams.fields = fields;
    const direct = (await ds.read(typeName, readParams)).rows[0];
    if (direct !== undefined) return direct as T;
    const shortId = parseShortForm(id);
    if (shortId === null) return null;
    const rowId = await ds.resolveShortId(typeName, shortId);
    if (rowId === null) return null;
    const { rows } = await ds.read(typeName, { ...readParams, id: rowId });
    return (rows[0] as T | undefined) ?? null;
  };
}
