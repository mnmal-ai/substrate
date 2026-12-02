import { describe, expect, it } from 'vitest';
import {
  initialPicker,
  type PickerState,
  pickerItems,
  pickerLines,
  selection,
  toggleAll,
  toggleAt,
  withCount
} from '../src/surgery/picker.js';

const TYPES = [
  { namespace: 'notes', type: 'Todo' },
  { namespace: 'cortext', type: 'Todo' },
  { namespace: 'cortext', type: 'AgentRule' }
];

const at = (s: PickerState, cursor: number): PickerState => ({ ...s, cursor });
const texts = (s: PickerState) => pickerLines(s, 80).map((l) => l.text);

describe('reindex picker', () => {
  it('groups types under sorted namespace headings, types sorted, nothing selected', () => {
    const s = initialPicker(TYPES);
    expect(
      pickerItems(s).map((i) =>
        i.kind === 'ns' ? `# ${i.namespace}` : `${i.ref.namespace}/${i.ref.type}`
      )
    ).toEqual(['# cortext', 'cortext/AgentRule', 'cortext/Todo', '# notes', 'notes/Todo']);
    expect(selection(s)).toEqual([]);
  });

  it('space toggles a type, and on a heading toggles every type of that namespace', () => {
    let s = initialPicker(TYPES);
    s = toggleAt(at(s, 2));
    expect(selection(s).map((r) => r.type)).toEqual(['Todo']);
    s = toggleAt(at(s, 0));
    expect(selection(s).map((r) => `${r.namespace}/${r.type}`)).toEqual([
      'cortext/AgentRule',
      'cortext/Todo'
    ]);
    s = toggleAt(at(s, 0));
    expect(selection(s)).toEqual([]);
  });

  it('a toggles everything, and again clears it', () => {
    let s = toggleAll(initialPicker(TYPES));
    expect(selection(s)).toHaveLength(3);
    s = toggleAll(s);
    expect(selection(s)).toEqual([]);
  });

  it('shows each count as it lands, … before and — when it cannot be read', () => {
    let s = initialPicker(TYPES);
    expect(texts(s).some((t) => /AgentRule\s+…/.test(t))).toBe(true);
    s = withCount(s, { namespace: 'cortext', type: 'AgentRule' }, 75);
    s = withCount(s, { namespace: 'cortext', type: 'Todo' }, 2129);
    s = withCount(s, { namespace: 'notes', type: 'Todo' }, null);
    const lines = texts(s);
    expect(lines.some((t) => /AgentRule\s+75$/.test(t))).toBe(true);
    expect(lines.some((t) => /Todo\s+2,129$/.test(t))).toBe(true);
    expect(lines.filter((t) => /Todo\s+—$/.test(t))).toHaveLength(1);
  });

  it('heads with how many types and rows are selected, marking unknown counts with +', () => {
    let s = initialPicker(TYPES);
    s = withCount(s, { namespace: 'cortext', type: 'AgentRule' }, 75);
    s = withCount(s, { namespace: 'cortext', type: 'Todo' }, 2129);
    s = toggleAt(at(s, 0));
    expect(texts(s)[0]).toContain('2 selected · 2,204 rows');
    s = toggleAt(at(s, 4));
    expect(texts(s)[0]).toContain('3 selected · 2,204+ rows');
  });

  it('marks the cursor row and the selected types', () => {
    let s = initialPicker(TYPES);
    s = toggleAt(at(s, 1));
    const lines = texts(at(s, 1));
    expect(lines.find((t) => t.includes('AgentRule'))).toMatch(/^▸ \[x\] AgentRule/);
    expect(lines.filter((t) => /^ {2}\[ \] Todo/.test(t))).toHaveLength(2);
    expect(lines.find((t) => t.includes('── cortext'))).toMatch(/^ {2}── cortext ── 2 types$/);
  });
});
