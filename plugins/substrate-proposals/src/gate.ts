/** Opt-in approval gate: which namespaces hold proposals for approval before they apply. */

import type { Dataset, WhereClause } from '@mnmal-ai/substrate-types';

export const DEFAULT_APPROVE_CAPABILITY = 'substrate.approve';

/** The reserved control-plane namespace, which is never gated. */
const CONTROL_PLANE = '_system_proposals';

export type ProposalStatus = 'awaiting' | 'applied' | 'rejected' | 'withdrawn';

export interface GateConfig {
  /** Namespaces whose proposals await approval; '*' means every owned or hot-added namespace. */
  gatedNamespaces?: readonly string[];
  gateNewNamespaces?: boolean;
  approveCapability?: string;
}

export class Gate {
  readonly approveCapability: string;
  readonly gateNewNamespaces: boolean;
  readonly configured: boolean;
  readonly #listed: ReadonlySet<string>;

  constructor(
    config: GateConfig,
    private readonly bornGated: (ns: string) => boolean
  ) {
    this.#listed = new Set(config.gatedNamespaces ?? []);
    this.approveCapability = config.approveCapability ?? DEFAULT_APPROVE_CAPABILITY;
    this.gateNewNamespaces = config.gateNewNamespaces ?? false;
    this.configured = this.#listed.size > 0 || this.gateNewNamespaces;
  }

  /** True when config lists `ns` or '*', or `bornGated(ns)`. Never true for the control plane. */
  isGated(ns: string): boolean {
    if (ns === CONTROL_PLANE) return false;
    return this.#listed.has('*') || this.#listed.has(ns) || this.bornGated(ns);
  }

  /** Listed names that are neither '*' nor in `known`. */
  unmatched(known: Iterable<string>): string[] {
    const seen = new Set(known);
    return [...this.#listed].filter((n) => n !== '*' && !seen.has(n));
  }
}

/** Whether a stored proposal row still holds its name: not archived, not rejected, not withdrawn. */
export function blocksName(row: Record<string, unknown>): boolean {
  return row.archived !== true && row.status !== 'rejected' && row.status !== 'withdrawn';
}

/** The status half of {@link blocksName} as a where clause: no status, awaiting or applied. */
export const HOLDS_NAME_STATUS: WhereClause = {
  OR: [{ status: { eq: null } }, { status: { in: ['awaiting', 'applied'] } }]
};

/** {@link blocksName} as a where clause, for reading the rows that hold a name. */
export const BLOCKS_NAME: WhereClause = { AND: [{ archived: { eq: false } }, HOLDS_NAME_STATUS] };

/** Whether a row's status lets it be live: applied, or none (a row from before the gate). */
export function liveStatus(row: Record<string, unknown>): boolean {
  return row.status === undefined || row.status === null || row.status === 'applied';
}

/** {@link liveStatus} as a where clause. */
export const LIVE_STATUS: WhereClause = {
  OR: [{ status: { eq: null } }, { status: { eq: 'applied' } }]
};

/** The NamespaceProposal rows boot installs, and the only ones that stand behind a namespace. */
export const LIVE_NAMESPACE: WhereClause = {
  AND: [{ applied: { eq: true } }, { archived: { eq: false } }, LIVE_STATUS]
};

/** `isLiveProposal` (row-lock.ts) as a where clause: the TypeProposal and FieldProposal rows boot replays. */
export const LIVE_PROPOSAL: WhereClause = {
  AND: [
    { applied: { eq: true } },
    { supersededByCode: { eq: false } },
    { archived: { eq: false } },
    LIVE_STATUS
  ]
};

/**
 * Whether any NamespaceProposal row for `ns` in `control`, an archived one
 * included, is gated. A name with one is gated, whichever row is live and
 * whatever order rows are read in.
 */
export async function hasGatedRow(control: Dataset, ns: string): Promise<boolean> {
  const { rows } = await control.read('NamespaceProposal', {
    where: { AND: [{ ns: { eq: ns } }, { gated: { eq: true } }] },
    limit: 1
  });
  return rows.length > 0;
}
