/**
 * The MCP server's fixed per-session cost: the default tool definitions plus
 * the instructions' conventions. A small-context model pays it on every turn.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import {
  buildInstructions,
  buildLeanInstructions,
  QUERY_OPTIONS,
  schemaOverview
} from '../../src/mcp/schema-overview.js';
import { createMcpServer } from '../../src/mcp/server.js';

async function listTools(tools = 'core'): Promise<Array<{ name: string }>> {
  const server = createMcpServer('http://127.0.0.1:1', { tools });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'budget-test', version: '0.0.0' });
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

describe('MCP context budget', () => {
  it('each core tool definition fits its budget', async () => {
    for (const t of await listTools()) {
      const bytes = Buffer.byteLength(JSON.stringify(t));
      expect(bytes, t.name).toBeLessThanOrEqual(1200);
    }
  });

  it('the core set plus the fixed instructions stays under 8 KB', async () => {
    const total =
      Buffer.byteLength(JSON.stringify(await listTools())) +
      Buffer.byteLength(buildInstructions(null));
    expect(total).toBeLessThanOrEqual(8000);
  });

  it('the type index costs names, not fields', () => {
    const fields = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`field${i}`, { kind: 'scalar', type: 'string' }])
    );
    const types = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`Type${i}`, { fields }])
    );
    const index =
      buildInstructions(schemaOverview({ ns: { types } })).length - buildInstructions(null).length;
    expect(index).toBeLessThanOrEqual(500);
  });

  it('the act tool fits 1000 bytes', async () => {
    const act = (await listTools('all')).find((t) => t.name === 'act');
    expect(Buffer.byteLength(JSON.stringify(act))).toBeLessThanOrEqual(1000);
  });

  it('the lean set plus its fixed instructions stays under 3 KB', async () => {
    const tools = await listTools('lean');
    expect(tools.map((t) => t.name).sort()).toEqual(['act', 'whoami']);
    expect(
      Buffer.byteLength(JSON.stringify(tools)) + Buffer.byteLength(buildLeanInstructions(null))
    ).toBeLessThanOrEqual(3000);
  });

  it('core does not carry act', async () => {
    expect((await listTools('core')).map((t) => t.name)).not.toContain('act');
  });

  it('drops actions before the index would pass a client cap', () => {
    // Claude Code clips a server's instructions near 4,100 characters and OMP at 4,000.
    const names = Array.from({ length: 60 }, (_, i) => `Type${i}`);
    const overview = {
      ns: {
        types: Object.fromEntries(names.map((t) => [t, 'x: string'])),
        actions: Object.fromEntries(names.map((t) => [t, 'close(resolution?), defer(revisitWhen)']))
      }
    };
    const text = buildInstructions(overview);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toContain('Type59');
    expect(text).not.toContain('Type59{');
    const few = { ns: { types: { A: 'x: string' }, actions: { A: 'close(resolution?)' } } };
    expect(buildInstructions(few)).toContain('A{close(resolution?)}');
  });

  it('keeps the facts an agent needs to form a valid call', async () => {
    const tools = await listTools();
    const text = (name: string) => JSON.stringify(tools.find((t) => t.name === name));
    expect(text('query')).toContain('`count: true`');
    expect(text('query')).toContain('`queryOptions`');
    const options = QUERY_OPTIONS.join(' ');
    expect(options).toContain('{ "lit": "text" }');
    expect(options).toContain('{ "fn": [args] }');
    expect(options).toContain('`offset`');
    expect(text('recall')).toContain('params.to');
    expect(text('recall')).toContain('null matches');
    expect(text('run')).toContain('type syntax is stripped');
    expect(text('run')).toContain('report.mutations');
    expect(text('run')).toMatch(/query\(frame \| key, entry\)[^,]*throws/);
    expect(text('schema')).toContain('mutationRefs');
  });
});
