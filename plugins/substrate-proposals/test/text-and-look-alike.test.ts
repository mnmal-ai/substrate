/**
 * What a proposal may say and be called. Free text is capped and holds nothing
 * that hides or reorders what an approver reads, enum values and value-map
 * entries likewise, and a new name may not read as an existing one. Rows
 * stored before these rules still replay at boot.
 */

import type { Engine } from '@mnmal-ai/substrate-core';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext } from '@mnmal-ai/substrate-types';
import { describe, expect, it } from 'vitest';
import { ProposalError } from '../src/errors.js';
import {
  assertEnumValues,
  assertReasonText,
  assertStorableFieldName,
  enumValueProblem,
  looksLike,
  MAX_ENUM_VALUE_LENGTH,
  MAX_REASON_LENGTH,
  nameSkeleton
} from '../src/field-spec-json.js';
import { assertValueMapText } from '../src/value-map-shape.js';
import { APPROVER, bootGated, PROPOSER } from './_gate.js';

const T0 = new Date('2026-05-06T00:00:00Z');
const STRING = { kind: 'scalar', type: 'string', nullable: true };
const ESC = '\u001b';
const BIDI = '‮';
const ZWSP = '​';

type Ctx = Partial<RequestContext>;
interface Refusal {
  code?: string;
  message?: string;
}

/** An applied TypeProposal row, as boot replays it. */
function applied(over: Record<string, unknown>): Record<string, unknown> {
  return {
    proposedBy: 'root',
    proposedAt: T0,
    proposedReason: 'seed',
    applied: true,
    appliedAt: T0,
    resultingSchemaVersion: null,
    supersededByCode: false,
    archived: false,
    status: 'applied',
    ...over
  };
}

/** Boots with `app` holding an applied type Task with the fields `count` and `state`. */
async function boot(config = {}, rows: Record<string, unknown>[] = []) {
  const app = new MemoryDataset({ namespace: 'app' });
  await app.write('TypeProposal', [
    applied({
      id: 'task',
      typeName: 'Task',
      fieldsJson: JSON.stringify({
        count: STRING,
        state: { kind: 'scalar', type: 'string', enum: ['open', 'done'], nullable: true }
      })
    }),
    ...rows
  ]);
  return bootGated(config, [app, new MemoryDataset({ namespace: '_system_proposals' })]);
}

/** The first refusal of `app/<op>` with `params`, or undefined when it ran. */
async function refusal(
  engine: Engine,
  op: string,
  params: Record<string, unknown>,
  who: Ctx = PROPOSER
): Promise<Refusal | undefined> {
  const env = await engine.mutate({
    ctx: who,
    frame: { [`app/${op}`]: { params, fields: { id: true } } }
  });
  return env.errors?.[0];
}

const field = (engine: Engine, params: Record<string, unknown>) =>
  refusal(engine, 'propose_field', {
    targetType: 'Task',
    fieldName: 'note',
    fieldSpec: STRING,
    proposedReason: 'r',
    ...params
  });

const type = (engine: Engine, typeName: string, extra: Record<string, unknown> = {}) =>
  refusal(engine, 'propose_type', { typeName, fields: { t: STRING }, ...extra });

describe('nameSkeleton and looksLike', () => {
  it('folds I, l and 1 together, O and 0 together, and case', () => {
    expect(nameSkeleton('AgentRuIe')).toBe(nameSkeleton('AgentRule'));
    expect(nameSkeleton('tota1')).toBe(nameSkeleton('total'));
    expect(nameSkeleton('c0rtext')).toBe(nameSkeleton('cOrtext'));
    expect(nameSkeleton('fail')).not.toBe(nameSkeleton('fall'));
  });

  it('holds for different names that read as one, never for a name and itself', () => {
    expect(looksLike('cIose', 'close')).toBe(true);
    expect(looksLike('Item', 'item')).toBe(true);
    expect(looksLike('close', 'close')).toBe(false);
    expect(looksLike('mail', 'mall')).toBe(false);
  });
});

describe('assertStorableFieldName', () => {
  it('refuses a name that reads as a sibling, naming the sibling', () => {
    expect(() => assertStorableFieldName('tota1', ['total', 'owner'])).toThrow(/field 'total'/);
    expect(() => assertStorableFieldName('c0unt', ['count'])).toThrow(ProposalError);
  });

  it('accepts the name itself among its siblings, and names that only resemble in i and l', () => {
    expect(() => assertStorableFieldName('total', ['total', 'owner'])).not.toThrow();
    expect(() => assertStorableFieldName('fail', ['fall'])).not.toThrow();
  });
});

describe('free text and enum value checks', () => {
  it('accepts a reason with line breaks and tabs at the cap', () => {
    expect(() => assertReasonText('reason', 'a\n\tb')).not.toThrow();
    expect(() => assertReasonText('reason', 'x'.repeat(MAX_REASON_LENGTH))).not.toThrow();
  });

  it.each([
    ['one character over the cap', 'x'.repeat(MAX_REASON_LENGTH + 1)],
    ['an escape', `ok${ESC}[2K`],
    ['a carriage return', 'ok\rdone'],
    ['a C1 control', 'ok\u009b2K'],
    ['a bidi override', `routine cleanup${BIDI}`],
    ['a zero-width space', `pre${ZWSP}approved`],
    ['a line separator', 'a b']
  ])('refuses a reason with %s', (_what, text) => {
    expect(() => assertReasonText('reason', text)).toThrow(ProposalError);
  });

  it('names what is wrong with an enum value', () => {
    expect(enumValueProblem('in_progress')).toBeUndefined();
    expect(enumValueProblem('x'.repeat(MAX_ENUM_VALUE_LENGTH))).toBeUndefined();
    for (const bad of ['', 7, null, 'x'.repeat(MAX_ENUM_VALUE_LENGTH + 1), 'a\nb', `a${BIDI}`]) {
      expect(enumValueProblem(bad), JSON.stringify(bad)).toBeTypeOf('string');
    }
  });

  it('checks enum values and aliases at any depth', () => {
    const bad = { kind: 'scalar', type: 'string', enum: ['ok', `do${ZWSP}ne`] } as const;
    expect(() => assertEnumValues('f', bad)).toThrow(/invalid|enum value/i);
    expect(() => assertEnumValues('f', { kind: 'list', of: bad })).toThrow(ProposalError);
    expect(() => assertEnumValues('f', { kind: 'struct', fields: { inner: bad } })).toThrow(
      ProposalError
    );
    expect(() =>
      assertEnumValues('f', {
        kind: 'scalar',
        type: 'string',
        enum: ['ok'],
        aliases: { [`o${ESC}k`]: 'ok' }
      })
    ).toThrow(ProposalError);
    expect(() =>
      assertEnumValues('f', { kind: 'scalar', type: 'string', enum: ['ok', 'done'] })
    ).not.toThrow();
  });

  it('checks value-map keys and targets, and leaves null targets and other shapes alone', () => {
    expect(() => assertValueMapText({ doing: 'open', gone: null })).not.toThrow();
    expect(() => assertValueMapText(undefined)).not.toThrow();
    expect(() => assertValueMapText({ [`do${ZWSP}ing`]: 'open' })).toThrow(ProposalError);
    expect(() => assertValueMapText({ doing: `op${BIDI}en` })).toThrow(ProposalError);
    expect(() => assertValueMapText({ '': 'open' })).toThrow(ProposalError);
  });
});

describe('propose_field', () => {
  it('refuses a field name that reads as a sibling, naming it, and takes a distinct one', async () => {
    const { engine } = await boot();
    const like = await field(engine, { fieldName: 'c0unt' });
    expect(like?.code).toBe('invalid_params');
    expect(like?.message).toContain("'count'");
    expect(await field(engine, { fieldName: 'counts' })).toBeUndefined();
  });

  it('answers an exact re-proposal of an existing field as before', async () => {
    const { engine } = await boot();
    expect(await field(engine, { fieldName: 'count' })).toBeUndefined();
  });

  it('refuses a reason that is too long or holds an escape, with invalid_params', async () => {
    const { engine } = await boot();
    for (const proposedReason of ['x'.repeat(2001), `tidy${ESC}]0;approved\u0007`]) {
      expect((await field(engine, { proposedReason }))?.code).toBe('invalid_params');
    }
    expect(await field(engine, { proposedReason: 'two\nlines\tand a tab' })).toBeUndefined();
  });

  it('refuses an enum value that is empty, not a string, too long or holds a bidi control', async () => {
    const { engine } = await boot();
    for (const value of ['', 7, 'x'.repeat(201), `do${BIDI}ne`]) {
      const fieldSpec = { kind: 'scalar', type: 'string', enum: ['ok', value] };
      expect((await field(engine, { fieldSpec }))?.code, JSON.stringify(value)).toBe(
        'invalid_field_spec'
      );
    }
    const fieldSpec = { kind: 'scalar', type: 'string', enum: ['ok', 'in progress'] };
    expect(await field(engine, { fieldSpec })).toBeUndefined();
  });

  it('refuses a value map whose key holds a zero-width character', async () => {
    const { engine } = await boot();
    const narrowed = await field(engine, {
      fieldName: 'state',
      fieldSpec: { kind: 'scalar', type: 'string', enum: ['open'], nullable: true },
      valueMap: { [`do${ZWSP}ne`]: 'open' }
    });
    expect(narrowed?.code).toBe('invalid_params');
  });
});

describe('propose_type', () => {
  it('refuses a type name that reads as an existing type, naming it', async () => {
    const { engine } = await boot();
    expect(await type(engine, 'Note1')).toBeUndefined();
    for (const typeName of ['Notel', 'NoteI', 'N0te1', 'TASK']) {
      const like = await type(engine, typeName);
      expect(like?.code, typeName).toBe('invalid_params');
      expect(like?.message, typeName).toMatch(/'Note1'|'Task'/);
    }
    expect(await type(engine, 'Notes')).toBeUndefined();
  });

  it('answers an exact re-proposal of the same name as before', async () => {
    const { engine } = await boot();
    expect(await type(engine, 'Note1')).toBeUndefined();
    expect((await type(engine, 'Note1'))?.code).toBe('type_already_proposed');
    expect((await type(engine, 'Task'))?.code).toBe('type_already_proposed');
  });

  it('refuses sibling fields that read alike, a hidden character in a reason, and in an enum', async () => {
    const { engine } = await boot();
    const alike = await type(engine, 'Order', { fields: { total: STRING, tota1: STRING } });
    expect(alike?.code).toBe('invalid_params');
    expect((await type(engine, 'Order', { proposedReason: `ok${ZWSP}` }))?.code).toBe(
      'invalid_params'
    );
    const fields = { kind: { kind: 'scalar', type: 'string', enum: [`a${ESC}[1A`] } };
    expect((await type(engine, 'Order', { fields }))?.code).toBe('invalid_field_spec');
  });
});

describe('a decision', () => {
  it('refuses a reason that is too long or holds a bidi control, and leaves the proposal waiting', async () => {
    const { engine, app } = await boot({ gatedNamespaces: ['app'] });
    expect(await type(engine, 'Order')).toBeUndefined();
    const id = (await app.read('TypeProposal', { where: { typeName: { eq: 'Order' } } })).rows[0]
      ?.id;
    for (const reason of ['x'.repeat(2001), `looks fine${BIDI}`]) {
      for (const op of ['approve_proposal', 'reject_proposal']) {
        expect((await refusal(engine, op, { id, reason }, APPROVER))?.code, op).toBe(
          'invalid_params'
        );
      }
    }
    expect(await refusal(engine, 'reject_proposal', { id, reason: 'not\nyet' }, APPROVER)).toBe(
      undefined
    );
  });
});

describe('rows stored before these rules', () => {
  it('replay at boot: look-alike names, a hidden character in an enum value and in a reason', async () => {
    const { engine } = await boot({}, [
      applied({
        id: 'old',
        typeName: 'TASK',
        proposedReason: `seed${ESC}[2K${BIDI}`,
        fieldsJson: JSON.stringify({
          total: STRING,
          tota1: STRING,
          kind: { kind: 'scalar', type: 'string', enum: [`a${ZWSP}b`], nullable: true }
        })
      })
    ]);
    const fields = engine.registryFor('app')?.get('TASK')?.fields;
    expect(Object.keys(fields ?? {})).toEqual(expect.arrayContaining(['total', 'tota1', 'kind']));
    expect(engine.registryFor('app')?.get('Task')).toBeDefined();
  });
});
