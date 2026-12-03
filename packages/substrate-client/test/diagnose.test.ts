import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { DIAGNOSE_CHECKS, diagnose } from '../src/index.js';
import { mockHandlers } from './_setup.js';

const B = 'http://substrate.test';
const whoamiOf = (identity: unknown) =>
  http.get(`${B}/substrate/v1/whoami`, ({ request }) =>
    HttpResponse.json(
      request.headers.get('authorization') === null
        ? { authEnabled: true, identity: null }
        : { authEnabled: true, identity }
    )
  );
const healthy = [
  http.get(`${B}/health`, () => HttpResponse.json({ version: '7.6.0' })),
  http.get(`${B}/substrate/v1/onboard`, () =>
    HttpResponse.json({ binary: { coordinators: [], virtualNamespaces: [] } })
  ),
  // No storage section, as a memory store answers; unmocked, every admin run hit msw's unhandled-request error path.
  http.get(`${B}/substrate/v1/config`, () => HttpResponse.json({}))
];
const status = (r: { checks: readonly { name: string; status: string }[] }, name: string) =>
  r.checks.find((c) => c.name === name)?.status;

describe('diagnose', () => {
  it('an agent identity with expectAdmin false: admin checks are skipped, never failed', async () => {
    mockHandlers(
      ...healthy,
      whoamiOf({ id: 'substrate-claude@Box', grants: { cortext: ['read', 'mutate'] } })
    );
    const r = await diagnose({
      baseUrl: B,
      credential: { authorization: () => 'Bearer agent', label: 'agent substrate-claude@Box' },
      expectAdmin: false
    });
    expect(r.identity).toBe('substrate-claude@Box');
    expect(status(r, 'identity')).toBe('ok');
    for (const n of ['admin-capability', 'admin-floor', 'key-directory', 'storage'])
      expect(status(r, n)).toBe('skip');
    expect(r.exitCode).toBe(0);
  });

  it('a credential error is a NO on credential, and everything downstream is skip', async () => {
    mockHandlers(...healthy, whoamiOf(null));
    const r = await diagnose({ baseUrl: B, credential: { error: 'no agent identity configured' } });
    expect(status(r, 'credential')).toBe('no');
    expect(r.checks.find((c) => c.name === 'credential')?.detail).toBe(
      'no agent identity configured'
    );
    for (const n of ['identity', 'admin-capability', 'admin-floor', 'key-directory'])
      expect(status(r, n)).toBe('skip');
    expect(r.identity).toBeNull();
  });

  it('a credential error carrying its own fix uses it; without one, the admin fix stands', async () => {
    mockHandlers(...healthy, whoamiOf(null));
    const own = await diagnose({
      baseUrl: B,
      credential: { error: 'no agent identity configured', fix: 'set the agent key' }
    });
    expect(own.checks.find((c) => c.name === 'credential')?.fix).toBe('set the agent key');
    const dflt = await diagnose({ baseUrl: B, credential: { error: 'none' } });
    expect(dflt.checks.find((c) => c.name === 'credential')?.fix).toContain(
      'SUBSTRATE_ADMIN_TOKEN'
    );
  });

  it('an identity without admin, expected admin: NO on admin-capability', async () => {
    mockHandlers(...healthy, whoamiOf({ id: 'x', grants: { cortext: ['read'] } }));
    const r = await diagnose({
      baseUrl: B,
      credential: { authorization: () => 'Bearer x', label: 'x' }
    });
    expect(status(r, 'admin-capability')).toBe('no');
    expect(r.exitCode).toBe(1);
  });

  describe('paging fails closed on hasMore without nextCursor', () => {
    const ADMIN = {
      kid: 'admin@Box',
      namespaces: '_system:read+mutate+admin',
      capabilities: '',
      revokedAt: null
    };
    const SECOND = {
      kid: 'second@Box',
      namespaces: '_system:read+mutate+admin',
      capabilities: '',
      revokedAt: null
    };
    // One page per frame key; `hasMore: true` with no `nextCursor` is the defect shape.
    const queryOf = (pages: Record<string, { rows: unknown[]; hasMore?: boolean }>) =>
      http.post(`${B}/substrate/v1/query`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const key = Object.keys(body)[0] as string;
        const page = pages[key] ?? { rows: [] };
        return HttpResponse.json({
          data: { [key]: page.rows },
          _pagination: {
            [key]: page.hasMore === undefined ? { hasMore: false } : { hasMore: page.hasMore }
          }
        });
      });
    const asAdmin = () =>
      diagnose({ baseUrl: B, credential: { authorization: () => 'Bearer admin', label: 'admin' } });
    const adminWhoami = whoamiOf({
      id: 'admin@Box',
      grants: { _system: ['read', 'mutate', 'admin'] }
    });

    it('key floor: NO, never a partial roster reported as complete', async () => {
      mockHandlers(
        ...healthy,
        adminWhoami,
        queryOf({ '_system/Key': { rows: [ADMIN, SECOND], hasMore: true } })
      );
      const r = await asAdmin();
      const floor = r.checks.find((c) => c.name === 'admin-floor');
      expect(floor?.status).toBe('no');
      expect(floor?.detail).toContain('nextCursor');
      expect(floor?.detail).not.toContain('2 admin keys');
      expect(status(r, 'key-directory')).toBe('skip');
    });

    it('directory: NO, never a partial directory reconciled as complete', async () => {
      mockHandlers(
        ...healthy,
        adminWhoami,
        queryOf({
          '_system/Key': { rows: [ADMIN, SECOND] },
          'cortext/AgentIdentity': { rows: [], hasMore: true }
        })
      );
      const r = await asAdmin();
      expect(status(r, 'admin-floor')).toBe('ok');
      const dir = r.checks.find((c) => c.name === 'key-directory');
      expect(dir?.status).toBe('no');
      expect(dir?.detail).toContain('nextCursor');
    });
  });

  describe('namespaces is never silently absent', () => {
    const agent = { authorization: () => 'Bearer agent', label: 'agent' } as const;
    const agentWhoami = whoamiOf({ id: 'a@Box', grants: { cortext: ['read'] } });
    const health = http.get(`${B}/health`, () => HttpResponse.json({ version: '7.6.0' }));
    const onboardAnswering = (res: Response) => http.get(`${B}/substrate/v1/onboard`, () => res);

    it('a credential error marks namespaces skip, not absent', async () => {
      mockHandlers(...healthy, whoamiOf(null));
      const r = await diagnose({ baseUrl: B, credential: { error: 'none' } });
      expect(status(r, 'namespaces')).toBe('skip');
    });

    it('an onboard 401 or 403 is skip — the identity check owns the verdict on the credential', async () => {
      for (const code of [401, 403]) {
        mockHandlers(
          health,
          agentWhoami,
          onboardAnswering(HttpResponse.json({ error: 'nope' }, { status: code }))
        );
        const r = await diagnose({ baseUrl: B, credential: agent, expectAdmin: false });
        const ns = r.checks.find((c) => c.name === 'namespaces');
        expect(ns?.status).toBe('skip');
        expect(ns?.detail).toContain(String(code));
      }
    });

    it('an onboard 500 is NO carrying the status', async () => {
      mockHandlers(health, agentWhoami, onboardAnswering(HttpResponse.json({}, { status: 500 })));
      const r = await diagnose({ baseUrl: B, credential: agent, expectAdmin: false });
      const ns = r.checks.find((c) => c.name === 'namespaces');
      expect(ns?.status).toBe('no');
      expect(ns?.httpStatus).toBe(500);
      expect(r.exitCode).toBe(1);
    });

    it('an onboard 200 without a binary block is NO', async () => {
      mockHandlers(health, agentWhoami, onboardAnswering(HttpResponse.json({})));
      const r = await diagnose({ baseUrl: B, credential: agent, expectAdmin: false });
      expect(status(r, 'namespaces')).toBe('no');
    });

    it('an unreachable onboard is NO', async () => {
      mockHandlers(health, agentWhoami, onboardAnswering(HttpResponse.error()));
      const r = await diagnose({ baseUrl: B, credential: agent, expectAdmin: false });
      expect(status(r, 'namespaces')).toBe('no');
    });
  });

  describe('verdicts decided by an HTTP response carry its status', () => {
    it('a rejected credential: identity NO with httpStatus 401', async () => {
      mockHandlers(
        ...healthy,
        http.get(`${B}/substrate/v1/whoami`, ({ request }) =>
          request.headers.get('authorization') === null
            ? HttpResponse.json({ authEnabled: true, identity: null })
            : HttpResponse.json({ error: 'bad signature' }, { status: 401 })
        )
      );
      const r = await diagnose({
        baseUrl: B,
        credential: { authorization: () => 'Bearer bad', label: 'bad' }
      });
      const identity = r.checks.find((c) => c.name === 'identity');
      expect(identity?.status).toBe('no');
      expect(identity?.httpStatus).toBe(401);
    });

    it('an absent identity on a 200: identity NO with httpStatus 200', async () => {
      mockHandlers(
        ...healthy,
        http.get(`${B}/substrate/v1/whoami`, () =>
          HttpResponse.json({ authEnabled: true, identity: null })
        )
      );
      const r = await diagnose({
        baseUrl: B,
        credential: { authorization: () => 'Bearer x', label: 'x' }
      });
      expect(r.checks.find((c) => c.name === 'identity')?.httpStatus).toBe(200);
    });

    it('an unhealthy server: reachable NO with its status', async () => {
      mockHandlers(http.get(`${B}/health`, () => HttpResponse.json({}, { status: 503 })));
      const r = await diagnose({ baseUrl: B, credential: { error: 'none' } });
      expect(r.checks.find((c) => c.name === 'reachable')?.httpStatus).toBe(503);
    });
  });

  describe('facts', () => {
    const ADMIN_ROW = {
      kid: 'admin@Box',
      namespaces: '_system:read+mutate+admin',
      capabilities: '',
      revokedAt: null
    };
    const AGENT_ROW = {
      kid: 'agent@Box',
      namespaces: 'cortext,recall',
      capabilities: 'read,mutate',
      revokedAt: null
    };
    const RETIRED_ROW = { ...AGENT_ROW, kid: 'old@Box' };
    const rowsFor = (frames: Record<string, unknown[] | 'absent'>) =>
      http.post(`${B}/substrate/v1/query`, async ({ request }) => {
        const key = Object.keys((await request.json()) as Record<string, unknown>)[0] as string;
        const rows = frames[key] ?? [];
        if (rows === 'absent') {
          return HttpResponse.json({ data: {}, errors: [{ code: 'unauthorized_namespace' }] });
        }
        return HttpResponse.json({
          data: { [key]: rows },
          _pagination: { [key]: { hasMore: false } }
        });
      });
    const adminWhoami = whoamiOf({
      id: 'admin@Box',
      grants: { _system: ['read', 'mutate', 'admin'] }
    });
    const asAdmin = () =>
      diagnose({ baseUrl: B, credential: { authorization: () => 'Bearer a', label: 'a' } });

    it('a full run reports every fact; agentKids excludes admin keys', async () => {
      mockHandlers(
        ...healthy,
        adminWhoami,
        rowsFor({
          '_system/Key': [ADMIN_ROW, AGENT_ROW, RETIRED_ROW],
          'cortext/AgentIdentity': [
            { kid: 'agent@Box', active: true },
            { kid: 'old@Box', active: false }
          ]
        })
      );
      const r = await asAdmin();
      expect(r.facts).toEqual({
        adminKids: ['admin@Box'],
        liveKeyCount: 3,
        retiredWithLiveKey: ['old@Box'],
        liveKeyWithoutRow: [],
        agentKids: ['agent@Box']
      });
      // Every probe is mocked and no timer runs; the CI timeout was a starved runner, not a wait.
    }, 15_000);

    it('a credential failure leaves facts empty — absent, not zero', async () => {
      mockHandlers(...healthy, whoamiOf(null));
      const r = await diagnose({ baseUrl: B, credential: { error: 'none' } });
      expect(r.facts).toEqual({});
    });

    it('an unreadable directory: key facts present, directory facts absent', async () => {
      mockHandlers(
        ...healthy,
        adminWhoami,
        rowsFor({ '_system/Key': [ADMIN_ROW], 'cortext/AgentIdentity': 'absent' })
      );
      const r = await asAdmin();
      expect(r.facts.adminKids).toEqual(['admin@Box']);
      expect(r.facts.liveKeyCount).toBe(1);
      expect('agentKids' in r.facts).toBe(false);
      expect('retiredWithLiveKey' in r.facts).toBe(false);
    });
  });

  describe('post-quantum', () => {
    const key = (kid: string, algorithm: string, admin = false) => ({
      kid,
      namespaces: admin ? '_system:read+mutate+admin' : 'cortext',
      capabilities: '',
      algorithm,
      revokedAt: null
    });
    const run = async (keys: unknown[], config: { status?: number; auth?: unknown } = {}) => {
      mockHandlers(
        http.get(`${B}/health`, () => HttpResponse.json({ version: '7.6.0' })),
        http.get(`${B}/substrate/v1/onboard`, () =>
          HttpResponse.json({ binary: { coordinators: [], virtualNamespaces: [] } })
        ),
        http.get(`${B}/substrate/v1/config`, () =>
          config.status === undefined || config.status === 200
            ? HttpResponse.json({ auth: config.auth })
            : HttpResponse.json({}, { status: config.status })
        ),
        whoamiOf({ id: 'admin@Box', grants: { _system: ['read', 'mutate', 'admin'] } }),
        http.post(`${B}/substrate/v1/query`, async ({ request }) => {
          const k = Object.keys((await request.json()) as Record<string, unknown>)[0] as string;
          return HttpResponse.json({
            data: { [k]: k === '_system/Key' ? keys : [] },
            _pagination: { [k]: { hasMore: false } }
          });
        })
      );
      const r = await diagnose({
        baseUrl: B,
        credential: { authorization: () => 'Bearer a', label: 'a' }
      });
      return r.checks.find((c) => c.name === 'post-quantum');
    };
    const both = { algorithms: ['EdDSA', 'ML-DSA-65'], skippedFileKeys: [] };
    const withFile = (alg: string) => ({ ...both, fileKeys: [{ kid: 'f@Box', alg }] });

    it('all post-quantum: ok', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true), key('b@Box', 'ML-DSA-65')], {
        auth: both
      });
      expect(c).toMatchObject({ status: 'ok', detail: 'all 2 live keys are ML-DSA-65' });
    });

    it('counts admin keys: an Ed25519 admin is not post-quantum', async () => {
      const c = await run([key('a@Box', 'EdDSA', true), key('b@Box', 'ML-DSA-65')], {
        auth: both
      });
      expect(c?.status).toBe('ok');
      expect(c?.detail).toContain('1 of 2 live keys are not post-quantum: a@Box;');
      expect(c?.detail).toContain('substrate-admin rekey <kid> --pubkey <file>');
    });

    it('accepted and not post-quantum: ok, never no', async () => {
      const c = await run([key('a@Box', 'EdDSA', true)], { auth: both });
      expect(c?.status).toBe('ok');
    });

    it('a key outside the accepted list: no, with a fix', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true), key('b@Box', 'EdDSA')], {
        auth: { algorithms: ['ML-DSA-65'], skippedFileKeys: [] }
      });
      expect(c).toMatchObject({ status: 'no', fix: 'rekey or revoke b@Box' });
    });

    it('a skipped file key and a locked row each get their own fix', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true), key('b@Box', 'EdDSA')], {
        auth: {
          algorithms: ['ML-DSA-65'],
          skippedFileKeys: [{ index: 0, kid: 'f@Box', alg: 'RS256' }]
        }
      });
      expect(c?.fix).toBe(
        'rekey or revoke b@Box; replace or remove f@Box in SUBSTRATE_AUTH_KEY_REGISTRY'
      );
    });

    it('a skipped file key: no', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true)], {
        auth: {
          algorithms: ['ML-DSA-65'],
          skippedFileKeys: [{ index: 0, kid: 'f@Box', alg: 'RS256' }]
        }
      });
      expect(c).toMatchObject({
        status: 'no',
        fix: 'replace or remove f@Box in SUBSTRATE_AUTH_KEY_REGISTRY'
      });
    });

    it('config 403 still evaluates keys', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true)], { status: 403 });
      expect(c?.status).toBe('ok');
      expect(c?.detail).toBe(
        'all 1 live keys are ML-DSA-65; accepted algorithms unknown: GET /config needs *:admin'
      );
    });

    it('names a loaded EdDSA file key as not post-quantum', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true)], { auth: withFile('EdDSA') });
      expect(c?.status).toBe('ok');
      expect(c?.detail).toContain('1 of 2 keys are not post-quantum: f@Box (file key);');
      expect(c?.detail).toContain('replace f@Box in SUBSTRATE_AUTH_KEY_REGISTRY');
      expect(c?.detail).not.toContain('substrate-admin rekey');
    });

    it('is all-PQ only when file keys are too', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true)], { auth: withFile('ML-DSA-65') });
      expect(c?.detail).toBe('all 2 keys are ML-DSA-65 (1 live row, 1 file key)');
    });

    it('a 5xx from config says unavailable, not no auth section', async () => {
      const c = await run([key('a@Box', 'ML-DSA-65', true)], { status: 503 });
      expect(c?.detail).toContain(
        'accepted algorithms unknown: GET /config unavailable (HTTP 503)'
      );
    });

    it('unavailable key list: skip', async () => {
      mockHandlers(
        ...healthy,
        whoamiOf({ id: 'admin@Box', grants: { _system: ['read', 'mutate', 'admin'] } }),
        http.post(`${B}/substrate/v1/query`, () => HttpResponse.json({ data: {} }))
      );
      const r = await diagnose({
        baseUrl: B,
        credential: { authorization: () => 'Bearer a', label: 'a' }
      });
      expect(status(r, 'post-quantum')).toBe('skip');
    });
  });

  it('DIAGNOSE_CHECKS lists every check diagnose can emit, in dependency order', () => {
    expect(DIAGNOSE_CHECKS).toEqual([
      'reachable',
      'auth-enabled',
      'credential',
      'identity',
      'admin-capability',
      'admin-floor',
      'namespaces',
      'key-directory',
      'post-quantum',
      'storage'
    ]);
  });
});
