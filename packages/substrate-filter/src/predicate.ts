/**
 * Pure where-clause evaluator. Spec §5.2 / §5.4.
 *
 * Mirrors the predicate semantics the memory dataset applies at `read()` time
 * so live-subscription filter-testing (§5.4 — "does this pushed row still match
 * the subscription's where?") produces the same verdict the initial snapshot
 * would. Living here lets the memory dataset re-use it and the engine consult
 * it without depending on the dataset package.
 *
 * Scope: this evaluator runs on substrate-native row shapes (POJOs). It is
 * deliberately NOT a re-implementation of the pg dataset's SQL generator —
 * there's nothing to run against pg rows inside the engine.
 */

import {
  type Expr,
  type FieldDef,
  type FieldPredicate,
  METADATA_FILTER_FIELDS,
  normalizeIsoTimestamp,
  parseInt64,
  type RefOperand,
  type Row,
  UnsupportedFilterError,
  type WalkAggPredicate,
  type WalkNode,
  type WhereClause
} from '@mnmal-ai/substrate-types';
import { endsWithEscape, LIKE_TRAILING_ESCAPE } from './expr-check.js';
import { evalExpr, likeMatch } from './expr-eval.js';
import { fieldTypeLookup } from './expr-scope.js';
import { getExtensionOperator } from './extension-operators.js';
import {
  assertJsonPathPredicate,
  compareCodePoints,
  evaluateJsonPathPredicate,
  isJsonPathPredicate
} from './json-path.js';
import {
  bindingWalks,
  computeAggTyped,
  evaluateGroup,
  evaluateWalk,
  isRefOperand,
  resolveRef,
  type WalkContext
} from './walk.js';

/**
 * Tier-1 row-metadata column projections.
 *
 * WHERE-clause keys matching these names are resolved against `row._metadata`
 * rather than the body. The six API-level filterable column names map onto the
 * nested `_metadata` shape so callers never need to know the internal layout.
 *
 * `null` is returned for absent projections (legacy rows with no `_metadata`,
 * or rows whose `createdBy`/`updatedBy` is null) — this produces sane
 * null-comparison behaviour (e.g. `{ gt: threshold }` → false; `{ eq: null }`
 * → true) consistent with the existing null-sorts-last ordering contract.
 */
const METADATA_COLUMN_PROJECTIONS: Record<string, (row: Row) => unknown> = {
  createdAt: (row: Row) => row._metadata?.createdAt ?? null,
  updatedAt: (row: Row) => row._metadata?.updatedAt ?? null,
  createdById: (row: Row) => row._metadata?.createdBy?.id ?? null,
  createdByKind: (row: Row) => row._metadata?.createdBy?.kind ?? null,
  updatedById: (row: Row) => row._metadata?.updatedBy?.id ?? null,
  updatedByKind: (row: Row) => row._metadata?.updatedBy?.kind ?? null,
  seq: (row: Row) => row._metadata?.seq ?? null
} as const;

/**
 * Resolve the effective filter value for `name` on `row`.
 *
 * For the 6 Tier-1 metadata column names, value is read from `row._metadata`
 * via the projection table. All other names fall through to direct body access
 * (`row[name]`), preserving the existing filter semantics.
 */
export function getFieldValue(row: Row, name: string): unknown {
  // Own properties only: a name like `constructor` must not read the prototype.
  if (Object.hasOwn(METADATA_COLUMN_PROJECTIONS, name)) {
    return (METADATA_COLUMN_PROJECTIONS[name] as (row: Row) => unknown)(row);
  }
  return Object.hasOwn(row, name) ? row[name] : undefined;
}

/** A type's field declarations, by top-level field name. */
export type FieldDefOf = (field: string) => FieldDef | undefined;

/**
 * Whether `field` holds a date: the `createdAt`/`updatedAt` columns always do,
 * a body field when its declaration says so. Date fields compare as instants.
 */
export function isDateField(field: string, fieldDefOf?: FieldDefOf): boolean {
  const def = METADATA_FILTER_FIELDS[field] ?? fieldDefOf?.(field);
  return def?.kind === 'scalar' && def.type === 'date';
}

function isInt64Field(field: string, fieldDefOf?: FieldDefOf): boolean {
  const def = fieldDefOf?.(field);
  return def?.kind === 'scalar' && def.type === 'int64';
}

/**
 * A predicate on an int64 field with its operands read as bigints, the way pg
 * casts them. An operand that is not an int64 is a caller error; `null` and
 * `$ref` operands pass through.
 */
function int64Predicate(field: string, predicate: unknown): unknown {
  if (predicate === null || typeof predicate !== 'object' || Array.isArray(predicate)) {
    return predicate;
  }
  const one = (op: string, v: unknown): unknown => {
    if (v === null || isRefOperand(v)) return v;
    const n = parseInt64(v);
    if (n === undefined) throw new UnsupportedFilterError(field, op, 'requires an int64 operand');
    return n;
  };
  const out: Record<string, unknown> = {};
  for (const [op, v] of Object.entries(predicate)) {
    out[op] =
      Array.isArray(v) && (op === 'in' || op === 'nin' || op === 'between')
        ? v.map((e) => one(op, e))
        : KNOWN_OPS.has(op)
          ? one(op, v)
          : v;
  }
  return out;
}

const KNOWN_OPS = new Set<string>([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'in',
  'nin',
  'contains',
  'startsWith',
  'endsWith',
  'like',
  'notLike',
  'has'
]);

/**
 * Walk a where-clause for predicates the evaluator cannot honour, WITHOUT a row
 * to test against. Throws the same `UnsupportedFilterError` a real evaluation
 * would.
 *
 * Needed because `evaluateWhere` runs only per candidate row, so an empty
 * collection would otherwise answer a malformed filter with a believable `[]`.
 *
 * Checks operand SHAPES and unknown operators with a scalar operand. An unknown
 * operator over an object leaf is indistinguishable from a nested struct filter
 * without the field's declared kind, which the filter validator holds and a
 * substrate does not, so it is left to the validator.
 *
 * Registered extension operators are skipped — they validate their own operands,
 * and some legacy operands (a bare array) would fail the predicate-object check.
 */
export function assertWhereHonourable(where: WhereClause): void {
  if (where === null || typeof where !== 'object' || Array.isArray(where)) return;
  // `{ _agg, gte: 3 }`: the comparison beside `_agg` is not a field.
  if (Object.hasOwn(where, '_agg')) return;
  for (const [key, child] of Object.entries(where as Record<string, unknown>)) {
    if (key === '$expr') continue;
    if (key === 'AND' || key === 'OR') {
      if (Array.isArray(child)) for (const sub of child) assertWhereHonourable(sub as WhereClause);
      continue;
    }
    if (key === 'NOT') {
      assertWhereHonourable(child as WhereClause);
      continue;
    }
    // Walk nodes and walk aggregates are shaped by the walk validator; only a
    // walk's far-side where is checked here.
    if (key === '_walk') {
      const far = (child as WalkNode | null)?.where;
      if (far !== undefined) assertWhereHonourable(far);
      continue;
    }
    if (key === '_agg') continue;
    if (getExtensionOperator(key) !== undefined) continue;
    assertFieldPredicateHonourable(key, child);
  }
}

function assertFieldPredicateHonourable(field: string, predicate: unknown): void {
  if (predicate === null || typeof predicate !== 'object' || Array.isArray(predicate)) {
    throw new UnsupportedFilterError(
      field,
      '<none>',
      `expected a predicate object such as { eq: ... }, got ${Array.isArray(predicate) ? 'an array' : typeof predicate}`
    );
  }
  if (isJsonPathPredicate(predicate)) {
    assertJsonPathPredicate(field, predicate);
    return;
  }
  const entries = Object.entries(predicate as Record<string, unknown>);
  // No known operator among the keys — either a nested struct filter or a
  // typo'd operator. The LEAF SHAPE separates them: a nested struct's
  // sub-clause is always a predicate OBJECT (`{ address: { city: { eq: 'x' } } }`), while a typo'd
  // operator carries a bare operand (`{ project: { bogusOp: 'x' } }`). So a
  // scalar leaf here is decidably a bad operator, and only object-vs-object
  // (`{ field: { bogusOp: { eq: 'x' } } }`) stays genuinely ambiguous — that
  // one is the validator's, since it needs the field's declared kind.
  if (!entries.some(([k]) => KNOWN_OPS.has(k))) {
    for (const [k, v] of entries) {
      if (getExtensionOperator(k) !== undefined) continue;
      if (v === null || typeof v !== 'object' || Array.isArray(v)) {
        throw new UnsupportedFilterError(field, k, 'is not a recognised filter operator');
      }
      assertFieldPredicateHonourable(k, v);
    }
    return;
  }
  for (const [op, operand] of entries) {
    switch (op) {
      case 'in':
      case 'nin':
        if (!Array.isArray(operand)) {
          throw new UnsupportedFilterError(field, op, 'requires an array value');
        }
        break;
      case 'between':
        if (!Array.isArray(operand) || operand.length !== 2) {
          throw new UnsupportedFilterError(field, op, 'requires a two-element [low, high] array');
        }
        break;
      case 'contains':
      case 'startsWith':
      case 'endsWith':
      case 'like':
      case 'notLike':
        if (typeof operand !== 'string') {
          throw new UnsupportedFilterError(field, op, 'requires a string value');
        }
        if ((op === 'like' || op === 'notLike') && endsWithEscape(operand)) {
          throw new UnsupportedFilterError(field, op, LIKE_TRAILING_ESCAPE);
        }
        break;
      default:
        break;
    }
  }
}

/**
 * `fieldDefOf` names the row type's declared fields, so `date` fields compare
 * as instants (as pg's timestamptz does). Without it, only `createdAt` and
 * `updatedAt` do; nested struct fields always compare as written.
 *
 * `walk` lets `_walk` nodes and `$ref` operands reach other rows; without it
 * either one throws. The `any` walks with `as` in one AND group are jointly
 * quantified (see `evaluateGroup`).
 */
export function evaluateWhere(
  row: Row,
  where: WhereClause,
  fieldDefOf?: FieldDefOf,
  walk?: WalkContext
): boolean {
  if (walk !== undefined) {
    const group = bindingWalksOf(where);
    if (group.length > 0) return evaluateGroup(row, where, fieldDefOf, walk, group);
  }
  return evaluateMembers(row, where, fieldDefOf, walk, NO_WALKS);
}

const BINDING_WALKS = new WeakMap<object, WalkNode[]>();

/**
 * {@link bindingWalks}, kept per where object: a read evaluates one where
 * against every row, and the answer depends on the where alone. The walk
 * nodes are the where's own, so a where must not be changed between rows.
 */
function bindingWalksOf(where: WhereClause): WalkNode[] {
  if (where === null || typeof where !== 'object') return bindingWalks(where);
  let group = BINDING_WALKS.get(where);
  if (group === undefined) {
    group = bindingWalks(where);
    BINDING_WALKS.set(where, group);
  }
  return group;
}

const NO_WALKS: ReadonlySet<WalkNode> = new Set();

/**
 * {@link evaluateWhere} for one AND group under its current assignment: the
 * `bound` walks hold already, so they are skipped. Conjuncts stay in the
 * group; OR and NOT branches start their own.
 */
export function evaluateMembers(
  row: Row,
  where: WhereClause,
  fieldDefOf: FieldDefOf | undefined,
  walk: WalkContext | undefined,
  bound: ReadonlySet<WalkNode>
): boolean {
  if (where === null || typeof where !== 'object' || Array.isArray(where)) return true;
  if (Object.hasOwn(where, '_agg')) {
    if (walk === undefined)
      throw new UnsupportedFilterError('_agg', '<none>', 'walk aggregates need a walk context');
    return evaluateAggPredicate(row, where as WalkAggPredicate, walk);
  }
  for (const [k, child] of Object.entries(where as Record<string, unknown>)) {
    if (k === 'AND') {
      if (Array.isArray(child)) {
        for (const sub of child) {
          if (!evaluateMembers(row, sub as WhereClause, fieldDefOf, walk, bound)) return false;
        }
      }
    } else if (k === 'OR') {
      if (Array.isArray(child)) {
        let any = false;
        for (const sub of child) {
          if (evaluateWhere(row, sub as WhereClause, fieldDefOf, walk)) {
            any = true;
            break;
          }
        }
        if (!any) return false;
      }
    } else if (k === 'NOT') {
      if (evaluateWhere(row, child as WhereClause, fieldDefOf, walk)) return false;
    } else if (k === '$expr') {
      // Checked by the validator; a null result (SQL NULL) is not a match.
      if (evalExpr(child as Expr, row, { fieldType: fieldTypeLookup(fieldDefOf) }) !== true)
        return false;
    } else if (k === '_walk') {
      if (walk === undefined)
        throw new UnsupportedFilterError(k, '<none>', 'walks need a walk context');
      const node = child as WalkNode;
      if (!bound.has(node) && !evaluateWalk(row, node, walk)) return false;
    } else {
      const asDate = isDateField(k, fieldDefOf);
      const ref = walk === undefined ? undefined : (r: RefOperand) => resolveRef(r, asDate, walk);
      const pred = isInt64Field(k, fieldDefOf) ? int64Predicate(k, child) : child;
      if (!evaluateFieldPredicate(k, getFieldValue(row, k), pred, asDate, ref)) return false;
    }
  }
  return true;
}

/**
 * `{ _agg, <cmp>: v }` on this row, compared by the aggregate's kind (dates as
 * instants, int64 as bigints). A null aggregate, or a `$ref` operand that resolves to null,
 * matches nothing, as SQL NULL.
 */
function evaluateAggPredicate(row: Row, where: WalkAggPredicate, walk: WalkContext): boolean {
  const { value, asDate } = computeAggTyped(row, where._agg, walk);
  if (value == null) return false;
  const { _agg, ...cmp } = where;
  // An int64 aggregate compares with its operands read as bigints, as an int64 field does.
  const operands = (typeof value === 'bigint' ? int64Predicate('_agg', cmp) : cmp) as Record<
    string,
    unknown
  >;
  for (const [op, raw] of Object.entries(operands)) {
    const operand = isRefOperand(raw) ? resolveRef(raw, asDate, walk) : raw;
    if (operand == null) return false;
    if (!applyOp('_agg', op, value, operand, asDate)) return false;
  }
  return true;
}

function evaluateFieldPredicate(
  field: string,
  value: unknown,
  predicate: unknown,
  asDate = false,
  ref?: (operand: RefOperand) => unknown
): boolean {
  if (predicate === null || typeof predicate !== 'object' || Array.isArray(predicate)) {
    // `where: { kind: 'depends_on' }` — a bare value where an operator object
    // belongs. Throw rather than return false: a silent non-match here
    // disagrees with pg and hides the caller's mistake.
    throw new UnsupportedFilterError(
      field,
      '<none>',
      `expected a predicate object such as { eq: ... }, got ${Array.isArray(predicate) ? 'an array' : typeof predicate}`
    );
  }
  // Json path predicate. Checked before the struct discriminator:
  // `path` is not an operator, so that branch would read it as a sub-field.
  if (isJsonPathPredicate(predicate)) return evaluateJsonPathPredicate(field, value, predicate);
  const p = predicate as FieldPredicate & Record<string, unknown>;
  const keys = Object.keys(p);
  const hasOp = keys.some((k) => KNOWN_OPS.has(k));
  // A predicate with no known-operator keys is a nested where against a struct
  // field's sub-schema; recurse on the value as if it were a row.
  if (!hasOp && keys.length > 0) {
    // A null/absent struct is a legitimate non-match — the row simply has no
    // sub-object to test.
    if (value === null || value === undefined) return false;
    // A PRIMITIVE value is different in kind. No nested where can apply to a
    // string or a number, so these keys were meant as operators and none is
    // recognised — throw rather than report a silent non-match.
    if (typeof value !== 'object') {
      throw new UnsupportedFilterError(
        field,
        keys[0] ?? '<none>',
        'is not a recognised filter operator, and the field holds a ' +
          `${typeof value} so it cannot be a nested struct filter either`
      );
    }
    return evaluateWhere(value as Row, p as WhereClause);
  }

  for (const op of keys) {
    let operand = p[op as keyof FieldPredicate] as unknown;
    if (isRefOperand(operand)) {
      if (ref === undefined)
        throw new UnsupportedFilterError(field, op, '$ref needs a walk context');
      operand = ref(operand);
      // A null `$ref` is never true, eq and neq included: they keep their
      // is-null meaning only for a literal null.
      if (operand == null) return false;
    }
    if (!applyOp(field, op, value, operand, asDate)) return false;
  }
  return true;
}

function applyOp(
  field: string,
  op: string,
  value: unknown,
  operand: unknown,
  asDate: boolean
): boolean {
  switch (op) {
    case 'eq':
      return equals(value, operand, asDate);
    case 'neq':
      return !equals(value, operand, asDate);
    case 'gt':
      return rangeCmp(value, operand, asDate) > 0;
    case 'gte':
      return rangeCmp(value, operand, asDate) >= 0;
    case 'lt':
      return rangeCmp(value, operand, asDate) < 0;
    case 'lte':
      return rangeCmp(value, operand, asDate) <= 0;
    case 'between': {
      if (!Array.isArray(operand) || operand.length !== 2) {
        throw new UnsupportedFilterError(field, op, 'requires a two-element [low, high] array');
      }
      return rangeCmp(value, operand[0], asDate) >= 0 && rangeCmp(value, operand[1], asDate) <= 0;
    }
    case 'in':
    case 'nin': {
      if (!Array.isArray(operand)) {
        throw new UnsupportedFilterError(field, op, 'requires an array value');
      }
      const member = operand.some((e) => equals(value, e, asDate));
      return op === 'in' ? member : !member;
    }
    // The OPERAND being a non-string is a caller error; the row VALUE being a
    // non-string is a data fact. Only the first throws — conflating them would
    // turn "this row holds a number" into a query failure.
    case 'contains':
    case 'startsWith':
    case 'endsWith': {
      if (typeof operand !== 'string') {
        throw new UnsupportedFilterError(field, op, 'requires a string value');
      }
      if (typeof value !== 'string') return false;
      const v = value.toLowerCase();
      const o = operand.toLowerCase();
      if (op === 'contains') return v.includes(o);
      if (op === 'startsWith') return v.startsWith(o);
      return v.endsWith(o);
    }
    // Case-sensitive, over code points; a non-string value never matches, as SQL NULL.
    case 'like':
    case 'notLike': {
      if (typeof operand !== 'string') {
        throw new UnsupportedFilterError(field, op, 'requires a string value');
      }
      if (endsWithEscape(operand))
        throw new UnsupportedFilterError(field, op, LIKE_TRAILING_ESCAPE);
      if (typeof value !== 'string') return false;
      return likeMatch(value, operand) === (op === 'like');
    }
    case 'has':
      // List-element membership: `value` is the row's list, `operand` the
      // element. Element-typed equality (so number 10 ≠ string "10"). An
      // empty or non-array value never matches.
      return Array.isArray(value) && value.some((e) => equals(e, operand));
    default:
      // Unreachable via a validated filter — KNOWN_OPS gates entry to this
      // switch and the engine validates first. Throws rather than returning a
      // silent `false` when validation was skipped.
      throw new UnsupportedFilterError(field, op, 'is not a recognised filter operator');
  }
}

function equals(a: unknown, b: unknown, asDate = false): boolean {
  // Treat null and undefined as equivalent. Mirrors pg's behaviour where
  // `body ->> 'field'` returns SQL NULL for both absent keys and explicit
  // JSONB nulls. Without this branch, `eq: null` and `in: [..., null]` miss
  // rows whose field is absent (value === undefined), diverging from pg.
  if (a == null && b == null) return true;
  if (asDate || a instanceof Date || b instanceof Date) {
    // A stored value pg's substrate_ts reads as NULL never matches.
    const at = storedMicros(a);
    const bt = toMicros(b);
    return at !== undefined && bt !== undefined && at === bt;
  }
  return a === b;
}

/**
 * {@link compareFilterValues} for a range operator, or NaN, which fails every
 * ordered test, where pg's compare is NULL: a null value, a non-number value
 * against a number operand (substrate_num), or either side not an instant in
 * date mode (substrate_ts).
 */
function rangeCmp(value: unknown, operand: unknown, asDate: boolean): number {
  if (value == null) return Number.NaN;
  if (typeof operand === 'number' && typeof value !== 'number') return Number.NaN;
  if (
    (asDate || value instanceof Date || operand instanceof Date) &&
    (storedMicros(value) === undefined || toMicros(operand) === undefined)
  ) {
    return Number.NaN;
  }
  return compareFilterValues(value, operand, asDate);
}

/**
 * Orders two filter values: nullish last, dates (when `asDate`, or either side
 * is a `Date`) by instant, numbers numerically, anything else as text by code point.
 */
export function compareFilterValues(a: unknown, b: unknown, asDate = false): number {
  // Nullish sorts last — matches pg's `NULLS LAST` default and the memory
  // dataset's orderBy convention.
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (asDate || a instanceof Date || b instanceof Date) {
    const at = toMicros(a);
    const bt = toMicros(b);
    if (at !== undefined && bt !== undefined) return at < bt ? -1 : at > bt ? 1 : 0;
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    // A cursor carries an int64 as decimal text.
    const x = parseInt64(a);
    const y = parseInt64(b);
    if (x !== undefined && y !== undefined) return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  // By code point, as pg's COLLATE "C" orders UTF-8; JS `<` orders UTF-16 units.
  return compareCodePoints(String(a), String(b));
}

/**
 * {@link toMicros} for a stored value: `undefined` wherever `substrate_ts` is
 * NULL, a number included. Only the shared ISO grammar is read; operands are
 * cast leniently, as pg's `tsParam` casts them.
 */
export function storedMicros(v: unknown): bigint | undefined {
  if (v instanceof Date) return toMicros(v);
  if (typeof v !== 'string' || normalizeIsoTimestamp(v) === undefined) return undefined;
  return toMicros(v);
}

/**
 * A row value as pg sorts it: a date-field value `substrate_ts` cannot read, or
 * a number-field value that is not a number, becomes null and sorts last.
 */
export function asSortValue(field: string, value: unknown, fieldDefOf?: FieldDefOf): unknown {
  if (value == null) return value;
  if (isDateField(field, fieldDefOf)) return storedMicros(value) === undefined ? null : value;
  const def = METADATA_FILTER_FIELDS[field] ?? fieldDefOf?.(field);
  if (def?.kind === 'scalar' && def.type === 'number' && typeof value !== 'number') return null;
  // A cursor carries an int64 as decimal text, so a string that reads as one is kept.
  if (def?.kind === 'scalar' && def.type === 'int64' && parseInt64(value) === undefined) {
    return null;
  }
  return value;
}

/**
 * Microseconds since the epoch, pg's timestamptz precision, as a bigint: a
 * double is exact only to 2^53 µs (about 1685-2255), and the grammar spans
 * years 0001-9999. `Date.parse` keeps only milliseconds, so the 4th-6th
 * fraction digits are added back. A number is read as epoch milliseconds;
 * anything unparseable is `undefined`.
 */
function toMicros(v: unknown): bigint | undefined {
  if (v instanceof Date) return msToMicros(v.getTime());
  if (typeof v === 'number') return msToMicros(v);
  if (typeof v !== 'string') return undefined;
  // The grammar's own form (no offset is UTC); anything else as Date.parse reads it.
  const iso = normalizeIsoTimestamp(v) ?? v;
  const micros = msToMicros(Date.parse(iso));
  if (micros === undefined) return undefined;
  const frac = /[T ][\d:]+\.(\d+)/.exec(iso)?.[1] ?? '';
  return micros + BigInt(frac.padEnd(6, '0').slice(3, 6));
}

/** Epoch milliseconds as microseconds, exact: `ms * 1000` as a double is not, past 2^53. */
function msToMicros(ms: number): bigint | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const whole = Math.floor(ms);
  return BigInt(whole) * 1000n + BigInt(Math.round((ms - whole) * 1000));
}
