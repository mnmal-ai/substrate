import { describe, expect, it } from 'vitest';
import { skippedFileKeysBanner } from '../src/serve/banners.js';

describe('skippedFileKeysBanner', () => {
  it('is empty when nothing was skipped', () => {
    expect(skippedFileKeysBanner(undefined)).toBe('');
    expect(skippedFileKeysBanner([])).toBe('');
  });

  it('names each skipped key by kid or index, with its algorithm', () => {
    const line = skippedFileKeysBanner([
      { index: 0, kid: 'a@Box', alg: 'EdDSA' },
      { index: 3, alg: 'RS256' }
    ]);
    expect(line).toBe(
      'auth: skipped 2 file key(s) outside SUBSTRATE_AUTH_ALGORITHMS: a@Box (EdDSA), #3 (RS256)\n'
    );
  });
});
