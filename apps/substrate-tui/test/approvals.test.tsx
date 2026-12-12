import { AuthError, type QualifiedFrame } from '@mnmal-ai/substrate/client';
import type { PackEnvelope, Schema } from '@mnmal-ai/substrate/sdk';
import { createApp } from '@mnmal-ai/surface-core';
import { marathon } from '@mnmal-ai/surface-theme';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { approvalsModule } from '../src/approvals/module.js';
import type { TuiDeps } from '../src/deps.js';
import { fakeAdmin, noAdmin, noDash } from './_fakes.js';

const until = (assert: () => void) => vi.waitFor(assert, { timeout: 2000, interval: 20 });
/** Waits at least `ms` by the wall clock; a timer alone can fire a millisecond early. */
const tick = async (ms = 40) => {
  const end = Date.now() + ms;
  do await new Promise((r) => setTimeout(r, Math.max(1, end - Date.now())));
  while (Date.now() < end);
};
const ENTER = '\r';
const ESC = '\u001B';
const DOWN = '\u001B[B';
const BACKSPACE = '\u007F';
const EVERY = 30;

const SCHEMA = { app: { types: { TypeProposal: {} } } } as unknown as Record<string, Schema>;
const ID_A = '01a258ba-3f7c-72b2-93f7-000000000001';
const ID_B = '01a258ba-3f7c-72b2-93f7-000000000002';
const ID_C = '01a258ba-3f7c-72b2-93f7-000000000003';
const NOW = Date.now();
const typeRow = (id: string, typeName: string, minutesAgo: number, over = {}) => ({
  id,
  typeName,
  proposedBy: 'agent-a@box',
  proposedAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
  proposedReason: `why ${typeName}`,
  status: 'awaiting',
  fieldsJson: JSON.stringify({ carrier: { kind: 'scalar', type: 'string' } }),
  ...over
});

type Answer = (key: string, params: Record<string, unknown>) => unknown[] | undefined;
/** A query function answering each asked key from `answer`; `undefined` leaves the key out, as a refusal does. */
function server(answer: Answer, errors: unknown[] = []) {
  const seen: QualifiedFrame[] = [];
  const query = async (frame: QualifiedFrame): Promise<PackEnvelope> => {
    seen.push(frame);
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(frame as Record<string, { params?: object }>)) {
      const rows = answer(k, (v.params ?? {}) as Record<string, unknown>);
      if (rows !== undefined) data[k] = rows;
    }
    return {
      schemaVersion: 'v',
      data,
      shapes: {},
      ...(errors.length > 0 ? { errors } : {})
    } as PackEnvelope;
  };
  return { query, seen };
}
const isWaitingAsk = (params: Record<string, unknown>) =>
  JSON.stringify(params).includes('"awaiting"') || JSON.stringify(params).includes('"earned"');
/** Waiting TypeProposal rows for `app`, nothing else. */
const waitingTypes =
  (rows: () => unknown[]): Answer =>
  (k, p) =>
    k === 'app/TypeProposal' && isWaitingAsk(p) ? rows() : [];

function start(over: Partial<TuiDeps>, columns = 120, rows = 40) {
  const deps: TuiDeps = {
    endpoint: 'http://h',
    project: 'substrate',
    namespace: 'app',
    nl: {} as TuiDeps['nl'],
    federatedSchema: async () => SCHEMA,
    getJson: async () => ({}),
    ...noDash,
    ...noAdmin(),
    ...over
  };
  const { App } = createApp({
    theme: marathon,
    modules: [approvalsModule(deps, { intervalMs: EVERY })],
    band: true
  });
  const r = render(<App columns={columns} rows={rows} />);
  return { ...r, deps, frame: () => r.lastFrame() ?? '' };
}
async function open(app: { stdin: { write(s: string): void } }) {
  app.stdin.write('/approvals');
  await tick();
  app.stdin.write(ENTER);
  await tick(80);
}
const press = async (app: { stdin: { write(s: string): void } }, key: string) => {
  app.stdin.write(key);
  await tick();
};

describe('/approvals, read-only', () => {
  it('locked: lists as the agent and offers no decision keys', async () => {
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    expect(app.frame()).toContain('agent');
    expect(app.frame()).toContain('/admin unlock to decide');
    expect(app.frame()).not.toContain('a approve');
    app.unmount();
  });

  it('unlocked: lists as admin through the admin client only', async () => {
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const agentQuery = vi.fn(async () => {
      throw new Error('agent must not read');
    });
    const { admin } = fakeAdmin({ query: s.query, federatedSchema: async () => SCHEMA });
    const app = start({ admin, query: agentQuery });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    expect(app.frame()).toContain('· admin');
    expect(app.frame()).toContain('a approve');
    expect(agentQuery).not.toHaveBeenCalled();
    app.unmount();
  });

  it('shows a refused namespace beside the ones that answered', async () => {
    const s = server(
      (k, p) =>
        k === 'app/FieldProposal'
          ? undefined
          : k === 'app/TypeProposal' && isWaitingAsk(p)
            ? [typeRow(ID_A, 'Shipment', 2)]
            : [],
      [{ code: 'policy_denied', message: 'no read here', path: ['app/FieldProposal'] }]
    );
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    expect(app.frame()).toContain('policy_denied: no read here');
    app.unmount();
  });

  it('says so when nothing waits and the gate is off', async () => {
    const s = server(() => []);
    const app = start({
      query: s.query,
      getJson: async () => ({
        approvalGate: {
          gatedNamespaces: [],
          newNamespacesWait: false,
          approveCapability: 'substrate.approve'
        }
      })
    });
    await open(app);
    await until(() => expect(app.frame()).toContain('nothing is waiting'));
    await until(() => expect(app.frame()).toContain('the approval gate is off'));
    app.unmount();
  });

  it('shows a new proposal without a key press', async () => {
    let rows: unknown[] = [typeRow(ID_A, 'Shipment', 2)];
    const s = server(waitingTypes(() => rows));
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    expect(app.frame()).not.toContain('Parcel');
    rows = [typeRow(ID_A, 'Shipment', 2), typeRow(ID_B, 'Parcel', 1)];
    await until(() => expect(app.frame()).toContain('Parcel'));
    app.unmount();
  });

  it('keeps the cursor on its proposal across a refresh', async () => {
    let rows: unknown[] = [typeRow(ID_A, 'Alpha', 5), typeRow(ID_B, 'Bravo', 2)];
    const s = server(waitingTypes(() => rows));
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Bravo'));
    await press(app, DOWN);
    const cursorLine = () =>
      app
        .frame()
        .split('\n')
        .find((l) => l.includes(marathon.glyph.cursor)) ?? '';
    await until(() => expect(cursorLine()).toContain('Bravo'));
    // An older proposal lands above both.
    rows = [typeRow(ID_C, 'Oldest', 60), ...rows];
    await until(() => expect(app.frame()).toContain('Oldest'));
    expect(cursorLine()).toContain('Bravo');
    app.unmount();
  });

  it('opens the detail and steps back', async () => {
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    await press(app, ENTER);
    await until(() => expect(app.frame()).toContain('carrier'));
    await press(app, BACKSPACE);
    await until(() => expect(app.frame()).not.toContain('carrier'));
    expect(app.frame()).toContain('Shipment');
    app.unmount();
  });

  it('toggles the decided band', async () => {
    const s = server((k, p) => {
      if (k !== 'app/TypeProposal') return [];
      return isWaitingAsk(p)
        ? [typeRow(ID_A, 'Shipment', 2)]
        : [
            typeRow(ID_B, 'Declined', 30, {
              status: 'rejected',
              decidedBy: 'owner-b@box',
              decidedAt: new Date(NOW - 60_000).toISOString(),
              decisionReason: 'no'
            })
          ];
    });
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    expect(app.frame()).not.toContain('Declined');
    await press(app, 'd');
    await until(() => expect(app.frame()).toContain('Declined'));
    expect(app.frame()).toContain('rejected');
    await press(app, 'd');
    await until(() => expect(app.frame()).not.toContain('Declined'));
    app.unmount();
  });

  it('polls as admin without resetting the idle clock', async () => {
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const { admin } = fakeAdmin({ query: s.query, federatedSchema: async () => SCHEMA });
    const opts: unknown[] = [];
    const run = admin.run.bind(admin);
    admin.run = ((op: Parameters<typeof run>[0], o?: Parameters<typeof run>[1]) => {
      opts.push(o);
      return run(op, o);
    }) as typeof admin.run;
    const app = start({ admin });
    await open(app);
    await until(() => expect(opts.length).toBeGreaterThanOrEqual(3));
    expect(opts.every((o) => (o as { touch?: boolean } | undefined)?.touch === false)).toBe(true);
    app.unmount();
  });

  it('stops reading once the view is closed', async () => {
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    await press(app, ESC);
    await tick(EVERY * 2);
    const before = s.seen.length;
    const from = Date.now();
    await tick(EVERY * 4);
    expect(Date.now() - from).toBeGreaterThanOrEqual(EVERY * 4);
    expect(s.seen.length).toBe(before);
    app.unmount();
  });

  it('closes when admin locks', async () => {
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const { admin } = fakeAdmin({ query: s.query, federatedSchema: async () => SCHEMA });
    const app = start({ admin });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    admin.lock('test');
    await until(() => expect(app.frame()).toContain('approvals closed — admin locked'));
    expect(app.frame()).not.toContain('a approve');
    app.unmount();
  });

  it('says to unlock when the agent may not read', async () => {
    const app = start({
      query: async () => {
        throw new AuthError('Forbidden', 403);
      }
    });
    await open(app);
    await until(() => expect(app.frame()).toContain('could not read as the agent — /admin unlock'));
    app.unmount();
  });

  it('keeps polling after a failed read', async () => {
    let fail = true;
    const s = server(waitingTypes(() => [typeRow(ID_A, 'Shipment', 2)]));
    const app = start({
      query: async (f) => {
        if (fail) throw new Error('socket hang up');
        return s.query(f);
      }
    });
    await open(app);
    await until(() => expect(app.frame()).toContain('could not read approvals: socket hang up'));
    fail = false;
    await until(() => expect(app.frame()).toContain('Shipment'));
    app.unmount();
  });
});

describe('/approvals, deciding', () => {
  const ok = (key: string): PackEnvelope =>
    ({
      schemaVersion: 'v',
      data: { [key]: { id: ID_A, status: 'applied' } },
      shapes: {}
    }) as PackEnvelope;
  const refused = (code: string, message: string): PackEnvelope =>
    ({
      schemaVersion: 'v',
      data: {},
      shapes: {},
      errors: [{ code, message }]
    }) as unknown as PackEnvelope;
  const type = async (app: { stdin: { write(s: string): void } }, ...keys: string[]) => {
    for (const k of keys) await press(app, k);
  };
  /** An unlocked app over a server answering `answer`, deciding through `mutate`. */
  async function unlocked(
    answer: Answer,
    mutate: (frame: QualifiedFrame) => Promise<PackEnvelope>,
    kid?: string,
    size: { columns: number; rows: number } = { columns: 120, rows: 40 }
  ) {
    const s = server(answer);
    const a = fakeAdmin({ query: s.query, mutate, federatedSchema: async () => SCHEMA }, kid);
    const app = start({ admin: a.admin }, size.columns, size.rows);
    await open(app);
    return { app, s, ...a };
  }
  const oneType = (over = {}) => waitingTypes(() => [typeRow(ID_A, 'Shipment', 2, over)]);
  const params = (f: QualifiedFrame | undefined, key: string) =>
    (f as Record<string, { params?: unknown }> | undefined)?.[key]?.params;

  it('approves a type: review, y, one frame by id, and the table again', async () => {
    const t = await unlocked(oneType(), async () => ok('app/approve_proposal'));
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('app/approve_proposal'));
    expect(t.app.frame()).toContain('carrier');
    expect(t.app.frame()).toContain('signed as admin owner-b@box');
    expect(t.calls.mutate).toHaveLength(0);
    const reads = t.s.seen.length;
    await type(t.app, 'y', ENTER);
    await until(() => expect(t.calls.mutate).toHaveLength(1));
    expect(Object.keys(t.calls.mutate[0] ?? {})).toEqual(['app/approve_proposal']);
    expect(params(t.calls.mutate[0], 'app/approve_proposal')).toEqual({ id: ID_A });
    await until(() => expect(t.app.frame()).toContain('approved type app/Shipment'));
    await until(() => expect(t.s.seen.length).toBeGreaterThan(reads));
    expect(t.app.frame()).toContain('a approve');
    t.app.unmount();
  });

  it('approves a namespace and a word on the control plane, a word by id alone', async () => {
    const base = {
      id: ID_A,
      proposedBy: 'agent-a@box',
      proposedAt: new Date(NOW).toISOString()
    };
    const key = '_system_proposals/approve_proposal';
    const ns = await unlocked(
      (k, p) =>
        k.endsWith('NamespaceProposal') && isWaitingAsk(p)
          ? [{ ...base, ns: 'billing', status: 'awaiting', proposedReason: 'r' }]
          : [],
      async () => ok(key)
    );
    await until(() => expect(ns.app.frame()).toContain('billing'));
    await type(ns.app, 'a', 'y', ENTER);
    await until(() => expect(ns.calls.mutate).toHaveLength(1));
    expect(Object.keys(ns.calls.mutate[0] ?? {})).toEqual([key]);
    await until(() => expect(ns.app.frame()).toContain('approved ns billing'));
    ns.app.unmount();

    const word = await unlocked(
      (k, p) =>
        k.endsWith('ActionProposal') && isWaitingAsk(p)
          ? [
              {
                ...base,
                status: 'earned',
                targetNamespace: 'app',
                targetType: 'Todo',
                name: 'start',
                uses: 5,
                declJson: '{}',
                sketch: 's'
              }
            ]
          : [],
      async () => ok(key)
    );
    await until(() => expect(word.app.frame()).toContain('Todo.start'));
    await type(word.app, 'a', 'y', ENTER);
    await until(() => expect(word.calls.mutate).toHaveLength(1));
    expect(params(word.calls.mutate[0], key)).toEqual({ id: ID_A });
    // A word is not rejected.
    await until(() => expect(word.app.frame()).toContain('Todo.start'));
    await press(word.app, 'x');
    await until(() => expect(word.app.frame()).toContain('veto'));
    expect(word.calls.mutate).toHaveLength(1);
    word.app.unmount();
  });

  it('rejects with a reason, and holds an empty one at the prompt', async () => {
    const t = await unlocked(oneType(), async () => ok('app/reject_proposal'));
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'x');
    await until(() => expect(t.app.frame()).toContain('reason for rejecting'));
    await press(t.app, ENTER);
    await until(() => expect(t.app.frame()).toContain('a reason is required'));
    expect(t.calls.mutate).toHaveLength(0);
    await type(t.app, ...'not needed', ENTER);
    await until(() => expect(t.app.frame()).toContain('app/reject_proposal'));
    expect(t.app.frame()).toContain('not needed');
    await type(t.app, 'y', ENTER);
    await until(() => expect(t.calls.mutate).toHaveLength(1));
    expect(params(t.calls.mutate[0], 'app/reject_proposal')).toEqual({
      id: ID_A,
      reason: 'not needed'
    });
    await until(() => expect(t.app.frame()).toContain('rejected type app/Shipment'));
    t.app.unmount();
  });

  it('locked: a and x send nothing and open nothing', async () => {
    const s = server(oneType());
    const app = start({ query: s.query });
    await open(app);
    await until(() => expect(app.frame()).toContain('Shipment'));
    const before = app.frame();
    await type(app, 'a', 'x');
    expect(app.frame()).not.toContain('approve_proposal');
    expect(app.frame()).not.toContain('reason for rejecting');
    expect(app.frame()).toContain(before.split('\n')[0] ?? '');
    app.unmount();
  });

  it.each([
    ['self_approval', 'the proposer cannot approve', 'self_approval: the proposer cannot approve'],
    ['policy_denied', 'denied', 'policy_denied: denied']
  ])('shows a %s refusal as the server said it and keeps the row', async (code, message, shown) => {
    const t = await unlocked(oneType(), async () => refused(code, message));
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await type(t.app, 'a', 'y', ENTER);
    await until(() => expect(t.app.frame()).toContain(shown));
    if (code === 'policy_denied') {
      expect(t.app.frame()).toContain('substrate.approve');
      expect(t.app.frame()).toContain('/keys');
    }
    await press(t.app, ESC);
    await until(() => expect(t.app.frame()).toContain('a approve'));
    expect(t.app.frame()).toContain('Shipment');
    t.app.unmount();
  });

  it('treats a key absent from data as not applied', async () => {
    const t = await unlocked(
      oneType(),
      async () => ({ schemaVersion: 'v', data: {}, shapes: {} }) as PackEnvelope
    );
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await type(t.app, 'a', 'y', ENTER);
    await until(() => expect(t.app.frame()).toContain('absent from data — not applied'));
    expect(t.app.frame()).not.toContain('approved type');
    t.app.unmount();
  });

  it('shows not_awaiting, then a table without the proposal', async () => {
    let rows: unknown[] = [typeRow(ID_A, 'Shipment', 2)];
    const t = await unlocked(
      waitingTypes(() => rows),
      async () => {
        rows = [];
        return refused('not_awaiting', 'already decided');
      }
    );
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await type(t.app, 'a', 'y', ENTER);
    await until(() => expect(t.app.frame()).toContain('not_awaiting: already decided'));
    await press(t.app, ESC);
    await until(() => expect(t.app.frame()).toContain('nothing is waiting'));
    t.app.unmount();
  });

  it('says the outcome is unknown when the send fails in transport', async () => {
    const t = await unlocked(oneType(), async () => {
      throw new Error('socket hang up');
    });
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await type(t.app, 'a', 'y', ENTER);
    await until(() => expect(t.app.frame()).toContain('socket hang up'));
    expect(t.app.frame()).toContain('the outcome is unknown');
    t.app.unmount();
  });

  it('warns before sending when the admin key proposed it', async () => {
    const t = await unlocked(oneType(), async () => ok('app/approve_proposal'), 'agent-a@box');
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('self_approval'));
    expect(t.calls.mutate).toHaveLength(0);
    t.app.unmount();
  });

  it('keeps hostile text inert in the review and the transcript', async () => {
    const t = await unlocked(
      waitingTypes(() => [
        typeRow(ID_A, 'Ship\u001b[2Jment', 2, { proposedReason: 'why\u001b[2J‮ now' })
      ]),
      async () => ok('app/approve_proposal')
    );
    await until(() => expect(t.app.frame()).toContain('Ship'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('app/approve_proposal'));
    expect(t.app.frame()).not.toContain('\u001b[2J');
    expect(t.app.frame()).not.toContain('‮');
    await type(t.app, 'y', ENTER);
    await until(() => expect(t.app.frame()).toContain('approved type'));
    expect(t.app.frame()).not.toContain('\u001b[2J');
    t.app.unmount();
  });

  it('sends nothing when admin locks while the review is open', async () => {
    const t = await unlocked(oneType(), async () => ok('app/approve_proposal'));
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('app/approve_proposal'));
    t.admin.lock('test');
    await until(() => expect(t.app.frame()).toContain('approvals closed — admin locked'));
    await type(t.app, 'y', ENTER);
    await tick(80);
    expect(t.calls.mutate).toHaveLength(0);
    expect(t.app.frame()).not.toContain('signed as admin');
    t.app.unmount();
  });

  it('does not read while the review is open, and reads again after', async () => {
    const t = await unlocked(oneType(), async () => ok('app/approve_proposal'));
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('app/approve_proposal'));
    await tick(EVERY * 2);
    const during = t.s.seen.length;
    const from = Date.now();
    await tick(EVERY * 4);
    expect(Date.now() - from).toBeGreaterThanOrEqual(EVERY * 4);
    expect(t.s.seen.length).toBe(during);
    await press(t.app, ESC);
    await until(() => expect(t.s.seen.length).toBeGreaterThan(during));
    expect(t.app.frame()).toContain('Shipment');
    t.app.unmount();
  });

  it('keeps the definition and the decision lines on screen under a long proposer reason', async () => {
    const t = await unlocked(
      oneType({ proposedReason: 'word '.repeat(400) }),
      async () => ok('app/approve_proposal'),
      undefined,
      { columns: 80, rows: 24 }
    );
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('app/approve_proposal'));
    expect(t.app.frame()).toContain('carrier');
    expect(t.app.frame()).toContain('signed as admin');
    expect(t.app.frame()).toContain('esc back');
    t.app.unmount();
  });

  it('scrolls a definition taller than the review, with the decision lines fixed', async () => {
    const fields = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [`f${i}`, { kind: 'scalar', type: 'string' }])
    );
    const t = await unlocked(oneType({ fieldsJson: JSON.stringify(fields) }), async () =>
      ok('app/approve_proposal')
    );
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'a');
    await until(() => expect(t.app.frame()).toContain('app/approve_proposal'));
    expect(t.app.frame()).toContain('more lines');
    expect(t.app.frame()).not.toContain('f79:');
    for (let i = 0; i < 90; i++) t.app.stdin.write(DOWN);
    await until(() => expect(t.app.frame()).toContain('f79:'));
    expect(t.app.frame()).toContain('signed as admin');
    expect(t.app.frame()).toContain('esc back');
    t.app.unmount();
  });

  it('keeps the frame, the signer and the hint on screen under a long rejection reason', async () => {
    const t = await unlocked(oneType(), async () => ok('app/reject_proposal'), undefined, {
      columns: 80,
      rows: 24
    });
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'x');
    await until(() => expect(t.app.frame()).toContain('reason for rejecting'));
    t.app.stdin.write('word '.repeat(380));
    await tick(150);
    await press(t.app, ENTER);
    await until(() => expect(t.app.frame()).toContain('app/reject_proposal'));
    expect(t.app.frame()).toContain('signed as admin');
    expect(t.app.frame()).toContain('esc back');
    // The reason takes two of this small panel's rows; the definition is a scroll away.
    for (let i = 0; i < 6; i++) t.app.stdin.write(DOWN);
    await until(() => expect(t.app.frame()).toContain('carrier'));
    expect(t.app.frame()).toContain('signed as admin');
    t.app.unmount();
  });

  it('does not predict self_approval on a reject', async () => {
    const t = await unlocked(oneType(), async () => ok('app/reject_proposal'), 'agent-a@box');
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'x');
    await until(() => expect(t.app.frame()).toContain('reason for rejecting'));
    await type(t.app, ...'no', ENTER);
    await until(() => expect(t.app.frame()).toContain('app/reject_proposal'));
    expect(t.app.frame()).not.toContain('self_approval');
    t.app.unmount();
  });

  it('refuses an over-long reason at the prompt', async () => {
    const t = await unlocked(oneType(), async () => ok('app/reject_proposal'));
    await until(() => expect(t.app.frame()).toContain('Shipment'));
    await press(t.app, 'x');
    await until(() => expect(t.app.frame()).toContain('reason for rejecting'));
    t.app.stdin.write('z'.repeat(2001));
    await tick(120);
    await press(t.app, ENTER);
    await until(() => expect(t.app.frame()).toContain('at most 2000 characters'));
    expect(t.calls.mutate).toHaveLength(0);
    t.app.unmount();
  });
});
