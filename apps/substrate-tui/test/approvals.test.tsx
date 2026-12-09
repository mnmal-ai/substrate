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
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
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

function start(over: Partial<TuiDeps>, columns = 120) {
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
  const r = render(<App columns={columns} rows={40} />);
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
