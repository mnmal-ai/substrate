/**
 * A list read through a bridge pages like a direct read: two Fastify servers
 * on ephemeral ports in one process, the near one bridged to the far one.
 */

import { createH2Fetch, substrateFetch } from '@mnmal-ai/substrate-client';
import { type ComposeResult, compose } from '@mnmal-ai/substrate-compose';
import { HttpBridgeClient, MemoryBridgeRegistry } from '@mnmal-ai/substrate-core';
import { MemoryDataset } from '@mnmal-ai/substrate-dataset-memory';
import { defineNamespace, field } from '@mnmal-ai/substrate-sdk';
import { FastifySubstrateServer } from '@mnmal-ai/substrate-server-fastify';
import type { BridgeRegistry, CoordinatorPlugin, Dataset } from '@mnmal-ai/substrate-types';
import { afterEach, describe, expect, it } from 'vitest';

// The server speaks HTTP/2 only; the platform fetch speaks HTTP/1.1.
const h2fetch = createH2Fetch();

/** More rows than the default page of 100, so the first page is cut off. */
const ROWS = 132;

interface Page {
  data: Record<string, Array<{ id: string }> | undefined>;
  errors?: unknown;
  _pagination?: Record<string, { hasMore: boolean; nextCursor?: string }>;
}

async function start(opts: {
  coordinators?: Array<CoordinatorPlugin>;
  datasets?: Record<string, Dataset>;
  bridges?: BridgeRegistry;
}): Promise<{ port: number; composed: ComposeResult }> {
  const server = new FastifySubstrateServer({ logger: false });
  const composed = await compose({
    server,
    dataset: new MemoryDataset({ namespace: 'default' }),
    systemActor: 'test',
    ...opts
  });
  const { port } = await server.start({ host: '127.0.0.1', port: 0 });
  return { port, composed };
}

async function post(port: number, route: 'query' | 'mutate', body: unknown): Promise<Page> {
  const res = await h2fetch(`http://127.0.0.1:${port}/substrate/v1/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}

function readWidgets(port: number, cursor?: string): Promise<Page> {
  return post(port, 'query', {
    'demo/Widget': { params: cursor === undefined ? {} : { cursor }, fields: { id: true } }
  });
}

describe('a list read through a bridge', () => {
  const stops: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
  });

  it('reports the cut-off and pages to the end with the far cursor', async () => {
    const far = await start({
      coordinators: [
        {
          name: 'bridge-pagination-fixture',
          contractVersion: '*',
          namespaces: [defineNamespace('demo', { Widget: { fields: { label: field.string() } } })]
        }
      ],
      datasets: { demo: new MemoryDataset({ namespace: 'demo' }) }
    });
    stops.push(() => far.composed.stop());
    const seeded = await post(far.port, 'mutate', {
      'demo/createWidget': Array.from({ length: ROWS }, (_, i) => ({
        params: { label: `w${i}` },
        fields: { id: true }
      }))
    });
    expect(seeded.errors).toBeUndefined();

    const bridge = new HttpBridgeClient({
      name: 'demo',
      baseUrl: `http://127.0.0.1:${far.port}`,
      // No health probe inside the test window.
      healthCheckIntervalMs: 1_000_000,
      fetch: substrateFetch
    });
    stops.push(() => bridge.dispose());
    const bridges = new MemoryBridgeRegistry();
    bridges.register('demo', bridge);
    const near = await start({ bridges });
    stops.push(() => near.composed.stop());

    const direct = await readWidgets(far.port);
    const first = await readWidgets(near.port);
    expect(first.errors).toBeUndefined();
    expect(first.data['demo/Widget']).toHaveLength(100);
    // The near answer carries exactly what the far server said about its page.
    expect(first._pagination?.['demo/Widget']).toEqual(direct._pagination?.['demo/Widget']);
    expect(first._pagination?.['demo/Widget']?.hasMore).toBe(true);

    const second = await readWidgets(near.port, first._pagination?.['demo/Widget']?.nextCursor);
    expect(second.errors).toBeUndefined();
    expect(second._pagination?.['demo/Widget']?.hasMore).toBe(false);

    const ids = [...(first.data['demo/Widget'] ?? []), ...(second.data['demo/Widget'] ?? [])].map(
      (row) => row.id
    );
    expect(new Set(ids).size).toBe(ROWS);
  });
});
