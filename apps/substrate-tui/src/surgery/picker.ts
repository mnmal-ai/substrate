/**
 * The `/reindex` picker: every embedded type under its namespace heading, each with its row
 * count, nothing selected. Space toggles the type under the cursor, or every type of the
 * namespace when the cursor is on its heading; `a` toggles them all. Pure state and view lines;
 * the panel (module.tsx) owns the keys and the requests.
 */

import { sanitise } from '@mnmal-ai/surface-core';
import { truncateCells } from '@mnmal-ai/surface-kit';
import type { Line } from '../lines.js';
import type { TypeRef } from './args.js';

/** A type's row count: a number, `loading` until its count query lands, `null` when it could not be read. */
export type Count = number | 'loading' | null;

export interface PickerState {
  /** Sorted by namespace, then type. */
  readonly types: readonly { readonly ref: TypeRef; readonly count: Count }[];
  /** `ns/Type` keys of the selected types. */
  readonly selected: ReadonlySet<string>;
  /** Index into `pickerItems`. */
  readonly cursor: number;
  /** Shown instead of the list: the embedded types could not be read. */
  readonly note: string | null;
}

export type PickerItem =
  | { readonly kind: 'ns'; readonly namespace: string }
  | { readonly kind: 'type'; readonly ref: TypeRef };

const keyOf = (r: TypeRef) => `${r.namespace}/${r.type}`;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function initialPicker(types: readonly TypeRef[]): PickerState {
  const sorted = [...types].sort(
    (a, b) => byText(a.namespace, b.namespace) || byText(a.type, b.type)
  );
  return {
    types: sorted.map((ref) => ({ ref, count: 'loading' as const })),
    selected: new Set(),
    cursor: 0,
    note: null
  };
}

/** Each namespace heading followed by its types, in display order. */
export function pickerItems(s: PickerState): PickerItem[] {
  const out: PickerItem[] = [];
  let ns: string | undefined;
  for (const { ref } of s.types) {
    if (ref.namespace !== ns) {
      ns = ref.namespace;
      out.push({ kind: 'ns', namespace: ns });
    }
    out.push({ kind: 'type', ref });
  }
  return out;
}

export function move(s: PickerState, d: number): PickerState {
  const n = pickerItems(s).length;
  return n === 0 ? s : { ...s, cursor: Math.max(0, Math.min(n - 1, s.cursor + d)) };
}

/** Toggles the type under the cursor, or every type of the namespace whose heading it is on. */
export function toggleAt(s: PickerState): PickerState {
  const item = pickerItems(s)[s.cursor];
  if (item === undefined) return s;
  const keys =
    item.kind === 'type'
      ? [keyOf(item.ref)]
      : s.types.filter((t) => t.ref.namespace === item.namespace).map((t) => keyOf(t.ref));
  return withToggled(s, keys);
}

export function toggleAll(s: PickerState): PickerState {
  return withToggled(
    s,
    s.types.map((t) => keyOf(t.ref))
  );
}

/** Selects every key, or clears them all when every one is already selected. */
function withToggled(s: PickerState, keys: readonly string[]): PickerState {
  const next = new Set(s.selected);
  const all = keys.every((k) => next.has(k));
  for (const k of keys) {
    if (all) next.delete(k);
    else next.add(k);
  }
  return { ...s, selected: next };
}

export function withCount(s: PickerState, ref: TypeRef, count: number | null): PickerState {
  const k = keyOf(ref);
  return { ...s, types: s.types.map((t) => (keyOf(t.ref) === k ? { ...t, count } : t)) };
}

/** The selected types, in display order. */
export function selection(s: PickerState): TypeRef[] {
  return s.types.filter((t) => s.selected.has(keyOf(t.ref))).map((t) => t.ref);
}

const countText = (c: Count) =>
  c === 'loading' ? '…' : c === null ? '—' : c.toLocaleString('en-US');

/** Head, the list (or the note), and the key hints, each cut to `width`. */
export function pickerLines(s: PickerState, width: number, cursorGlyph = '▸', title = '◈'): Line[] {
  const fit = (text: string, tone?: Line['tone']): Line => ({
    text: truncateCells(sanitise(text), width),
    ...(tone !== undefined ? { tone } : {})
  });
  const chosen = s.types.filter((t) => s.selected.has(keyOf(t.ref)));
  const rows = chosen.reduce((a, t) => a + (typeof t.count === 'number' ? t.count : 0), 0);
  const unknown = chosen.some((t) => typeof t.count !== 'number');
  const head = fit(
    `${title} reindex › ${chosen.length} selected · ${rows.toLocaleString('en-US')}${unknown ? '+' : ''} rows`
  );
  if (s.note !== null) return [head, fit(`  ${s.note}`, 'error'), fit('  esc closes', 'dim')];
  const nameW = Math.max(4, ...s.types.map((t) => t.ref.type.length));
  const countW = Math.max(1, ...s.types.map((t) => countText(t.count).length));
  const body = pickerItems(s).map((item, i) => {
    const mark = i === s.cursor ? cursorGlyph : ' ';
    if (item.kind === 'ns') {
      const n = s.types.filter((t) => t.ref.namespace === item.namespace).length;
      return fit(`${mark} ── ${item.namespace} ── ${n} type${n === 1 ? '' : 's'}`);
    }
    const t = s.types.find((x) => keyOf(x.ref) === keyOf(item.ref));
    const box = s.selected.has(keyOf(item.ref)) ? '[x]' : '[ ]';
    return fit(
      `${mark} ${box} ${item.ref.type.padEnd(nameW)}  ${countText(t?.count ?? null).padStart(countW)}`
    );
  });
  return [
    head,
    ...body,
    fit(
      '  ↑↓/jk move · space toggle (a heading: its namespace) · a all · enter review · esc close',
      'dim'
    )
  ];
}
