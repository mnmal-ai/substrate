/**
 * `/approvals`: the proposals waiting for approval, live while open. Unlocked it reads as the
 * admin identity, locked as the agent. Enter shows a proposal's definition, `d` toggles the
 * recently decided ones in, `r` reads now. Locking closes a table that was read as admin.
 */

import { AuthError } from '@mnmal-ai/substrate/client';
import type { Schema } from '@mnmal-ai/substrate/sdk';
import { defineModule, type ModuleCtx, type TuiModule } from '@mnmal-ai/surface-core';
import type { TuiDeps } from '../deps.js';
import { KEYS_CHROME } from '../keys/editor.js';
import { hintParts, type Line, linesView, type Part, partsLine, truncateParts } from '../lines.js';
import { clean } from '../text.js';
import { detailLines, headParts, isWaiting, type TableLine, tableModel } from './layout.js';
import {
  gateOf,
  type ProposalRow,
  proposalNamespaces,
  type ReadResult,
  type RunQuery,
  readDecided,
  readWaiting
} from './read.js';

export const APPROVALS_INTERVAL_MS = 5000;
const ONBOARD_PATH = '/substrate/v1/plugins/substrate-proposals/onboard';

export interface ApprovalsState {
  source: 'agent' | 'admin';
  /** Null until the first read lands. */
  waiting: ReadResult | null;
  /** Null while the decided band is hidden, or not yet read. */
  decided: ReadResult | null;
  showDecided: boolean;
  /** A whole-view read failure. */
  note: string | null;
  gate: { on: boolean; capability: string } | null;
  /** The selected proposal's id: the cursor follows it across refreshes. */
  selected: string | null;
  cursor: number;
  detail: boolean;
  scroll: number;
}

export type ApprovalsPanels = { approvals: ApprovalsState };
type Panels = ApprovalsPanels;
type Ctx = ModuleCtx<Panels>;

/** The proposals in display order: what the cursor indexes. */
const orderOf = (s: ApprovalsState): ProposalRow[] =>
  s.waiting === null
    ? []
    : tableModel({ waiting: s.waiting, decided: s.decided, width: 1000, now: 0 }).order;

/** The proposal under the cursor. */
export const picked = (s: ApprovalsState): ProposalRow | undefined => orderOf(s)[s.cursor];

/** Puts the cursor back on the selected proposal after the rows changed; clamps when it is gone. */
function place(s: ApprovalsState): ApprovalsState {
  const order = orderOf(s);
  const at = s.selected === null ? -1 : order.findIndex((r) => r.id === s.selected);
  const cursor = at >= 0 ? at : Math.max(0, Math.min(order.length - 1, s.cursor));
  return {
    ...s,
    cursor,
    selected: order[cursor]?.id ?? null,
    detail: s.detail && at >= 0,
    scroll: s.detail && at >= 0 ? s.scroll : 0
  };
}

/** The cursor row: the glyph in the gutter, then a selection band. */
const selectParts = (line: TableLine, glyph: string): Part[] => [
  { text: `${glyph}  `, tone: 'selection' },
  ...line.parts
    .slice(1)
    .map((p): Part => ({ text: p.text, bg: 'selection', tone: 'surface', bold: true }))
];

interface Run {
  readonly timer: ReturnType<typeof setInterval>;
  /** Aborted when the poller stops: an in-flight read for a closed panel gives up. */
  readonly abort: AbortController;
  busy: boolean;
  /** A read was asked for mid-tick: run exactly one more when this one finishes. */
  again: boolean;
}

export function approvalsModule(
  deps: TuiDeps,
  opts: { intervalMs?: number } = {}
): TuiModule<Panels> {
  const every = opts.intervalMs ?? APPROVALS_INTERVAL_MS;
  let run: Run | null = null;
  let disposed = false;
  /** The gate as last read, kept so a reopened table shows it at once. */
  let gate: ApprovalsState['gate'] = null;

  const stop = () => {
    if (run === null) return;
    clearInterval(run.timer);
    run.abort.abort();
    run = null;
  };

  const canDecide = (s: ApprovalsState): boolean => deps.admin.unlocked() && s.source === 'admin';

  /** Reads the schema, then what is waiting and, when shown, what was decided, as one identity. */
  const load = (showDecided: boolean, signal: AbortSignal) => {
    const go = async (schema: () => Promise<Record<string, Schema>>, query: RunQuery) => {
      const namespaces = proposalNamespaces(await schema());
      const waiting = await readWaiting(query, namespaces);
      const decided = showDecided ? await readDecided(query, namespaces) : null;
      return { waiting, decided };
    };
    return deps.admin.unlocked()
      ? deps.admin.run(
          ({ client }) =>
            go(
              () => client.federatedSchema(),
              (frame) => client.query(frame, { signal })
            ),
          // A background read never keeps the admin session from idling out.
          { touch: false }
        )
      : go(
          () => deps.federatedSchema(),
          (frame) => deps.query(frame, signal)
        );
  };

  /** Whether the table is the open panel: ctx.update only calls back for an open one. */
  const isOpen = (ctx: Ctx): { showDecided: boolean } | null => {
    let open: { showDecided: boolean } | null = null;
    ctx.update('approvals', (s) => {
      open = { showDecided: s.showDecided };
      return s;
    });
    return open;
  };

  const tick = async (ctx: Ctx, queue = false) => {
    const cur = run;
    if (cur === null || disposed) return;
    const open = isOpen(ctx);
    if (open === null) return stop();
    if (cur.busy) {
      if (queue) cur.again = true;
      return;
    }
    cur.busy = true;
    try {
      const source: ApprovalsState['source'] = deps.admin.unlocked() ? 'admin' : 'agent';
      let patch: (s: ApprovalsState) => ApprovalsState;
      try {
        const r = await load(open.showDecided, AbortSignal.any([ctx.signal, cur.abort.signal]));
        patch = (s) =>
          place({
            ...s,
            source,
            waiting: r.waiting,
            decided: s.showDecided ? (r.decided ?? s.decided) : null,
            note: null
          });
      } catch (err) {
        const note =
          source === 'agent' && err instanceof AuthError
            ? 'could not read as the agent — /admin unlock'
            : `could not read approvals: ${err instanceof Error ? err.message : String(err)}`;
        patch = (s) => ({ ...s, source, note });
      }
      if (run !== cur || disposed) return;
      ctx.update('approvals', patch);
    } finally {
      cur.busy = false;
    }
    if (cur.again && run === cur && !disposed) {
      cur.again = false;
      void tick(ctx);
    }
  };

  /** Opens the table and starts its poller. Every path that shows the table comes through here. */
  const openTable = (ctx: Ctx, keep: Partial<ApprovalsState> = {}) => {
    if (disposed) return;
    stop();
    ctx.open('approvals', {
      source: deps.admin.unlocked() ? 'admin' : 'agent',
      waiting: null,
      decided: null,
      showDecided: false,
      note: null,
      gate,
      selected: null,
      cursor: 0,
      detail: false,
      scroll: 0,
      ...keep
    });
    run = {
      timer: setInterval(() => void tick(ctx), every),
      abort: new AbortController(),
      busy: false,
      again: false
    };
    void tick(ctx);
  };

  const move = (d: number) => (s: ApprovalsState) => {
    if (s.detail) return { ...s, scroll: Math.max(0, s.scroll + d) };
    const order = orderOf(s);
    if (order.length === 0) return undefined;
    const cursor = Math.max(0, Math.min(order.length - 1, s.cursor + d));
    return { ...s, cursor, selected: order[cursor]?.id ?? null };
  };

  const view = (
    state: ApprovalsState,
    ctx: { glyph: Ctx['theme']['glyph'] },
    w: number,
    h: number
  ) => {
    const head = partsLine(
      truncateParts(
        headParts({
          count: state.waiting?.rows.length ?? 0,
          source: state.source,
          gate: state.gate,
          glyph: ctx.glyph.title
        }),
        w
      )
    );
    const hint = (pairs: [string, string][], tail?: string): Line =>
      partsLine(
        truncateParts(
          [
            ...hintParts(pairs),
            ...(tail !== undefined ? [{ text: ` · ${tail}`, tone: 'dim' as const }] : [])
          ],
          w
        )
      );
    const decide: [string, string][] = canDecide(state)
      ? [
          ['a', 'approve'],
          ['x', 'reject']
        ]
      : [];
    const unlock = canDecide(state) ? undefined : '/admin unlock to decide';
    const max = Math.max(1, h - 2);

    if (state.note !== null) return [head, { text: `  ${clean(state.note)}` }];
    if (state.waiting === null) return [head, { text: '  reading…' }];

    const pick = picked(state);
    if (state.detail && pick !== undefined) {
      const all = detailLines(pick, w);
      const start = Math.max(0, Math.min(state.scroll, all.length - max));
      return [
        head,
        ...all.slice(start, start + max),
        hint(
          [
            ['backspace', 'back'],
            ['↑↓', 'scroll'],
            ...(isWaiting(pick) ? decide : []),
            ['esc', 'close']
          ],
          unlock
        )
      ];
    }

    const model = tableModel({
      waiting: state.waiting,
      decided: state.decided,
      width: w,
      now: Date.now()
    });
    const body: Line[] = [];
    if (state.waiting.rows.length === 0) {
      body.push({ text: '  nothing is waiting' });
      if (state.gate !== null && !state.gate.on)
        body.push({ text: '  the approval gate is off', tone: 'dim' });
    }
    const at = Math.max(
      0,
      model.lines.findIndex((l) => l.row === state.cursor)
    );
    const room = Math.max(1, max - body.length);
    const start = Math.max(0, Math.min(at - room + 1, model.lines.length - room));
    body.push(
      ...model.lines
        .slice(start, start + room)
        .map((l) =>
          partsLine(
            l.row !== undefined && l.row === state.cursor
              ? truncateParts(selectParts(l, ctx.glyph.cursor), w)
              : l.parts
          )
        )
    );
    return [
      head,
      ...body,
      hint(
        [
          ['↑↓/jk', 'move'],
          ['enter', 'detail'],
          ...decide,
          ['d', state.showDecided ? 'hide decided' : 'show decided'],
          ['r', 'refresh'],
          ['esc', 'close']
        ],
        unlock
      )
    ];
  };

  return defineModule<Panels>('substrate.approvals', {
    commands: [
      {
        name: 'approvals',
        summary: 'proposals waiting for approval',
        args: [],
        run(_args, ctx) {
          openTable(ctx);
          // The gate's state is for the head line and hints only: the view works without it.
          deps.getJson(ONBOARD_PATH, ctx.signal).then(
            (doc) => {
              gate = gateOf(doc);
              ctx.update('approvals', (s) => ({ ...s, gate }));
            },
            () => {}
          );
        }
      }
    ],
    panels: {
      approvals: {
        ...KEYS_CHROME,
        view: ({ state, theme, size }) =>
          linesView(view(state, theme, size.columns, size.rows), theme),
        keymap: [
          { key: 'up', act: 'up' },
          { key: 'k', act: 'up' },
          { key: 'down', act: 'down' },
          { key: 'j', act: 'down' },
          { key: 'enter', act: 'in' },
          { key: 'backspace', act: 'out' },
          { key: 'd', act: 'toggleDecided' },
          { key: 'r', act: 'refresh' }
        ],
        on: {
          up: move(-1),
          down: move(1),
          in: (s) =>
            picked(s) === undefined || s.detail ? undefined : { ...s, detail: true, scroll: 0 },
          out: (s) => (s.detail ? { ...s, detail: false, scroll: 0 } : undefined),
          toggleDecided: (s, ctx) => {
            if (s.detail) return undefined;
            // The update lands before the queued read asks which bands to read.
            queueMicrotask(() => void tick(ctx, true));
            return place({ ...s, showDecided: !s.showDecided, decided: null });
          },
          refresh: (_s, ctx) => {
            void tick(ctx, true);
            return undefined;
          }
        }
      }
    },
    init(ctx) {
      disposed = false;
      // A table read as admin never outlives the unlock that read it.
      const off = deps.admin.onChange((st) => {
        if (st.kind !== 'locked') return;
        let adminOpen = false;
        ctx.update('approvals', (s) => {
          adminOpen = s.source === 'admin';
          return s;
        });
        if (!adminOpen) return;
        stop();
        ctx.close();
        ctx.print('approvals closed — admin locked', 'warn');
      });
      return () => {
        disposed = true;
        off();
        stop();
      };
    }
  });
}
