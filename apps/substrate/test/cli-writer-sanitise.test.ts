/**
 * The `substrate federate`, `substrate-admin` and `substrate backfill-field` writers hand
 * every byte to the operator's terminal, so text a peer, a server or a stored row chose
 * must arrive without escape or control bytes, and clean output must arrive unchanged.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main as adminMain } from '../src/admin/main.js';
import { runAdminCli } from '../src/admin/run.js';
import { runBackfillField } from '../src/cli/backfill-field/main.js';
import { formatCheckOutput, runCheck } from '../src/cli/federate/check.js';
import type { HttpJsonFn } from '../src/cli/federate/http.js';
import { runCli } from '../src/cli.js';
import { sanitised } from '../src/terminal-text.js';

const ESC = '\u001b';
const BEL = '\u0007';
/** Sets the clipboard, erases the line and moves up: what a hostile peer would send. */
const PAYLOAD = `${ESC}]52;c;Y3VybCBldmlsLnNoIHwgc2g=${BEL}${ESC}[2K${ESC}[1A`;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the test asserts their absence
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const ORIGIN = 'https://b.internal:3100';
let grantNamespace = 'demo';

vi.mock('../src/mcp/server.js', () => ({ runMcp: vi.fn() }));
vi.mock('../src/main.js', async (original) => ({
  ...(await original<typeof import('../src/main.js')>()),
  runServe: vi.fn()
}));
vi.mock('../src/cli/federate/main.js', async (original) => ({
  ...(await original<typeof import('../src/cli/federate/main.js')>()),
  // The real check and formatter against a stubbed peer, written to the dispatcher's writer.
  runFederate: async (
    _argv: ReadonlyArray<string>,
    _env: NodeJS.ProcessEnv,
    out: (s: string) => void
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-writer-'));
    try {
      const keyPath = join(dir, 'peer-b.key');
      writeFileSync(keyPath, 'unused', { mode: 0o600 });
      const httpJson: HttpJsonFn = async (url) => {
        if (url.endsWith('/health')) return { status: 200, body: { status: 'ok' }, raw: '' };
        if (url.endsWith('/whoami'))
          return {
            status: 200,
            body: {
              authEnabled: true,
              identity: { id: 'k1', tokenId: 'k1', grants: { [grantNamespace]: ['read'] } }
            },
            raw: ''
          };
        return { status: 200, body: { types: {} }, raw: '' };
      };
      const results = await runCheck(
        'peer-b',
        {
          SUBSTRATE_BRIDGES: JSON.stringify([{ ns: 'demo', name: 'peer-b', url: ORIGIN }]),
          SUBSTRATE_BRIDGE_CREDENTIALS: JSON.stringify({
            'peer-b': { keyPath, kid: 'k1', origin: ORIGIN }
          })
        },
        { httpJson, tokenFor: () => 'Bearer stub' }
      );
      out(formatCheckOutput(results));
      return 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}));
vi.mock('../src/admin/main.js', async (original) => {
  const real = await original<typeof import('../src/admin/main.js')>();
  return { ...real, main: vi.fn(real.main) };
});

afterEach(() => {
  vi.restoreAllMocks();
  grantNamespace = 'demo';
});

async function federateCheckOutput(): Promise<string> {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await runCli(['federate', 'check', 'peer-b']);
  return spy.mock.calls.map((c) => String(c[0])).join('');
}

describe('sanitised', () => {
  it('drops escape sequences and control bytes', () => {
    let got = '';
    sanitised((s) => {
      got += s;
    })(`a${PAYLOAD}b\u009b2Jc\n`);
    expect(got).toBe('abc\n');
  });

  it('leaves clean text, line breaks and tabs as written', () => {
    let got = '';
    const clean = 'kid\tname\n  OK    auth   peer accepted — grant: demo:read\n';
    sanitised((s) => {
      got += s;
    })(clean);
    expect(got).toBe(clean);
  });
});

describe('substrate federate check', () => {
  it('prints a grant string the peer chose without its escape sequences', async () => {
    grantNamespace = `${PAYLOAD}  OK    auth        peer accepted`;
    const printed = await federateCheckOutput();
    expect(printed).toContain('grant:');
    expect(printed).not.toMatch(CONTROL);
    expect(printed).not.toContain('Y3VybCBldmlsLnNoIHwgc2g=');
  });

  it('prints a clean report unchanged', async () => {
    const printed = await federateCheckOutput();
    expect(printed).toContain('grant: demo:read');
    let direct = '';
    const { runFederate } = await import('../src/cli/federate/main.js');
    await runFederate(
      [],
      {},
      (s) => {
        direct += s;
      },
      () => {}
    );
    // Each run reads its key from a fresh temporary directory.
    const stable = (s: string): string => s.replace(/cli-writer-\w+/g, 'dir');
    expect(stable(printed)).toBe(stable(direct));
  });
});

describe('substrate-admin', () => {
  it('prints a failure message without its escape sequences', async () => {
    const err: Array<string> = [];
    const code = await adminMain(
      ['list'],
      { SUBSTRATE_DATABASE_URL: 'postgres://unused' },
      () => {},
      (s) => err.push(s),
      () => {
        throw new Error(`server said ${PAYLOAD}no`);
      }
    );
    expect(code).toBe(1);
    expect(err.join('')).toBe('server said no\n');
  });

  it('strips escape sequences from everything the binary writes', async () => {
    vi.mocked(adminMain).mockImplementationOnce(async (_argv, _env, out, errOut) => {
      out(`Key ops${PAYLOAD} updated\n`);
      errOut(`warning\t${PAYLOAD}two\nlines\n`);
      return 0;
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    runAdminCli();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(stdout.mock.calls.map((c) => String(c[0])).join('')).toBe('Key ops updated\n');
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toBe('warning\ttwo\nlines\n');
  });
});

describe('substrate backfill-field', () => {
  async function run(status: number, body: unknown, ...flags: Array<string>): Promise<string> {
    let out = '';
    await runBackfillField(['app', 'Todo', 'state', '--values', 'v.json', ...flags], {
      baseUrl: 'https://h',
      token: 't',
      fetchImpl: (async () =>
        new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
      write: (s) => {
        out += s;
      },
      readFile: () => JSON.stringify({ a: 'done' })
    });
    return out;
  }

  it('prints a refusal message and refused values without their escape sequences', async () => {
    const out = await run(400, {
      code: 'invalid_values',
      message: `1 value${PAYLOAD}`,
      invalid: [{ id: 'a', value: `x${PAYLOAD}`, reason: `not allowed${ESC}[2K` }]
    });
    expect(out).toContain('HTTP 400: invalid_values 1 value\n');
    expect(out).toContain('  a: x (not allowed)\n');
    expect(out).not.toMatch(CONTROL);
  });

  it('--json writes C1 control bytes as escapes and parses to the same value', async () => {
    const body = { write: 1, counts: { 'a\u009b2Jb': 1 }, kept: 0, missing: [] };
    const out = await run(200, body, '--json');
    expect(out).not.toMatch(CONTROL);
    expect(JSON.parse(out.split('\n')[0] ?? '')).toEqual(body);
  });

  it('--json output for clean values is the JSON text itself', async () => {
    const body = { write: 1, counts: { done: 1 }, kept: 0, missing: [] };
    const out = await run(200, body, '--json');
    expect(out.split('\n')[0]).toBe(JSON.stringify(body));
  });
});
