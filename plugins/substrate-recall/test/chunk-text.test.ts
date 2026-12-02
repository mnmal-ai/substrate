import { describe, expect, it } from 'vitest';
import { chunkText } from '../src/chunk-text.js';

const words = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `word${from + i}`).join(' ');

describe('chunkText', () => {
  it('returns no chunks for text the row vector already covers', () => {
    expect(chunkText('short synopsis\n\nshort body')).toEqual([]);
    expect(chunkText('x'.repeat(1800))).toEqual([]);
  });

  it('windows long text with overlap, each window prefixed by a short first paragraph', () => {
    const head = 'Release notes for the chunking change';
    const text = `${head}\n\n${words(600)}`;
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.startsWith(`${head}\n\n`)).toBe(true);
      expect(c.length).toBeLessThanOrEqual(head.length + 2 + 1400);
    }
    const tokens = chunks.map((c) => new Set(c.slice(head.length + 2).split(' ')));
    // Every word of the body lands in some chunk.
    for (const w of words(600).split(' ')) expect(tokens.some((t) => t.has(w))).toBe(true);
    // Neighbouring chunks overlap.
    for (let i = 1; i < tokens.length; i++) {
      const prev = tokens[i - 1] as Set<string>;
      expect([...(tokens[i] as Set<string>)].some((w) => prev.has(w))).toBe(true);
    }
  });

  it('never splits a word at a window edge', () => {
    const text = `Head\n\n${words(800)}`;
    const vocab = new Set(words(800).split(' '));
    for (const c of chunkText(text)) {
      const toks = c.slice('Head\n\n'.length).split(' ');
      expect(vocab.has(toks[0] as string)).toBe(true);
      expect(vocab.has(toks[toks.length - 1] as string)).toBe(true);
    }
  });

  it('windows the whole text, unprefixed, when the first paragraph is long', () => {
    const text = words(500);
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect((chunks[0] as string).startsWith('word0 word1')).toBe(true);
    expect(chunks.every((c) => c.length <= 1400)).toBe(true);
  });

  it('takes its sizes from options', () => {
    const text = `H\n\n${words(200)}`;
    expect(chunkText(text, { single: 5000 })).toEqual([]);
    const small = chunkText(text, { single: 100, chars: 300, overlap: 50 });
    expect(small.length).toBeGreaterThan(4);
    expect(small.every((c) => c.length <= 'H\n\n'.length + 300)).toBe(true);
  });

  it('stops at maxChunks windows, and cuts whitespace-free text in linear time', () => {
    const huge = 'x'.repeat(2_000_000);
    const t = performance.now();
    const chunks = chunkText(huge);
    expect(performance.now() - t).toBeLessThan(200);
    expect(chunks).toHaveLength(32);
    expect(chunks.every((c) => c.length === 1400)).toBe(true);
    expect(chunkText(`H\n\n${words(2000)}`, { maxChunks: 3 })).toHaveLength(3);
  });

  it('refuses an overlap that leaves no forward progress', () => {
    expect(() => chunkText('x', { chars: 100, overlap: 100 })).toThrow(/overlap/);
  });
});
