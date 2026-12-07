/**
 * `approve_proposal`, `reject_proposal` and `withdraw_proposal` for the
 * TypeProposal and FieldProposal rows of one namespace, and on the control
 * plane for NamespaceProposal rows.
 *
 * Each takes the row's UUID (a short id is per type, so it could name either
 * kind), finds the row in this namespace's dataset only, locks it, takes the
 * proposal lock its propose resolver takes, and reads the row again under
 * that lock, so two decisions on one row, or a decision and a propose of the
 * same name, run one after the other. Only an `awaiting` row is decided.
 * Every write that sets a decision field is the plugin's own (trusted).
 */

import { resolveIdentity } from '@mnmal-ai/substrate-sdk';
import {
  type Dataset,
  type RegistryEntryResolver,
  type RequestContext,
  type ResolverArgs,
  ResolverFrameError,
  type Row
} from '@mnmal-ai/substrate-types';
import type { ProposalActionLayer } from './action-layer.js';
import { makeProposePolicy } from './capability.js';
import { writeInTx } from './engine-write.js';
import { ProposalError } from './errors.js';
import { proposalLockKey, withProposalLock } from './proposal-lock.js';
import {
  applyFieldRow,
  assertFieldStillApplies,
  type ProposeFieldResolverDeps
} from './propose-field-resolver.js';
import {
  applyNamespaceRow,
  assertNamespaceStillApplies,
  type ProposeNamespaceResolverDeps
} from './propose-namespace-resolver.js';
import {
  applyTypeRow,
  assertTypeStillApplies,
  type Decision,
  type ProposeTypeResolverDeps
} from './propose-type-resolver.js';
import type { RegistryStore } from './registry-store.js';
import { lockedRow } from './row-lock.js';

export interface DecideDeps {
  namespace: string;
  registryStore: RegistryStore;
  type: ProposeTypeResolverDeps;
  field: ProposeFieldResolverDeps;
}

/** The control plane's decide resolvers; `layer` is the coined-word layer, built at start. */
export interface ControlDecideDeps {
  namespace: ProposeNamespaceResolverDeps;
  registryStore: RegistryStore;
  layer: () => ProposalActionLayer | undefined;
}

type Kind = 'TypeProposal' | 'FieldProposal' | 'NamespaceProposal';
/** A decision's args, with the dataset the row was read from. */
type Held = ResolverArgs & { dataset: Dataset };

/** Where a decision finds its rows: the namespace holding them, its dataset, and their kinds. */
interface Home {
  namespace: string;
  registryStore: RegistryStore;
  dataset: () => Dataset;
  kinds: readonly Kind[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function homeOf(deps: DecideDeps): Home {
  return {
    namespace: deps.namespace,
    registryStore: deps.registryStore,
    dataset: () => deps.type.dataset,
    kinds: ['TypeProposal', 'FieldProposal']
  };
}

function controlHome(deps: ControlDecideDeps): Home {
  const namespace = deps.namespace.controlNamespace;
  return {
    namespace,
    registryStore: deps.registryStore,
    dataset: () => deps.registryStore.getBinding(namespace).dataset,
    kinds: ['NamespaceProposal']
  };
}

/** The proposal lock key its propose resolver takes for `row`'s name. */
function lockKeyOf(namespace: string, kind: Kind, row: Row): string {
  if (kind === 'TypeProposal') return proposalLockKey('type', namespace, String(row.typeName));
  if (kind === 'NamespaceProposal') return proposalLockKey('namespace', namespace, String(row.ns));
  return proposalLockKey('field', namespace, `${String(row.targetType)}.${String(row.fieldName)}`);
}

function notFound(home: Home, id: string): ResolverFrameError {
  return new ResolverFrameError('not_found', `no ${home.kinds.join(' or ')} with id '${id}'`, {
    field: 'id'
  });
}

/**
 * Runs `act` on the proposal row `args.params.id` names in `home`, found as
 * each of its kinds in turn, locked, and read again under its proposal lock;
 * `act` gets the args with the dataset it was read from.
 *
 * @throws ProposalError `invalid_params` when `id` is not a UUID string
 * @throws ResolverFrameError `not_found` when no live row of `home` has it
 */
async function withProposal(
  home: Home,
  args: ResolverArgs,
  act: (kind: Kind, row: Row, held: Held) => Promise<Row>
): Promise<Row> {
  const id = args.params?.id;
  if (typeof id !== 'string' || !UUID.test(id)) {
    throw new ProposalError('invalid_params', "'id' must be the proposal's UUID", { param: 'id' });
  }
  const dataset = args.dataset ?? home.dataset();
  for (const kind of home.kinds) {
    const found = await lockedRow(kind, id, dataset);
    if (found === null) continue;
    return withProposalLock(dataset, lockKeyOf(home.namespace, kind, found), async () => {
      const row = (await dataset.read(kind, { id: found.id, includeDeleted: false })).rows[0];
      if (row === undefined) throw notFound(home, id);
      return act(kind, row, { ...args, dataset });
    });
  }
  throw notFound(home, id);
}

/**
 * @throws ProposalError `not_awaiting` unless `row` is awaiting, not archived
 *   and not superseded by code: an archived or code-superseded row is closed,
 *   as boot replay and peers never apply it
 */
function assertAwaiting(kind: Kind, row: Row): void {
  if (row.status === 'awaiting' && row.archived === false && row.supersededByCode === false) return;
  const state =
    row.archived === true
      ? 'archived'
      : row.supersededByCode === true
        ? 'superseded by code'
        : `status ${typeof row.status === 'string' ? row.status : 'none'}`;
  throw new ProposalError(
    'not_awaiting',
    `${kind} ${String(row.id)} is not awaiting a decision (${state})`,
    { id: row.id, status: row.status ?? null }
  );
}

/** `params.reason`: a string, or undefined when absent. @throws ProposalError `invalid_params` */
function reasonOf(args: ResolverArgs): string | undefined {
  const reason = args.params?.reason;
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    throw new ProposalError('invalid_params', "'reason' must be a string", { param: 'reason' });
  }
  return reason ?? undefined;
}

/** The signed caller, now, and `reason`. */
function decisionOf(ctx: RequestContext, reason: string | undefined): Decision {
  return {
    decidedBy: resolveIdentity(ctx).id,
    decidedAt: new Date(),
    decisionReason: reason ?? null
  };
}

/** Writes `patch` onto `row` as the plugin's own update, past the update policy; the row as stored. */
async function closeRow(
  home: Home,
  ctx: RequestContext,
  held: Held,
  kind: Kind,
  row: Row,
  patch: Record<string, unknown>
): Promise<Row> {
  const registry = home.registryStore.getBinding(home.namespace).registry;
  await writeInTx(registry, ctx, held, `update${kind}`, { id: row.id, ...patch }, true, true);
  const stored = (await held.dataset.read(kind, { id: row.id })).rows[0];
  if (stored === undefined) throw new Error(`${kind} row ${String(row.id)} not found after update`);
  return stored;
}

/** @throws ProposalError `self_approval` when the caller's key proposed `row`, whatever it holds */
function assertNotProposer(ctx: RequestContext, row: Row): void {
  if (resolveIdentity(ctx).id === row.proposedBy) {
    throw new ProposalError(
      'self_approval',
      'a proposal cannot be approved by the key that proposed it',
      { id: row.id }
    );
  }
}

/**
 * `approve_proposal { id, reason? }`: refuses a row that is not awaiting, and
 * a caller whose key proposed it, whatever that key holds; re-runs the checks
 * that are about the world; then applies the row, stamping the decision. A
 * field's value-map rewrite runs here, in the approver's transaction.
 */
export function makeApproveProposalResolver(deps: DecideDeps): RegistryEntryResolver {
  return async (ctx, args) => {
    const reason = reasonOf(args);
    return withProposal(homeOf(deps), args, async (kind, row, held) => {
      assertAwaiting(kind, row);
      assertNotProposer(ctx, row);
      if (kind === 'TypeProposal') {
        assertTypeStillApplies(deps.type, row);
        return applyTypeRow(deps.type, ctx, held, row, decisionOf(ctx, reason));
      }
      assertFieldStillApplies(deps.field, row);
      return applyFieldRow(deps.field, ctx, held, row, decisionOf(ctx, reason));
    });
  };
}

/**
 * `reject_proposal { id, reason }` in `home`, once `authorise` passes, before
 * any lock: the row ends `rejected`, frees its name, and stays for the record.
 */
function rejectIn(
  home: Home,
  authorise: (ctx: RequestContext, args: ResolverArgs) => void = () => {}
): RegistryEntryResolver {
  return async (ctx, args) => {
    authorise(ctx, args);
    const reason = reasonOf(args);
    if (reason === undefined || reason.trim() === '') {
      throw new ProposalError('reason_required', 'a rejection needs a reason', { param: 'reason' });
    }
    return withProposal(home, args, async (kind, row, held) => {
      assertAwaiting(kind, row);
      return closeRow(home, ctx, held, kind, row, {
        status: 'rejected',
        ...decisionOf(ctx, reason)
      });
    });
  };
}

/**
 * `withdraw_proposal { id }` in `home`: by the proposer's key only; the row
 * ends `withdrawn` and frees its name.
 */
function withdrawIn(home: Home): RegistryEntryResolver {
  return async (ctx, args) =>
    withProposal(home, args, async (kind, row, held) => {
      if (resolveIdentity(ctx).id !== row.proposedBy) {
        throw new ProposalError(
          'not_proposer',
          'only the key that proposed it can withdraw a proposal',
          {
            id: row.id
          }
        );
      }
      assertAwaiting(kind, row);
      return closeRow(home, ctx, held, kind, row, { status: 'withdrawn' });
    });
}

/** `reject_proposal { id, reason }`: the row ends `rejected`, frees its name, and stays for the record. */
export function makeRejectProposalResolver(deps: DecideDeps): RegistryEntryResolver {
  return rejectIn(homeOf(deps));
}

/** `withdraw_proposal { id }`: by the proposer's key only; the row ends `withdrawn` and frees its name. */
export function makeWithdrawProposalResolver(deps: DecideDeps): RegistryEntryResolver {
  return withdrawIn(homeOf(deps));
}

/**
 * The control plane's approve and reject carry no registry policy: the
 * resolver checks the approve capability itself, where the change lands. For
 * a NamespaceProposal that is the control plane, as for proposing one, so
 * the check needs no row and runs before any lock.
 *
 * @throws ResolverFrameError `policy_denied` when the caller does not hold it there
 */
function approveCapabilityCheck(
  deps: ControlDecideDeps
): (ctx: RequestContext, args: ResolverArgs) => void {
  return (ctx, args) => {
    const capability = deps.registryStore.gate.approveCapability;
    const ns = deps.namespace.controlNamespace;
    const decision = makeProposePolicy(capability)({ ...ctx, namespace: ns }, args);
    if (!decision.allow) {
      throw new ResolverFrameError(
        'policy_denied',
        `deciding a namespace proposal needs '${capability}' in '${ns}': ${decision.reason ?? 'policy denied'}`,
        { required: `${ns}:${capability}` }
      );
    }
  };
}

/**
 * `_system_proposals/approve_proposal { id, reason? }` on a NamespaceProposal:
 * as `approve_proposal` in a namespace, once the approve capability check
 * passes, before any lock. Approval installs the namespace gated from birth.
 */
export function makeControlApproveResolver(deps: ControlDecideDeps): RegistryEntryResolver {
  const authorise = approveCapabilityCheck(deps);
  return async (ctx, args) => {
    authorise(ctx, args);
    const reason = reasonOf(args);
    return withProposal(controlHome(deps), args, async (kind, row, held) => {
      assertAwaiting(kind, row);
      assertNotProposer(ctx, row);
      await assertNamespaceStillApplies(deps.namespace, held, row);
      return applyNamespaceRow(deps.namespace, ctx, held, row, decisionOf(ctx, reason));
    });
  };
}

/**
 * `_system_proposals/reject_proposal { id, reason }` on a NamespaceProposal,
 * once the approve capability check passes.
 */
export function makeControlRejectResolver(deps: ControlDecideDeps): RegistryEntryResolver {
  return rejectIn(controlHome(deps), approveCapabilityCheck(deps));
}

/**
 * `_system_proposals/withdraw_proposal { id }` on a NamespaceProposal; the
 * propose policy guards it.
 */
export function makeControlWithdrawResolver(deps: ControlDecideDeps): RegistryEntryResolver {
  return withdrawIn(controlHome(deps));
}
