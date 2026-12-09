import { cellWidth } from '@mnmal-ai/surface-kit';
import { describe, expect, it } from 'vitest';
import { ago, detailLines, headParts, tableModel } from '../src/approvals/layout.js';
import type { ProposalRow, ReadResult } from '../src/approvals/read.js';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const MIN = 60_000;
const row = (over: Partial<ProposalRow>): ProposalRow => ({
  kind: 'type',
  id: over.name ?? 'id',
  group: 'app',
  decideIn: 'app',
  name: 'Shipment',
  proposedBy: 'agent-a@box',
  proposedAt: NOW - 2 * MIN,
  reason: 'Track outgoing shipments.',
  status: 'awaiting',
  uses: null,
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
  def: {},
  ...over
});
const result = (rows: ProposalRow[], over: Partial<ReadResult> = {}): ReadResult => ({
  rows,
  notes: {},
  truncated: [],
  ...over
});
const text = (l: { parts: readonly { text: string }[] }) => l.parts.map((p) => p.text).join('');
const model = (waiting: ReadResult, decided: ReadResult | null = null, width = 120) =>
  tableModel({ waiting, decided, width, now: NOW });

describe('ago', () => {
  it('reads as now, minutes, hours and days', () => {
    expect(ago(NOW - 30_000, NOW)).toBe('now');
    expect(ago(NOW - 2 * MIN, NOW)).toBe('2m ago');
    expect(ago(NOW - 3 * 60 * MIN, NOW)).toBe('3h ago');
    expect(ago(NOW - 4 * 24 * 60 * MIN, NOW)).toBe('4d ago');
    expect(ago(null, NOW)).toBe('');
  });
});

describe('tableModel', () => {
  it('groups by namespace in name order, oldest first within a group', () => {
    const m = model(
      result([
        row({ group: 'shop', name: 'Cart' }),
        row({ name: 'Newer', proposedAt: NOW - MIN }),
        row({ name: 'Older', proposedAt: NOW - 60 * MIN })
      ])
    );
    expect(m.order.map((r) => r.name)).toEqual(['Older', 'Newer', 'Cart']);
    const lines = m.lines.map(text);
    const at = (s: string) => lines.findIndex((l) => l.includes(s));
    expect(at('app')).toBeLessThan(at('Older'));
    expect(at('Older')).toBeLessThan(at('Newer'));
    expect(at('Newer')).toBeLessThan(at('shop'));
    expect(at('shop')).toBeLessThan(at('Cart'));
    // Each proposal line points at its place in `order`.
    expect(m.lines.filter((l) => l.row !== undefined).map((l) => l.row)).toEqual([0, 1, 2]);
  });

  it('shows kind, name, proposer, age and reason, in that order', () => {
    const line = text(model(result([row({})])).lines.find((l) => l.row === 0) ?? { parts: [] });
    const order = ['type', 'Shipment', 'agent-a@box', '2m ago', 'Track outgoing shipments.'];
    const idx = order.map((s) => line.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it('labels each kind, and gives a word its use count and no reason', () => {
    const m = model(
      result([
        row({ kind: 'field', name: 'Order.carrier' }),
        row({ kind: 'namespace', group: '_system_proposals', name: 'billing' }),
        row({ kind: 'word', name: 'Todo.start', uses: 5, reason: null })
      ])
    );
    const lines = m.lines.map(text);
    expect(lines.some((l) => /\bfield\b.*Order\.carrier/.test(l))).toBe(true);
    expect(lines.some((l) => /\bns\b.*billing/.test(l))).toBe(true);
    const word = lines.find((l) => l.includes('Todo.start')) ?? '';
    expect(word).toMatch(/\bword\b/);
    expect(word).toContain('5 uses');
    expect(word).not.toContain('ago');
  });

  it('keeps every line inside a narrow width', () => {
    const m = model(result([row({ reason: 'x'.repeat(200) })]), null, 40);
    for (const l of m.lines) expect(cellWidth(text(l))).toBeLessThanOrEqual(40);
    expect(text(m.lines.find((l) => l.row === 0) ?? { parts: [] }).endsWith('…')).toBe(true);
  });

  it('renders hostile text inert', () => {
    const bad = 'A\u001b[31mB\nC‮D';
    const m = model(result([row({ name: bad, reason: bad, proposedBy: bad })]));
    for (const l of [
      ...m.lines.map(text),
      ...detailLines(row({ name: bad, reason: bad }), 80).map((x) => x.text)
    ]) {
      expect(l).not.toContain('\u001b');
      expect(l).not.toContain('\n');
      expect(l).not.toContain('‮');
    }
  });

  it('notes a refused namespace and a cut group', () => {
    const m = model(
      result([row({})], { notes: { shop: 'policy_denied: no' }, truncated: ['app'] })
    );
    const lines = m.lines.map(text);
    const shop = lines.findIndex((l) => l.trim() === 'shop');
    expect(shop).toBeGreaterThanOrEqual(0);
    expect(lines[shop + 1]).toContain('policy_denied: no');
    expect(lines.some((l) => l.includes('more not shown'))).toBe(true);
  });

  it('lists decided rows after the waiting ones, dimmed, with outcome and decider', () => {
    const m = model(
      result([row({})]),
      result([
        row({
          name: 'Old',
          status: 'rejected',
          decidedBy: 'owner-b@box',
          decidedAt: NOW - MIN,
          decisionReason: 'no'
        })
      ])
    );
    expect(m.order.map((r) => r.name)).toEqual(['Shipment', 'Old']);
    const decided = m.lines.find((l) => l.row === 1);
    expect(text(decided ?? { parts: [] })).toContain('rejected');
    expect(text(decided ?? { parts: [] })).toContain('owner-b@box');
    expect(decided?.parts.every((p) => p.text.trim() === '' || p.tone === 'dim')).toBe(true);
  });

  it('is empty when nothing waits', () => {
    expect(model(result([])).order).toEqual([]);
  });
});

describe('detailLines', () => {
  const texts = (r: ProposalRow, w = 80) => detailLines(r, w).map((l) => l.text);

  it('lists a type field by field', () => {
    const t = texts(
      row({
        def: {
          fieldsJson: JSON.stringify({
            carrier: { kind: 'scalar', type: 'string' },
            weight: { kind: 'scalar', type: 'number' }
          })
        }
      })
    );
    expect(t.some((l) => l.includes('carrier') && l.includes('string'))).toBe(true);
    expect(t.some((l) => l.includes('weight') && l.includes('number'))).toBe(true);
    expect(t.some((l) => l.includes('agent-a@box'))).toBe(true);
    expect(t.some((l) => l.includes('Track outgoing shipments.'))).toBe(true);
  });

  it('shows a value map pair by pair and warns that approving rewrites values', () => {
    const lines = detailLines(
      row({
        kind: 'field',
        name: 'Order.state',
        def: {
          fieldSpecJson: JSON.stringify({ kind: 'enum', values: ['open', 'done'] }),
          valueMapJson: JSON.stringify({ closed: 'done', shut: 'done' })
        }
      }),
      80
    );
    const t = lines.map((l) => l.text);
    expect(t.some((l) => l.includes('closed') && l.includes('done'))).toBe(true);
    expect(t.some((l) => l.includes('shut'))).toBe(true);
    expect(lines.some((l) => l.tone === 'warn' && l.text.includes('rewrites'))).toBe(true);
  });

  it('says a namespace is gated from birth', () => {
    const t = texts(row({ kind: 'namespace', group: '_system_proposals', name: 'billing' }));
    expect(t.some((l) => l.includes('gated from birth'))).toBe(true);
  });

  it('labels a word definition as published and its sketch as unchecked', () => {
    const t = texts(
      row({
        kind: 'word',
        name: 'Todo.start',
        reason: null,
        uses: 5,
        def: { declJson: '{"set":{"status":"in_progress"}}', sketch: 'start a todo' }
      })
    );
    const pub = t.findIndex((l) => l.includes('will be published'));
    expect(pub).toBeGreaterThanOrEqual(0);
    expect(t.some((l) => l.includes('in_progress'))).toBe(true);
    expect(t.some((l) => l.includes('not checked'))).toBe(true);
    expect(t.some((l) => l.includes('start a todo'))).toBe(true);
  });

  it('shows JSON that does not parse as its raw text', () => {
    const t = texts(row({ def: { fieldsJson: '{not json' } }));
    expect(t.some((l) => l.includes('{not json'))).toBe(true);
  });

  it('wraps a long reason inside the width', () => {
    const lines = detailLines(row({ reason: 'word '.repeat(60) }), 40);
    for (const l of lines) expect(cellWidth(l.text)).toBeLessThanOrEqual(40);
    expect(lines.filter((l) => l.text.includes('word')).length).toBeGreaterThan(1);
  });

  it('adds the decision to a decided row, without a reason for a word', () => {
    const decided = {
      status: 'rejected',
      decidedBy: 'owner-b@box',
      decidedAt: NOW - MIN,
      decisionReason: 'not needed'
    };
    const t = texts(row(decided));
    expect(t.some((l) => l.includes('rejected') && l.includes('owner-b@box'))).toBe(true);
    expect(t.some((l) => l.includes('not needed'))).toBe(true);
    const w = texts(row({ ...decided, kind: 'word', status: 'promoted', decisionReason: null }));
    expect(w.some((l) => l.includes('promoted') && l.includes('owner-b@box'))).toBe(true);
  });
});

describe('headParts', () => {
  const head = (gate: { on: boolean } | null) =>
    headParts({ count: 4, source: 'admin', gate, glyph: '◆' })
      .map((p) => p.text)
      .join('');
  it('names the count, the reader and the gate', () => {
    expect(head({ on: true })).toBe('◆ approvals · 4 waiting · admin · gate on');
    expect(head({ on: false })).toBe('◆ approvals · 4 waiting · admin · gate off');
    expect(head(null)).toBe('◆ approvals · 4 waiting · admin');
  });
});
