/** `/approvals` layout: proposal rows to table lines and detail lines. Pure, and every server string is cleaned here. */

import { cellWidth, padCells, wrapCells } from '@mnmal-ai/surface-kit';
import { type Line, type Part, truncateParts } from '../lines.js';
import { clean } from '../text.js';
import type { Kind, ProposalRow, ReadResult } from './read.js';

export interface TableLine {
  readonly parts: readonly Part[];
  /** Index into `order` when this line is a proposal. */
  readonly row?: number;
}
export interface TableModel {
  readonly lines: TableLine[];
  /** Proposals in display order: waiting, then decided. The cursor indexes this. */
  readonly order: ProposalRow[];
}

/** The short label each kind is listed under. */
export const LABEL: Record<Kind, string> = {
  type: 'type',
  field: 'field',
  namespace: 'ns',
  word: 'word'
};
/** The gutter a proposal line starts with; the cursor row swaps it for the glyph. */
export const GUTTER = '   ';
const NAME_CAP = 28;
const KID_CAP = 22;

/** Server text on one line, with bidi controls and zero-width characters removed as well. */
const safe = (s: string): string => clean(s).replace(/[​-‏‪-‮⁠-⁩﻿]/g, '');

export function ago(fromMs: number | null, nowMs: number): string {
  if (fromMs === null) return '';
  const min = Math.floor((nowMs - fromMs) / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}h ago`;
  return `${Math.floor(min / (24 * 60))}d ago`;
}

/** `app/Shipment`; a new namespace is its bare name. */
export const qualified = (r: ProposalRow): string =>
  safe(r.kind === 'namespace' ? r.name : `${r.group}/${r.name}`);

const cap = (s: string, n: number) => (cellWidth(s) > n ? `${s.slice(0, n - 1)}…` : s);
const col = (values: readonly string[], max: number) =>
  Math.min(max, Math.max(0, ...values.map((v) => cellWidth(v))));

export function tableModel(i: {
  waiting: ReadResult;
  decided: ReadResult | null;
  width: number;
  now: number;
}): TableModel {
  const order: ProposalRow[] = [];
  const lines: TableLine[] = [];
  const cut = (parts: Part[], row?: number): TableLine => ({
    parts: truncateParts(parts, i.width),
    ...(row !== undefined ? { row } : {})
  });
  const all = [...i.waiting.rows, ...(i.decided?.rows ?? [])];
  const nameW = col(
    all.map((r) => safe(r.name)),
    NAME_CAP
  );
  const decidedNameW = col((i.decided?.rows ?? []).map(qualified), NAME_CAP + 12);
  const kidW = col(
    all.map((r) => safe(r.decidedBy ?? r.proposedBy)),
    KID_CAP
  );

  const groups = [
    ...new Set([
      ...i.waiting.rows.map((r) => r.group),
      ...Object.keys(i.waiting.notes),
      ...i.waiting.truncated
    ])
  ].sort();
  for (const g of groups) {
    lines.push(cut([{ text: '  ' }, { text: safe(g), tone: 'accent' }]));
    const note = i.waiting.notes[g];
    if (note !== undefined)
      lines.push(cut([{ text: `${GUTTER} could not read: ${safe(note)}`, tone: 'dim' }]));
    const rows = i.waiting.rows
      .filter((r) => r.group === g)
      .sort((a, b) => (a.proposedAt ?? 0) - (b.proposedAt ?? 0));
    for (const r of rows) {
      const when = r.kind === 'word' ? `${r.uses ?? 0} uses` : ago(r.proposedAt, i.now);
      lines.push(
        cut(
          [
            { text: GUTTER },
            { text: padCells(LABEL[r.kind], 7), tone: 'dimMid' },
            { text: padCells(cap(safe(r.name), NAME_CAP), nameW + 2), tone: 'text' },
            { text: padCells(cap(safe(r.proposedBy), KID_CAP), kidW + 2), tone: 'dimMid' },
            { text: padCells(when, 9), tone: 'dim' },
            { text: safe(r.reason ?? ''), tone: 'dim' }
          ],
          order.length
        )
      );
      order.push(r);
    }
    if (i.waiting.truncated.includes(g))
      lines.push(cut([{ text: `${GUTTER} more not shown`, tone: 'warn' }]));
  }

  if (i.decided !== null) {
    lines.push(cut([{ text: '  ' }, { text: 'decided', tone: 'dim' }]));
    for (const [g, note] of Object.entries(i.decided.notes))
      lines.push(
        cut([{ text: `${GUTTER} ${safe(g)}: could not read: ${safe(note)}`, tone: 'dim' }])
      );
    const rows = [...i.decided.rows].sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0));
    for (const r of rows) {
      lines.push(
        cut(
          [
            { text: GUTTER },
            { text: padCells(LABEL[r.kind], 7), tone: 'dim' },
            { text: padCells(cap(qualified(r), NAME_CAP + 12), decidedNameW + 2), tone: 'dim' },
            { text: padCells(safe(r.status), 11), tone: 'dim' },
            { text: padCells(cap(safe(r.decidedBy ?? ''), KID_CAP), kidW + 2), tone: 'dim' },
            { text: ago(r.decidedAt, i.now), tone: 'dim' }
          ],
          order.length
        )
      );
      order.push(r);
    }
  }
  return { lines, order };
}

const stamp = (t: number | null): string =>
  t === null ? 'unknown time' : `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

const parsed = (v: unknown): unknown => {
  if (typeof v !== 'string') return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const compact = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** At most `n` lines of `lines`, the last ending `…` when some were dropped. */
export function capLines(lines: readonly string[], n: number): string[] {
  if (lines.length <= n) return [...lines];
  const kept = lines.slice(0, n);
  kept[n - 1] = `${kept[n - 1]} …`;
  return kept;
}

/**
 * `opts.reasonLines` is for a view that must keep the definition on screen under its own head line:
 * the proposer's reason is capped to that many lines, and the title line and the blank are left out.
 */
export function detailLines(
  row: ProposalRow,
  width: number,
  opts: { readonly reasonLines?: number } = {}
): Line[] {
  const out: Line[] = [];
  /** `text` cleaned and wrapped under `indent` spaces. */
  const put = (text: string, tone?: Line['tone'], indent = 2) => {
    const pad = ' '.repeat(indent);
    for (const l of wrapCells(safe(text), Math.max(8, width - indent)))
      out.push({ text: pad + l, ...(tone !== undefined ? { tone } : {}) });
  };
  /** A JSON object one entry per line, any other JSON on one line, unparseable text raw. */
  const json = (label: string, v: unknown) => {
    if (v === null || v === undefined || v === '') return;
    const p = parsed(v);
    put(`${label}:`, 'dim');
    if (isObject(p))
      for (const [k, x] of Object.entries(p)) put(`${k}: ${compact(x)}`, undefined, 4);
    else put(p === undefined ? String(v) : compact(p), undefined, 4);
  };

  if (opts.reasonLines === undefined) put(`${LABEL[row.kind]} ${qualified(row)}`);
  put(`proposed by ${row.proposedBy} · ${stamp(row.proposedAt)}`, 'dim');
  if (row.reason !== null) {
    if (opts.reasonLines === undefined) put(`reason: ${row.reason}`);
    else
      for (const l of capLines(
        wrapCells(safe(`reason: ${row.reason}`), Math.max(8, width - 4)),
        opts.reasonLines
      ))
        out.push({ text: `  ${l}` });
  }
  if (row.decidedAt !== null || row.decidedBy !== null) {
    put(`${row.status} by ${row.decidedBy ?? 'unknown'} · ${stamp(row.decidedAt)}`);
    if (row.decisionReason !== null) put(`decision reason: ${row.decisionReason}`);
  }
  if (opts.reasonLines === undefined) out.push({ text: '' });

  const d = row.def;
  switch (row.kind) {
    case 'type':
      json('fields', d.fieldsJson);
      json('actions', d.actionsJson);
      json('indexes', d.indexesJson);
      json('natural order', d.orderedByJson);
      if (typeof d.expectedSize === 'string') put(`expected size: ${d.expectedSize}`, 'dim');
      break;
    case 'field':
      json('field spec', d.fieldSpecJson);
      if (typeof d.valueMapJson === 'string' && d.valueMapJson !== '') {
        json('value map', d.valueMapJson);
        put('approving rewrites the stored values through this map', 'warn');
      }
      break;
    case 'namespace':
      put(`adds the namespace ${row.name}`);
      put('it will be gated from birth: its own proposals wait for approval', 'dim');
      break;
    case 'word':
      put(`used ${row.uses ?? 0} times by its coiner`, 'dim');
      json('definition that will be published', d.declJson);
      if (typeof d.sketch === 'string' && d.sketch !== '') {
        put("coiner's own note, not checked against the definition:", 'dim');
        put(d.sketch, undefined, 4);
      }
      break;
  }
  return out;
}

export function headParts(i: {
  count: number;
  source: 'agent' | 'admin';
  gate: { on: boolean } | null;
  glyph: string;
}): Part[] {
  const gate = i.gate === null ? '' : ` · gate ${i.gate.on ? 'on' : 'off'}`;
  return [
    { text: i.glyph, tone: 'accent' },
    { text: ' ' },
    { text: 'approvals', tone: 'text', bold: true },
    { text: ` · ${i.count} waiting · ${i.source}${gate}`, tone: 'dimMid' }
  ];
}

/** Whether the row is one a decision can be sent for. */
export const isWaiting = (r: ProposalRow): boolean =>
  r.status === 'awaiting' || (r.kind === 'word' && r.status === 'earned');
