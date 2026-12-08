/** The source body expression inlines column names as literals that hold under either quoting setting. */

import { describe, expect, it } from 'vitest';
import { sourceBodySql } from '../src/admin/migrate-store/source.js';

describe('sourceBodySql', () => {
  it('is the bare body when no declared field has a mirror column', () => {
    expect(sourceBodySql(['id', 'body', 'title'], [])).toBe('body');
  });

  it('keeps the plain literal for an ordinary name', () => {
    expect(sourceBodySql(['title'], ['title'])).toBe(
      `(jsonb_strip_nulls(jsonb_build_object('title', "title")) || body)`
    );
  });

  it("doubles a quote, and writes a name with a backslash as an E'' literal", () => {
    const sql = sourceBodySql(["o'neil", 'a\\b'], ["o'neil", 'a\\b']);
    expect(sql).toContain(`'o''neil', "o'neil"`);
    expect(sql).toContain(`E'a\\\\b', "a\\b"`);
  });
});
