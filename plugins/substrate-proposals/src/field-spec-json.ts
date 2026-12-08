/**
 * Wire format for proposable field definitions. Mirrors `FieldDef` from
 * `@mnmal-ai/substrate-types` one-for-one, but only covers the subset that
 * autoCRUD can serve. Anything outside this surface cannot be proposed
 * and must land through code.
 */

import {
  field,
  RESERVED_AUTOCRUD_FIELD_NAMES,
  reservedMetadataFieldMessage
} from '@mnmal-ai/substrate-sdk';
import type {
  FieldDef,
  FieldDefCrossRef,
  FieldDefList,
  FieldDefScalar,
  FieldDefStruct,
  OnDelete
} from '@mnmal-ai/substrate-types';
import { ProposalError } from './errors.js';

export type ScalarType =
  | 'string'
  | 'number'
  | 'int16'
  | 'int32'
  | 'int64'
  | 'boolean'
  | 'date'
  | 'json';

export interface ScalarSpec {
  kind: 'scalar';
  type: ScalarType;
  indexed?: boolean;
  nullable?: boolean;
  readonly?: boolean;
  enum?: readonly string[];
  aliases?: Record<string, string>;
  strict?: boolean;
  implies?: Record<string, Record<string, unknown>>;
}

export interface CrossRefSpec {
  kind: 'crossRef';
  ns: string;
  type: string;
  onDelete?: OnDelete;
  indexed?: boolean;
  nullable?: boolean;
}

export interface StructSpec {
  kind: 'struct';
  fields: Record<string, FieldSpecJson>;
  nullable?: boolean;
}

export interface ListSpec {
  kind: 'list';
  of: FieldSpecJson;
  nullable?: boolean;
}

export type FieldSpecJson = ScalarSpec | CrossRefSpec | StructSpec | ListSpec;

/**
 * Type and field names a proposal may introduce. They become segments of
 * `<ns>/<Type>` frame keys and autoCRUD operation names, so a '/' or an
 * empty name would register something no caller can address.
 */
export const PROPOSABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** @throws ProposalError `invalid_params` when `value` is not a proposable name */
export function assertProposableName(param: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || !PROPOSABLE_NAME.test(value)) {
    throw new ProposalError(
      'invalid_params',
      `'${param}' must match ${PROPOSABLE_NAME.source}, got ${JSON.stringify(value)}`,
      { param }
    );
  }
}

/** Control characters, format characters (bidi controls, zero-width and other invisible marks) and line separators. */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
/** As `HIDDEN`, less the line break and the tab that free text may hold. */
const HIDDEN_IN_PROSE = /(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** The longest reason a proposal or a decision on one may give. */
export const MAX_REASON_LENGTH = 2000;
/** The longest enum value, alias or value-map entry a proposal may introduce. */
export const MAX_ENUM_VALUE_LENGTH = 200;

/**
 * Refuse free text an approver could not read as written: too long, or holding
 * characters that hide, reorder or overwrite the text around them. The resolvers
 * call it, not apply: a stored proposal still replays.
 *
 * @throws ProposalError `invalid_params` naming `param`
 */
export function assertReasonText(param: string, text: string): void {
  const problem =
    text.length > MAX_REASON_LENGTH
      ? `must be at most ${MAX_REASON_LENGTH} characters`
      : HIDDEN_IN_PROSE.test(text)
        ? 'must not contain control characters other than line breaks and tabs, bidi controls or zero-width characters'
        : undefined;
  if (problem !== undefined) {
    throw new ProposalError('invalid_params', `'${param}' ${problem}`, { param });
  }
}

/** Why `value` cannot be an enum value, an alias or a value-map entry, or undefined when it can. */
export function enumValueProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return 'must be a non-empty string';
  if (value.length > MAX_ENUM_VALUE_LENGTH) {
    return `must be at most ${MAX_ENUM_VALUE_LENGTH} characters`;
  }
  if (HIDDEN.test(value)) {
    return 'must not contain control characters, bidi controls or zero-width characters';
  }
  return undefined;
}

/**
 * Refuse an enum value or alias, at any depth in `spec`, that `enumValueProblem`
 * names. The resolvers call it, not apply: a stored proposal still replays.
 *
 * @throws ProposalError `invalid_field_spec` naming the field and the value
 */
export function assertEnumValues(fieldName: string, spec: FieldSpecJson): void {
  if (spec.kind === 'list') {
    assertEnumValues(fieldName, spec.of);
    return;
  }
  if (spec.kind === 'struct') {
    for (const inner of Object.values(spec.fields)) assertEnumValues(fieldName, inner);
    return;
  }
  if (spec.kind !== 'scalar' || spec.enum === undefined) return;
  const refuse = (why: string): never => {
    throw new ProposalError('invalid_field_spec', `Field '${fieldName}': ${why}`, { fieldName });
  };
  if (!Array.isArray(spec.enum)) refuse('enum must be an array of strings');
  const aliases: unknown = spec.aliases;
  const aliasKeys = typeof aliases === 'object' && aliases !== null ? Object.keys(aliases) : [];
  for (const value of [...spec.enum, ...aliasKeys] as unknown[]) {
    const problem = enumValueProblem(value);
    if (problem !== undefined) refuse(`enum value ${JSON.stringify(value)} ${problem}`);
  }
}

/**
 * A name as a reader could mistake it: `I`, `l` and `1` become one character,
 * `O` and `0` another, and the rest is lower-cased.
 */
export function nameSkeleton(name: string): string {
  return name.replace(/[Il1]/g, 'l').replace(/[O0]/g, 'o').toLowerCase();
}

/** Whether `a` and `b` are different names that read as one: equal but for case, or by skeleton. */
export function looksLike(a: string, b: string): boolean {
  return a !== b && (a.toLowerCase() === b.toLowerCase() || nameSkeleton(a) === nameSkeleton(b));
}

/** Why a proposed crossRef may not target `ref`, or null when it may. */
export type CrossRefTargetCheck = (ref: CrossRefSpec) => string | null;

/**
 * Refuse a crossRef, at any depth in `spec`, that `check` gives a reason against.
 *
 * @throws ProposalError `invalid_field_spec` naming the field and the reason
 */
export function assertCrossRefTargets(
  fieldName: string,
  spec: FieldSpecJson,
  check: CrossRefTargetCheck
): void {
  for (const ref of crossRefsIn(spec)) {
    const reason = check(ref);
    if (reason !== null) {
      throw new ProposalError('invalid_field_spec', `Field '${fieldName}': ${reason}`, {
        fieldName
      });
    }
  }
}

function crossRefsIn(spec: FieldSpecJson): CrossRefSpec[] {
  switch (spec.kind) {
    case 'crossRef':
      return [spec];
    case 'list':
      return crossRefsIn(spec.of);
    case 'struct':
      return Object.values(spec.fields).flatMap(crossRefsIn);
    default:
      return [];
  }
}

const SCALAR_TYPES: ReadonlySet<ScalarType> = new Set([
  'string',
  'number',
  'int16',
  'int32',
  'int64',
  'boolean',
  'date',
  'json'
]);

const ON_DELETE: ReadonlySet<string> = new Set<OnDelete>([
  'set_null',
  'cascade',
  'restrict',
  'orphan'
]);

export function parseFieldSpec(json: FieldSpecJson): FieldDef {
  switch (json.kind) {
    case 'scalar': {
      if (!SCALAR_TYPES.has(json.type)) {
        throw new Error(`unsupported scalar type: ${String(json.type)}`);
      }
      // Unset stays unset, as with the SDK's field builders: no index, still a search handle.
      const def: FieldDefScalar = { kind: 'scalar', type: json.type };
      if (json.indexed !== undefined) def.indexed = json.indexed;
      if (json.nullable !== undefined) def.nullable = json.nullable;
      if (json.readonly !== undefined) def.readonly = json.readonly;
      if (json.enum !== undefined) def.enum = json.enum;
      if (json.aliases !== undefined || json.strict !== undefined || json.implies !== undefined) {
        if (json.enum === undefined) {
          throw new Error('aliases, strict and implies need an enum to govern');
        }
        // field.vocab owns the vocabulary rules; reuse them rather than restate.
        const vocab = field.vocab(json.enum, {
          ...(json.aliases !== undefined ? { aliases: json.aliases } : {}),
          ...(json.strict !== undefined ? { strict: json.strict } : {}),
          ...(json.implies !== undefined ? { implies: json.implies } : {})
        });
        if (vocab.aliases !== undefined) def.aliases = vocab.aliases;
        if (vocab.strict !== undefined) def.strict = vocab.strict;
        if (vocab.implies !== undefined) def.implies = vocab.implies;
      }
      return def;
    }
    case 'crossRef': {
      if ('onMissing' in json && json.onMissing !== undefined) {
        throw new Error(
          'onMissing is not supported via propose_field; declare it in a hand-authored namespace instead'
        );
      }
      if (typeof json.ns !== 'string') throw new Error('crossRef ns must be a string');
      if (typeof json.type !== 'string') throw new Error('crossRef type must be a string');
      if (json.onDelete !== undefined && !ON_DELETE.has(json.onDelete)) {
        throw new Error(
          `crossRef onDelete must be set_null, cascade, restrict or orphan, got ${JSON.stringify(json.onDelete)}`
        );
      }
      const def: FieldDefCrossRef = {
        kind: 'crossRef',
        ns: json.ns,
        type: json.type,
        onDelete: json.onDelete ?? 'set_null',
        indexed: json.indexed ?? true
      };
      if (json.nullable !== undefined) def.nullable = json.nullable;
      return def;
    }
    case 'struct': {
      const fields: Record<string, FieldDef> = {};
      for (const [name, spec] of Object.entries(json.fields)) {
        if (!PROPOSABLE_NAME.test(name)) throw new Error(`invalid struct field name '${name}'`);
        fields[name] = parseFieldSpec(spec);
      }
      const def: FieldDefStruct = { kind: 'struct', fields };
      if (json.nullable !== undefined) def.nullable = json.nullable;
      return def;
    }
    case 'list': {
      const def: FieldDefList = { kind: 'list', of: parseFieldSpec(json.of) };
      if (json.nullable !== undefined) def.nullable = json.nullable;
      return def;
    }
    default: {
      const exhaustive: never = json;
      throw new Error(`unknown field spec kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export function stringifyFieldDef(def: FieldDef): FieldSpecJson {
  switch (def.kind) {
    case 'scalar': {
      const out: ScalarSpec = { kind: 'scalar', type: def.type };
      if (def.indexed !== undefined) out.indexed = def.indexed;
      if (def.nullable !== undefined) out.nullable = def.nullable;
      if (def.readonly !== undefined) out.readonly = def.readonly;
      if (def.enum !== undefined) out.enum = def.enum;
      if (def.aliases !== undefined) out.aliases = { ...def.aliases };
      if (def.strict !== undefined) out.strict = def.strict;
      if (def.implies !== undefined) out.implies = { ...def.implies };
      return out;
    }
    case 'crossRef': {
      const out: CrossRefSpec = { kind: 'crossRef', ns: def.ns, type: def.type };
      if (def.onDelete !== undefined) out.onDelete = def.onDelete;
      // indexed=true is the default for crossRef (applied by parseFieldSpec); omit it so
      // stringify(parse(json)) === json when the caller didn't set indexed explicitly.
      if (def.indexed === false) out.indexed = false;
      if (def.nullable !== undefined) out.nullable = def.nullable;
      return out;
    }
    case 'struct': {
      const fields: Record<string, FieldSpecJson> = {};
      for (const [name, inner] of Object.entries(def.fields)) {
        fields[name] = stringifyFieldDef(inner);
      }
      const out: StructSpec = { kind: 'struct', fields };
      if (def.nullable !== undefined) out.nullable = def.nullable;
      return out;
    }
    case 'list': {
      const out: ListSpec = { kind: 'list', of: stringifyFieldDef(def.of) };
      if (def.nullable !== undefined) out.nullable = def.nullable;
      return out;
    }
    default: {
      const exhaustive: never = def;
      throw new Error(`unknown FieldDef kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Refuse a proposed field the engine injects (`shortId`), which apply would overwrite.
 * The resolvers call it, not apply: a stored proposal that names one still replays.
 *
 * @throws ProposalError `invalid_params` naming `fieldName`
 */
export function assertNotEngineInjected(fieldName: string): void {
  if (RESERVED_AUTOCRUD_FIELD_NAMES.includes(fieldName)) {
    throw new ProposalError(
      'invalid_params',
      `\`${fieldName}\` is a reserved field name, auto-injected by the engine`,
      { param: 'fieldName', fieldName }
    );
  }
}

/** The longest proposed field name: longer ones are stored under a cut, hashed column name. */
export const MAX_FIELD_NAME = 60;
/** The form storage gives a column whose field name it had to fold or cut. */
const HASHED_COLUMN_FORM = /^[a-z0-9_]*_[0-9a-f]{8}$/;

/**
 * Refuse a new field whose stored column could be another field's, or whose
 * name reads as another field's. Storage folds a name to lower case and, when
 * that changed it or it is too long, appends eight hex characters of a hash.
 * So a name is refused when it is too long, already has that hashed form, or
 * differs from one of `siblings` (the type's other field names) only by case
 * or only in characters `nameSkeleton` folds. The resolvers call it, not
 * apply: a stored proposal still replays.
 *
 * @throws ProposalError `invalid_params` naming `fieldName`
 */
export function assertStorableFieldName(fieldName: string, siblings: Iterable<string>): void {
  const refuse = (why: string): never => {
    throw new ProposalError('invalid_params', `field name '${fieldName}' ${why}`, {
      param: 'fieldName',
      fieldName
    });
  };
  if (fieldName.length > MAX_FIELD_NAME) refuse(`is longer than ${MAX_FIELD_NAME} characters`);
  if (HASHED_COLUMN_FORM.test(fieldName)) {
    refuse('ends in an underscore and eight hex characters, a form reserved for storage');
  }
  const folded = fieldName.toLowerCase();
  for (const sibling of siblings) {
    if (sibling !== fieldName && sibling.toLowerCase() === folded) {
      refuse(`differs from the field '${sibling}' only by case`);
    }
    if (looksLike(sibling, fieldName)) {
      refuse(`looks like the field '${sibling}': they differ only in I, l, 1, O or 0`);
    }
  }
}

/**
 * Check that `spec` parses, so a proposal can be refused before any row is
 * written for it.
 *
 * @throws ProposalError `invalid_field_spec` naming `fieldName` and the parse failure
 */
export function assertValidFieldSpec(fieldName: string, spec: FieldSpecJson): void {
  assertProposableName('fieldName', fieldName);
  const reserved = reservedMetadataFieldMessage(fieldName);
  if (reserved !== undefined) {
    throw new ProposalError('invalid_params', reserved, { param: 'fieldName', fieldName });
  }
  if (typeof spec !== 'object' || spec === null) {
    throw new ProposalError(
      'invalid_field_spec',
      `Spec for field '${fieldName}' must be an object`,
      {
        fieldName
      }
    );
  }
  try {
    parseFieldSpec(spec);
  } catch (cause) {
    throw new ProposalError(
      'invalid_field_spec',
      `Invalid spec for field '${fieldName}': ${cause instanceof Error ? cause.message : String(cause)}`,
      { fieldName }
    );
  }
}
