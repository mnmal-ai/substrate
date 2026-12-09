/**
 * `/approvals`: the proposals waiting for approval, live while open. Unlocked it reads as the
 * admin identity, locked as the agent. Enter shows a proposal's definition, `d` toggles the
 * recently decided ones in, `r` reads now. Unlocked, `a` approves and `x` rejects the proposal under
 * the cursor, each through a review confirmed with `y`; reject asks for its reason first. Locking
 * closes a table that was read as admin, and every decision panel.
 */

import { AuthError } from '@mnmal-ai/substrate/client';
import type { Schema } from '@mnmal-ai/substrate/sdk';
import { defineModule, type ModuleCtx, type TuiModule } from '@mnmal-ai/surface-core';
import { wrapCells } from '@mnmal-ai/surface-kit';
import { refusalOf } from '../admin/refusal.js';
import type { TuiDeps } from '../deps.js';
import { KEYS_CHROME } from '../keys/editor.js';
import { hintParts, type Line, linesView, type Part, partsLine, truncateParts } from '../lines.js';
import { clean } from '../text.js';
import {
  capLines,
  detailLines,
  headParts,
  isWaiting,
  LABEL,
  qualified,
  type TableLine,
  tableModel
} from './layout.js';
import {
  decideFrame,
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

/** The reason prompt a reject passes through. */
export interface ReasonState {
  row: ProposalRow;
  error: string | null;
  /** The table to return to. */
  back: ApprovalsState;
}

export interface DecideState {
  row: ProposalRow;
  action: 'approve' | 'reject';
  reason: string | null;
  /** The admin kid shown as the signer. */
  kid: string;
  stage: 'review' | 'applying' | 'refused';
  /** The server's answer, cleaned, one entry per line. */
  refusal: readonly string[] | null;
  /** Lines of the definition scrolled past. */
  scroll: number;
  /** The table to return to. */
  back: ApprovalsState;
}

export type DecidePanels = { approvalReason: ReasonState; approvalDecide: DecideState };
export type ApprovalsPanels = { approvals: ApprovalsState } & DecidePanels;

/** The longest reason the server stores. */
const REASON_MAX = 2000;
const LOCKED_LINE = 'approvals closed — admin locked';
/** Lines a reason may take in the review, so the definition and the decision lines stay on screen. */
const REVIEW_REASON_LINES = 2;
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

  /** The proposal under the cursor when a decision may be sent for it. */
  const decidable = (s: ApprovalsState): ProposalRow | undefined => {
    const row = picked(s);
    return canDecide(s) && s.note === null && row !== undefined && isWaiting(row) ? row : undefined;
  };

  const decideHead = (action: DecideState['action'], row: ProposalRow, glyph: string): Part[] => [
    { text: glyph, tone: 'accent' },
    { text: ' ' },
    { text: action, tone: 'text', bold: true },
    { text: ` · ${LABEL[row.kind]} ${qualified(row)}`, tone: 'dimMid' }
  ];

  const decideView = (
    s: DecideState,
    glyph: string,
    armed: { readonly label: string } | undefined,
    w: number,
    h: number
  ): Line[] => {
    const wrap = (text: string, tone?: Line['tone']): Line[] =>
      wrapCells(clean(text), Math.max(8, w - 2)).map((l) => ({
        text: `  ${l}`,
        ...(tone !== undefined ? { tone } : {})
      }));
    const key = Object.keys(decideFrame(s.row, s.action))[0] ?? '';
    const foot: Line[] = [
      ...(s.reason !== null
        ? capLines(
            wrapCells(clean(`rejection reason: ${s.reason}`), Math.max(8, w - 4)),
            REVIEW_REASON_LINES
          ).map((l): Line => ({ text: `  ${l}` }))
        : []),
      ...wrap(`sends ${key}`),
      ...(s.stage === 'review'
        ? [
            ...wrap(`signed as admin ${s.kid}; nothing has been sent`, 'warn'),
            ...(s.action === 'approve' && s.row.proposedBy === s.kid
              ? wrap('this key proposed it: the server will refuse self_approval', 'warn')
              : [])
          ]
        : []),
      ...(s.stage === 'applying' ? [{ text: '  sending…' }] : []),
      ...(s.refusal ?? []).flatMap((l) => wrap(l, 'error')),
      {
        text:
          s.stage === 'review'
            ? armed !== undefined
              ? `  y — ${armed.label} · enter confirms · esc back`
              : `  y then enter to ${s.action} · esc back`
            : s.stage === 'refused'
              ? '  esc back'
              : '',
        tone: 'dim'
      }
    ];
    const def = detailLines(s.row, w, { reasonLines: REVIEW_REASON_LINES });
    // The definition takes the rows the decision lines leave, scrolls, and says when more is below.
    const room = Math.max(2, h - 1 - foot.length);
    const start = Math.max(0, Math.min(s.scroll, def.length - room));
    const below = def.length - start - room;
    const shown =
      below <= 0
        ? def.slice(start)
        : [
            ...def.slice(start, start + room - 1),
            { text: `  … ${below + 1} more lines · ↑↓ scroll`, tone: 'warn' as const }
          ];
    return [partsLine(truncateParts(decideHead(s.action, s.row, glyph), w)), ...shown, ...foot];
  };

  /** What a refusal with this code needs the operator to do, when there is something. */
  const remedy = (code: string, row: ProposalRow): string[] =>
    code === 'policy_denied'
      ? [
          `this needs ${gate?.capability ?? 'substrate.approve'} in ${row.kind === 'word' ? row.group : row.decideIn} — grant it in /keys`
        ]
      : [];

  /** Sends the decision as the admin identity; the answer lands in the panel, or reopens the table. */
  const apply = (s: DecideState, ctx: Ctx): DecideState | undefined => {
    if (s.stage !== 'review') return undefined;
    if (!deps.admin.unlocked()) {
      ctx.close();
      ctx.print(LOCKED_LINE, 'warn');
      return undefined;
    }
    const frame = decideFrame(s.row, s.action, s.reason ?? undefined);
    const key = Object.keys(frame)[0] ?? '';
    const ours = (fn: (x: DecideState) => DecideState) =>
      ctx.update('approvalDecide', (x) =>
        x.row.id === s.row.id && x.stage === 'applying' ? fn(x) : x
      );
    const refuse = (lines: string[]) => ours((x) => ({ ...x, stage: 'refused', refusal: lines }));
    deps.admin
      .run(({ client }) => client.mutate(frame))
      .then(
        (env) => {
          const errors = (
            Array.isArray((env as { errors?: unknown }).errors)
              ? (env as { errors?: unknown }).errors
              : []
          ) as { code?: unknown; message?: unknown }[];
          if (errors.length === 0 && key in (env.data ?? {})) {
            // The transcript keeps the record whether or not the panel is still open.
            ctx.print(
              `${s.action === 'approve' ? 'approved' : 'rejected'} ${LABEL[s.row.kind]} ${qualified(s.row)}`,
              'ok'
            );
            let open = false;
            ours((x) => {
              open = true;
              return x;
            });
            if (open) openTable(ctx, s.back);
            return;
          }
          refuse(
            errors.length > 0
              ? errors.flatMap((e) => [
                  `${clean(String(e.code))}: ${clean(String(e.message))}`,
                  ...remedy(String(e.code), s.row)
                ])
              : [`${key}: absent from data — not applied`]
          );
        },
        (err: unknown) => {
          const r = refusalOf(err);
          refuse([
            `${r.code}: ${r.message}`,
            ...remedy(r.code, s.row),
            // No HTTP answer: the server may or may not have applied it.
            ...(r.code === 'error'
              ? ['the outcome is unknown — the table shows what the server holds']
              : [])
          ]);
        }
      );
    return { ...s, stage: 'applying' };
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
          { key: 'r', act: 'refresh' },
          { key: 'a', act: 'approve' },
          { key: 'x', act: 'reject' }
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
          },
          approve: (s, ctx) => {
            const row = decidable(s);
            const st = deps.admin.state();
            if (row === undefined || st.kind !== 'unlocked') return undefined;
            stop();
            ctx.setDraft('');
            ctx.open('approvalDecide', {
              row,
              action: 'approve',
              reason: null,
              kid: st.kid,
              stage: 'review',
              refusal: null,
              scroll: 0,
              back: s
            });
            return undefined;
          },
          reject: (s, ctx) => {
            const row = decidable(s);
            if (row === undefined) return undefined;
            if (row.kind === 'word') {
              ctx.print(
                'a word is not rejected: veto it by archiving its record with /admin mutate',
                'warn'
              );
              return undefined;
            }
            stop();
            ctx.setDraft('');
            ctx.open('approvalReason', { row, error: null, back: s });
            return undefined;
          }
        }
      },
      approvalReason: {
        ...KEYS_CHROME,
        view: ({ state, theme, size }) =>
          linesView(
            [
              partsLine(
                truncateParts(decideHead('reject', state.row, theme.glyph.title), size.columns)
              ),
              { text: '  reason for rejecting (required), then enter' },
              ...(state.error !== null
                ? [{ text: `  ${state.error}`, tone: 'error' as const }]
                : []),
              { text: '  esc back', tone: 'dim' }
            ],
            theme
          ),
        submit: (s, line, ctx) => {
          const reason = line.trim();
          if (reason === '') return { ...s, error: 'a reason is required' };
          if (reason.length > REASON_MAX)
            return { ...s, error: `at most ${REASON_MAX} characters` };
          const st = deps.admin.state();
          if (st.kind !== 'unlocked') return undefined;
          ctx.setDraft('');
          ctx.open('approvalDecide', {
            row: s.row,
            action: 'reject',
            reason,
            kid: st.kid,
            stage: 'review',
            refusal: null,
            scroll: 0,
            back: s.back
          });
          return undefined;
        },
        escape: (s, ctx) => {
          openTable(ctx, s.back);
          return undefined;
        }
      },
      approvalDecide: {
        ...KEYS_CHROME,
        view: ({ state, theme, armed, size }) =>
          linesView(decideView(state, theme.glyph.title, armed, size.columns, size.rows), theme),
        confirm: [{ key: 'y', act: 'apply', label: 'sends this decision' }],
        keymap: [
          { key: 'up', act: 'up' },
          { key: 'down', act: 'down' }
        ],
        on: {
          apply: (s, ctx) => apply(s, ctx),
          up: (s) => ({ ...s, scroll: Math.max(0, s.scroll - 1) }),
          // Bounded by the definition's length at any width: one line per wrapped line at least.
          down: (s) => ({
            ...s,
            scroll: Math.min(s.scroll + 1, detailLines(s.row, 8).length)
          })
        },
        escape: (s, ctx) => {
          if (s.stage === 'applying') return s;
          openTable(ctx, s.back);
          return undefined;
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
        for (const p of ['approvalReason', 'approvalDecide'] as const) {
          ctx.update(p, (x) => {
            adminOpen = true;
            return x;
          });
        }
        if (!adminOpen) return;
        stop();
        ctx.close();
        ctx.print(LOCKED_LINE, 'warn');
      });
      return () => {
        disposed = true;
        off();
        stop();
      };
    }
  });
}
