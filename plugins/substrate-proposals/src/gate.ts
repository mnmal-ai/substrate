/** Opt-in approval gate: which namespaces hold proposals for approval before they apply. */

import type { Dataset, WhereClause } from '@mnmal-ai/substrate-types';

export const DEFAULT_APPROVE_CAPABILITY = 'substrate.approve';

/** The reserved control-plane namespace, which is never gated. */
const CONTROL_PLANE = '_system_proposals';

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
  readonly #bornGated: (ns: string) => boolean;

  constructor(config: GateConfig, bornGated: (ns: string) => boolean) {
    this.#bornGated = bornGated;
    this.#listed = new Set(config.gatedNamespaces ?? []);
    this.approveCapability = config.approveCapability ?? DEFAULT_APPROVE_CAPABILITY;
    this.gateNewNamespaces = config.gateNewNamespaces ?? false;
    this.configured = this.#listed.size > 0 || this.gateNewNamespaces;
  }

  /** True when config lists `ns` or '*', or `bornGated(ns)`. Never true for the control plane. */
  isGated(ns: string): boolean {
    if (ns === CONTROL_PLANE) return false;
    return this.#listed.has('*') || this.#listed.has(ns) || this.#bornGated(ns);
  }

  /** Listed names that are neither '*' nor in `known`. */
  unmatched(known: Iterable<string>): string[] {
    const seen = new Set(known);
    return [...this.#listed].filter((n) => n !== '*' && !seen.has(n));
  }
}

/** The statuses with which a stored proposal row holds its name: none, awaiting or applied. */
export const HOLDS_NAME_STATUS: WhereClause = {
  OR: [{ status: { eq: null } }, { status: { in: ['awaiting', 'applied'] } }]
};

/** The rows that hold a name: not archived, and neither rejected nor withdrawn. */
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

/**
 * Whether boot applies a proposal row: the predicate replay reads stored rows
 * by ({@link LIVE_PROPOSAL}). A row marked applied whose status says it is
 * awaiting, rejected or withdrawn is not live.
 */
export function isLiveProposal(row: Record<string, unknown>): boolean {
  return (
    row.applied === true &&
    row.supersededByCode === false &&
    row.archived === false &&
    liveStatus(row)
  );
}

/** The flags a row starts with when nothing is known of it: as live as it can be. */
export const LIVE = { applied: true, supersededByCode: false, archived: false };

/** {@link isLiveProposal} as a where clause: the TypeProposal and FieldProposal rows boot replays. */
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
