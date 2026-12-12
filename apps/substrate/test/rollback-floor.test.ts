/** `rollbackFloor` is read by upgrade tooling from the published package.json, so it must be an exact version no newer than the release. */
import { readFileSync } from 'node:fs';
import { lte, valid } from 'semver';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  rollbackFloor?: unknown;
  exports: Record<string, unknown>;
};

describe('rollbackFloor', () => {
  it('is an exact version at or below this release', () => {
    expect(valid(pkg.rollbackFloor as string)).toBe(pkg.rollbackFloor);
    expect(lte(pkg.rollbackFloor as string, pkg.version)).toBe(true);
  });

  it('is reachable through the package.json export', () => {
    expect(pkg.exports['./package.json']).toBe('./package.json');
  });
});
