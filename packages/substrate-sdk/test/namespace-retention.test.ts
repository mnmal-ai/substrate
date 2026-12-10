/** `retention` on a type, checked when the namespace is defined. */

import { describe, expect, it } from 'vitest';
import { field } from '../src/field.js';
import { defineNamespace, type TypeInput } from '../src/namespace.js';

const define = (read: Partial<TypeInput>, others: Record<string, TypeInput> = {}) =>
  defineNamespace('app', {
    Read: { fields: { readAt: field.date({ indexed: true }), seenAt: field.date() }, ...read },
    ...others
  });

describe('defineNamespace retention', () => {
  it('accepts an indexed date field or createdAt, and keeps the declaration', () => {
    const ns = define({ retention: { field: 'readAt', days: 90 } });
    expect(ns.types?.Read?.retention).toEqual({ field: 'readAt', days: 90 });
    expect(() => define({ retention: { field: 'createdAt', days: 1 } })).not.toThrow();
  });

  it('rejects a field that is unknown, unindexed or not a date', () => {
    expect(() => define({ retention: { field: 'nope', days: 90 } })).toThrow(/unknown field/);
    expect(() => define({ retention: { field: 'seenAt', days: 90 } })).toThrow(/indexed: true/);
  });

  it('rejects days that are not a whole number of at least 1', () => {
    for (const days of [0, -1, 1.5]) {
      expect(() => define({ retention: { field: 'readAt', days } })).toThrow(/days/);
    }
  });

  it('rejects a type that declares a crossRef or is the target of one', () => {
    expect(() =>
      define({
        fields: { readAt: field.date({ indexed: true }), owner: field.crossRef('app', 'Owner') },
        retention: { field: 'readAt', days: 90 }
      })
    ).toThrow(/declares crossRef 'owner'/);
    expect(() =>
      define(
        { retention: { field: 'readAt', days: 90 } },
        { Note: { fields: { read: field.crossRef('app', 'Read') } } }
      )
    ).toThrow(/Note\.read references it/);
  });
});
