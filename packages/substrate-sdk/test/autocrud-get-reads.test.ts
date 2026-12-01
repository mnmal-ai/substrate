import type { Dataset, Id } from '@mnmal-ai/substrate-types';
import { describe, expect, it, vi } from 'vitest';
import { getResolver } from '../src/autocrud/autocrud-get.js';

function fakeDataset(
  rows: Record<string, { title: string }>,
  shortMap: Record<number, string> = {}
) {
  const read = vi.fn(async (_type: string, { id }: { id?: Id }) => {
    const hit = id === undefined ? undefined : rows[String(id)];
    return { rows: hit === undefined ? [] : [{ id, ...hit }], hasMore: false };
  });
  const resolveShortId = vi.fn(async (_type: string, short: number) => shortMap[short] ?? null);
  return { ds: { read, resolveShortId } as unknown as Dataset, read, resolveShortId };
}

const get = (ds: Dataset, id: Id) =>
  getResolver('Note', ds)(
    {} as never,
    { params: { id }, fields: { id: true, title: true } } as never
  );

describe('get<Type> reads', () => {
  it('reads a row named by its id once, with the frame fields', async () => {
    const { ds, read, resolveShortId } = fakeDataset({ 'uuid-1': { title: 'a' } });
    expect(await get(ds, 'uuid-1')).toEqual({ id: 'uuid-1', title: 'a' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[1]).toMatchObject({
      id: 'uuid-1',
      fields: { id: true, title: true }
    });
    expect(resolveShortId).not.toHaveBeenCalled();
  });

  it('reads a row named by its short id after one miss and one lookup', async () => {
    const { ds, read, resolveShortId } = fakeDataset({ 'uuid-1': { title: 'a' } }, { 7: 'uuid-1' });
    expect(await get(ds, '7')).toEqual({ id: 'uuid-1', title: 'a' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(resolveShortId).toHaveBeenCalledTimes(1);
  });

  it('answers null for an id that is neither a row nor a bound short id', async () => {
    const { ds, read } = fakeDataset({}, {});
    expect(await get(ds, 'nope')).toBeNull();
    expect(await get(ds, '9')).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
