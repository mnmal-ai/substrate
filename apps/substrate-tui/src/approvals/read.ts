/**
 * `/approvals` reads: which namespaces hold proposals, the query frames for what is waiting and
 * what was recently decided, the rows those answer with, and the frame that decides one. No UI.
 */

import type { QualifiedFrame } from '@mnmal-ai/substrate/client';
import type { PackEnvelope, Schema } from '@mnmal-ai/substrate/sdk';

export const CONTROL_NS = '_system_proposals';
/** Waiting rows kept per frame key. */
export const MAX_ROWS = 1000;
/** Decided rows asked for per frame key. */
export const DECIDED_ROWS = 20;

export type Kind = 'type' | 'field' | 'namespace' | 'word';

export interface ProposalRow {
  readonly kind: Kind;
  readonly id: string;
  /** Namespace the change lands in; `_system_proposals` for a new namespace. The table groups on it. */
  readonly group: string;
  /** Namespace whose approve_proposal / reject_proposal decides it. */
  readonly decideIn: string;
  /** `Shipment`, `Order.carrier`, `billing`, `Todo.start`. */
  readonly name: string;
  readonly proposedBy: string;
  /** Epoch ms, or null when the stored value does not parse. */
  readonly proposedAt: number | null;
  readonly reason: string | null;
  readonly status: string;
  readonly uses: number | null;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly decisionReason: string | null;
  /** The kind's definition fields as received. */
  readonly def: Readonly<Record<string, unknown>>;
}

export interface ReadResult {
  readonly rows: ProposalRow[];
  /** group → `code: message` for a frame key the server refused. */
  readonly notes: Readonly<Record<string, string>>;
  /** Groups cut at the cap. */
  readonly truncated: readonly string[];
}

export type RunQuery = (frame: QualifiedFrame) => Promise<PackEnvelope>;

/** Namespaces declaring `TypeProposal`, sorted, without `_system_proposals`. */
export function proposalNamespaces(schema: Readonly<Record<string, Schema>>): string[] {
  return Object.keys(schema)
    .filter((ns) => ns !== CONTROL_NS && schema[ns]?.types?.TypeProposal !== undefined)
    .sort();
}

const COMMON = ['id', 'shortId', 'proposedBy', 'proposedAt', 'status', 'decidedBy', 'decidedAt'];
/** Each record type's kind and the definition fields read from it. */
const TYPES = {
  TypeProposal: {
    kind: 'type',
    reasons: true,
    def: ['typeName', 'fieldsJson', 'actionsJson', 'indexesJson', 'orderedByJson', 'expectedSize']
  },
  FieldProposal: {
    kind: 'field',
    reasons: true,
    def: ['targetType', 'fieldName', 'fieldSpecJson', 'valueMapJson']
  },
  NamespaceProposal: { kind: 'namespace', reasons: true, def: ['ns'] },
  ActionProposal: {
    kind: 'word',
    reasons: false,
    def: ['targetNamespace', 'targetType', 'name', 'declJson', 'sketch', 'uses']
  }
} as const satisfies Record<string, { kind: Kind; reasons: boolean; def: readonly string[] }>;
type TypeName = keyof typeof TYPES;

const keysFor = (namespaces: readonly string[]): [key: string, ns: string, type: TypeName][] => [
  ...namespaces.flatMap((ns): [string, string, TypeName][] => [
    [`${ns}/TypeProposal`, ns, 'TypeProposal'],
    [`${ns}/FieldProposal`, ns, 'FieldProposal']
  ]),
  [`${CONTROL_NS}/NamespaceProposal`, CONTROL_NS, 'NamespaceProposal'],
  [`${CONTROL_NS}/ActionProposal`, CONTROL_NS, 'ActionProposal']
];

const projection = (type: TypeName): Record<string, true> =>
  Object.fromEntries(
    [
      ...COMMON,
      ...(TYPES[type].reasons ? ['proposedReason', 'decisionReason'] : []),
      ...TYPES[type].def
    ].map((f) => [f, true as const])
  );

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const ms = (v: unknown): number | null => {
  const t =
    v instanceof Date
      ? v.getTime()
      : typeof v === 'string' || typeof v === 'number'
        ? new Date(v).getTime()
        : Number.NaN;
  return Number.isNaN(t) ? null : t;
};

function rowOf(ns: string, type: TypeName, r: Record<string, unknown>): ProposalRow {
  const { kind, def } = TYPES[type];
  const s = (f: string) => str(r[f]) ?? '?';
  const name =
    kind === 'type'
      ? s('typeName')
      : kind === 'field'
        ? `${s('targetType')}.${s('fieldName')}`
        : kind === 'namespace'
          ? s('ns')
          : `${s('targetType')}.${s('name')}`;
  return {
    kind,
    id: String(r.id),
    group: kind === 'word' ? s('targetNamespace') : ns,
    decideIn: ns,
    name,
    proposedBy: str(r.proposedBy) ?? '',
    proposedAt: ms(r.proposedAt),
    reason: str(r.proposedReason),
    status: str(r.status) ?? '',
    uses: typeof r.uses === 'number' ? r.uses : null,
    decidedBy: str(r.decidedBy),
    decidedAt: ms(r.decidedAt),
    decisionReason: str(r.decisionReason),
    def: Object.fromEntries(def.filter((f) => f in r).map((f) => [f, r[f]]))
  };
}

interface EnvError {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly path?: unknown;
}

/** Sends the frame, then again for each key with more rows, until every key is done or holds `cap` rows. */
async function read(
  run: RunQuery,
  namespaces: readonly string[],
  paramsOf: (type: TypeName) => Record<string, unknown>,
  cap: number,
  page: boolean
): Promise<ReadResult> {
  const keys = keysFor(namespaces);
  const got = new Map<string, Record<string, unknown>[]>();
  const notes: Record<string, string> = {};
  const truncated = new Set<string>();
  let cursors = new Map<string, string | undefined>(keys.map(([k]) => [k, undefined]));
  while (cursors.size > 0) {
    const asked = keys.filter(([k]) => cursors.has(k));
    const frame = Object.fromEntries(
      asked.map(([k, , type]) => {
        const cursor = cursors.get(k);
        return [
          k,
          {
            params: { ...paramsOf(type), ...(cursor !== undefined ? { cursor } : {}) },
            fields: projection(type)
          }
        ];
      })
    ) as QualifiedFrame;
    const env = await run(frame);
    const errors = (
      Array.isArray((env as { errors?: unknown }).errors)
        ? (env as { errors?: unknown }).errors
        : []
    ) as EnvError[];
    const next = new Map<string, string | undefined>();
    for (const [k, ns] of asked) {
      const data = env.data?.[k];
      if (!Array.isArray(data)) {
        // Absent from `data`: the server refused this key.
        const e = errors.find((x) => Array.isArray(x.path) && x.path[0] === k) ?? errors[0];
        notes[ns] = e !== undefined ? `${String(e.code)}: ${String(e.message)}` : 'not answered';
        continue;
      }
      const all = [...(got.get(k) ?? []), ...(data as Record<string, unknown>[])];
      got.set(k, all.slice(0, cap));
      const p = env._pagination?.[k];
      if (!page || p?.hasMore !== true) continue;
      if (all.length >= cap || p.nextCursor === undefined) truncated.add(ns);
      else next.set(k, p.nextCursor);
    }
    cursors = next;
  }
  const rows = keys.flatMap(([k, ns, type]) => (got.get(k) ?? []).map((r) => rowOf(ns, type, r)));
  return { rows, notes, truncated: [...truncated] };
}

/** Reads every frame key, paging each to its end or to `MAX_ROWS`. */
export function readWaiting(run: RunQuery, namespaces: readonly string[]): Promise<ReadResult> {
  return read(
    run,
    namespaces,
    (type) => ({
      where:
        type === 'ActionProposal'
          ? { status: { eq: 'earned' }, archived: { eq: false } }
          : {
              status: { eq: 'awaiting' },
              archived: { eq: false },
              supersededByCode: { eq: false }
            }
    }),
    MAX_ROWS,
    true
  );
}

/** The `DECIDED_ROWS` most recently decided per frame key, newest first. No paging. */
export async function readDecided(
  run: RunQuery,
  namespaces: readonly string[]
): Promise<ReadResult> {
  const out = await read(
    run,
    namespaces,
    (type) => ({
      where: {
        // A withdrawn word is archived, so words are not filtered on `archived`.
        status: {
          in:
            type === 'ActionProposal'
              ? ['promoted', 'withdrawn']
              : ['applied', 'rejected', 'withdrawn']
        },
        decidedAt: { neq: null }
      },
      orderBy: [{ decidedAt: 'desc' }],
      limit: DECIDED_ROWS
    }),
    DECIDED_ROWS,
    false
  );
  return { ...out, rows: out.rows.filter((r) => r.decidedAt !== null) };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The gate as the plugin's onboard document states it, or null when the document has no such section. */
export function gateOf(
  onboard: unknown
): { readonly on: boolean; readonly capability: string } | null {
  const g = isObject(onboard) ? onboard.approvalGate : undefined;
  if (!isObject(g) || typeof g.approveCapability !== 'string') return null;
  const listed = g.gatedNamespaces;
  return {
    on:
      listed === 'every namespace' ||
      (Array.isArray(listed) && listed.length > 0) ||
      g.newNamespacesWait === true,
    capability: g.approveCapability
  };
}

/** The mutate frame that approves or rejects `row`. A word takes no reason. */
export function decideFrame(
  row: ProposalRow,
  action: 'approve' | 'reject',
  reason?: string
): QualifiedFrame {
  return {
    [`${row.decideIn}/${action}_proposal`]: {
      params: { id: row.id, ...(reason !== undefined && row.kind !== 'word' ? { reason } : {}) },
      fields: {
        id: true,
        status: true,
        decidedBy: true,
        decidedAt: true,
        ...(row.kind !== 'namespace' ? { resultingSchemaVersion: true } : {})
      }
    }
  } as QualifiedFrame;
}
