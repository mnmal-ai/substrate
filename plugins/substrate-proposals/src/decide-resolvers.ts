/**
 * `approve_proposal`, `reject_proposal` and `withdraw_proposal` for the
 * TypeProposal and FieldProposal rows of one namespace, and on the control
 * plane for NamespaceProposal rows and coined words (ActionProposal rows),
 * which are approved once earned, withdrawn by their proposer while they
 * wait, and otherwise only vetoed by an archive.
 *
 * Each takes the row's UUID (a short id is per type, so it could name either
 * kind), finds the row in this namespace's dataset only, locks it, takes the
 * proposal lock its propose resolver takes, and reads the row again under
 * that lock, so two decisions on one row, or a decision and a propose of the
 * same name, run one after the other. Only an `awaiting` row is decided; a
 * word only once it has earned promotion (approve), or while it is pending
 * or earned (withdraw).
 * Every write that sets a decision field is the plugin's own (trusted).
 */

import { resolveIdentity } from '@mnmal-ai/substrate-sdk';
import {
  checkIdentityGrant,
  type Dataset,
  grantRefusal,
  type Policy,
  type RegistryEntryResolver,
  type RequestContext,
  type ResolverArgs,
  ResolverFrameError,
  type Row
} from '@mnmal-ai/substrate-types';
import { ACTIONS_CHANNEL, isPrivate, type ProposalActionLayer } from './action-layer.js';
import { makeProposePolicy } from './capability.js';
import { notifyAfterCommit, writeInTx } from './engine-write.js';
import { ProposalError } from './errors.js';
import { assertReasonText } from './field-spec-json.js';
import { proposalLockKey, withProposalLock } from './proposal-lock.js';
import { checkStoredWord } from './propose-action-resolver.js';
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
  /** The plugin's clock, which every decision time comes from. */
  now: () => Date;
}

/** The control plane's decide resolvers; `layer` is the coined-word layer, built at start. */
export interface ControlDecideDeps {
  namespace: ProposeNamespaceResolverDeps;
  registryStore: RegistryStore;
  layer: () => ProposalActionLayer | undefined;
  /** The plugin's clock, which every decision time comes from, as a word's other times do. */
  now: () => Date;
  /** The propose policy, which withdrawing a NamespaceProposal needs on the control plane. */
  proposePolicy: Policy;
}

type Kind = 'TypeProposal' | 'FieldProposal' | 'NamespaceProposal' | 'ActionProposal';
/** A decision's args, with the dataset the row was read from. */
type Held = ResolverArgs & { dataset: Dataset };

/** Where a decision finds its rows: the namespace holding them, its dataset, their kinds, and the clock. */
interface Home {
  namespace: string;
  registryStore: RegistryStore;
  dataset: () => Dataset;
  kinds: readonly Kind[];
  now: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function homeOf(deps: DecideDeps): Home {
  return {
    namespace: deps.namespace,
    registryStore: deps.registryStore,
    dataset: () => deps.type.dataset,
    kinds: ['TypeProposal', 'FieldProposal'],
    now: deps.now
  };
}

function controlHome(
  deps: ControlDecideDeps,
  kinds: readonly Kind[] = ['NamespaceProposal', 'ActionProposal']
): Home {
  const namespace = deps.namespace.controlNamespace;
  return {
    namespace,
    registryStore: deps.registryStore,
    dataset: () => deps.registryStore.getBinding(namespace).dataset,
    kinds,
    now: deps.now
  };
}

/**
 * The proposal lock key its propose resolver takes for `row`'s name. For a
 * word it is the type's action lock a promotion takes, under which approval
 * checks the published cap; a define of the word's name waits on the row lock.
 */
function lockKeyOf(namespace: string, kind: Kind, row: Row): string {
  if (kind === 'TypeProposal') return proposalLockKey('type', namespace, String(row.typeName));
  if (kind === 'NamespaceProposal') return proposalLockKey('namespace', namespace, String(row.ns));
  if (kind === 'ActionProposal') {
    return proposalLockKey('action', String(row.targetNamespace), String(row.targetType));
  }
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

/**
 * @throws ProposalError `invalid_params` for a coined word: saying no to one is
 *   an archive by the drop capability in its namespace, the veto
 */
function assertNotWord(kind: Kind, row: Row): void {
  if (kind !== 'ActionProposal') return;
  throw new ProposalError(
    'invalid_params',
    `ActionProposal ${String(row.id)} is a coined word, which is not rejected: an archive of its record by a holder of the drop capability in '${String(row.targetNamespace)}' vetoes it`,
    { id: row.id }
  );
}

/** `params.reason`: a string, or undefined when absent. @throws ProposalError `invalid_params` */
function reasonOf(args: ResolverArgs): string | undefined {
  const reason = args.params?.reason;
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    throw new ProposalError('invalid_params', "'reason' must be a string", { param: 'reason' });
  }
  if (typeof reason === 'string') assertReasonText('reason', reason);
  return reason ?? undefined;
}

/** The signed caller, the time `at`, and `reason`. */
function decisionOf(ctx: RequestContext, reason: string | undefined, at: Date): Decision {
  return { decidedBy: resolveIdentity(ctx).id, decidedAt: at, decisionReason: reason ?? null };
}

/** Who withdrew a proposal and when: the signed caller, its proposer, by the plugin's clock. */
function withdrawalOf(ctx: RequestContext, home: Home): { decidedBy: string; decidedAt: Date } {
  return { decidedBy: resolveIdentity(ctx).id, decidedAt: home.now() };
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
        return applyTypeRow(deps.type, ctx, held, row, decisionOf(ctx, reason, deps.now()));
      }
      assertFieldStillApplies(deps.field, row);
      return applyFieldRow(deps.field, ctx, held, row, decisionOf(ctx, reason, deps.now()));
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
      assertNotWord(kind, row);
      assertAwaiting(kind, row);
      return closeRow(home, ctx, held, kind, row, {
        status: 'rejected',
        ...decisionOf(ctx, reason, home.now())
      });
    });
  };
}

/**
 * `withdraw_proposal { id }` in `home`: by the proposer's key only; the row
 * ends `withdrawn`, stamped with who withdrew it and when, and frees its
 * name. A coined word goes to `withdrawWord`.
 */
function withdrawIn(
  home: Home,
  withdrawWord?: (ctx: RequestContext, held: Held, row: Row) => Promise<Row>
): RegistryEntryResolver {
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
      if (kind === 'ActionProposal' && withdrawWord !== undefined) {
        return withdrawWord(ctx, held, row);
      }
      assertAwaiting(kind, row);
      return closeRow(home, ctx, held, kind, row, {
        status: 'withdrawn',
        ...withdrawalOf(ctx, home)
      });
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
 * the check needs no row and runs before any lock; for a word it is the
 * word's namespace, read before any lock.
 *
 * @returns the `policy_denied` refusal when the caller does not hold it in `ns`, else undefined
 */
function approveDenial(
  deps: ControlDecideDeps,
  ctx: RequestContext,
  args: ResolverArgs,
  ns: string,
  what: string
): ResolverFrameError | undefined {
  const capability = deps.registryStore.gate.approveCapability;
  const decision = makeProposePolicy(capability)({ ...ctx, namespace: ns }, args);
  if (decision.allow) return undefined;
  return new ResolverFrameError(
    'policy_denied',
    `${what} needs '${capability}' in '${ns}': ${decision.reason ?? 'policy denied'}`,
    { required: `${ns}:${capability}` }
  );
}

/** {@link approveDenial} on the control plane, for a NamespaceProposal. */
function controlDenial(
  deps: ControlDecideDeps,
  ctx: RequestContext,
  args: ResolverArgs
): ResolverFrameError | undefined {
  const ns = deps.namespace.controlNamespace;
  return approveDenial(deps, ctx, args, ns, 'deciding a namespace proposal');
}

/**
 * The coined word `args.params.id` names, read without a lock, or undefined
 * when it is not a UUID or names no word. A word's namespace never changes
 * once written, so the approve capability is checked against it before any
 * lock is taken.
 */
async function wordOf(deps: ControlDecideDeps, args: ResolverArgs): Promise<Row | undefined> {
  const id = args.params?.id;
  if (typeof id !== 'string' || !UUID.test(id)) return undefined;
  const dataset =
    args.dataset ?? deps.registryStore.getBinding(deps.namespace.controlNamespace).dataset;
  return (await dataset.read('ActionProposal', { id, includeDeleted: false })).rows[0];
}

/**
 * Publishes the earned word `row`, held with its type's action lock, once the
 * caller is not its coiner and the word still passes the checks it passed
 * when coined, against its type as it is now; the caller's approve capability
 * in the word's namespace was checked before the locks. A refusal leaves the
 * word earned. Once the caller's transaction commits the word joins this
 * engine's layer and peers are told.
 *
 * @throws ProposalError `self_approval`, `not_awaiting`, `pending_cap`, or
 *   what `propose_action` refuses a word with (`unknown_type`, `action_taken`, `invalid_params`)
 */
async function approveWord(
  deps: ControlDecideDeps,
  ctx: RequestContext,
  held: Held,
  row: Row
): Promise<Row> {
  assertNotProposer(ctx, row);
  const layer = deps.layer();
  const engine = deps.registryStore.getBinding(deps.namespace.controlNamespace).engine;
  if (layer === undefined || engine === undefined) {
    throw new ProposalError(
      'engine_not_wired',
      'approve_proposal runs once the plugin has started'
    );
  }
  // A word that is not earned is refused `not_awaiting` by the layer, whatever its type.
  if (row.status === 'earned' && row.archived !== true) {
    checkStoredWord(deps.registryStore, engine, row);
  }
  const decision = decisionOf(ctx, undefined, deps.now());
  const approved = await layer.approve(row.id, decision, held.dataset);
  await notifyAfterCommit(held, async () => {
    layer.apply(approved);
    await deps.namespace.pubsub.notify(ACTIONS_CHANNEL, String(approved.id));
  });
  return approved;
}

/**
 * `_system_proposals/approve_proposal { id, reason? }`: on a NamespaceProposal
 * as `approve_proposal` in a namespace, the approve capability checked on the
 * control plane before any lock; approval installs the namespace gated from
 * birth. On an earned word, `{ id }` only, it publishes the word, the approve
 * capability checked in the word's namespace before any lock.
 */
export function makeControlApproveResolver(deps: ControlDecideDeps): RegistryEntryResolver {
  return async (ctx, args) => {
    const word = await wordOf(deps, args);
    const denied =
      word === undefined
        ? controlDenial(deps, ctx, args)
        : approveDenial(deps, ctx, args, String(word.targetNamespace), 'approving a word');
    if (denied !== undefined) throw denied;
    const reason = reasonOf(args);
    if (word !== undefined && reason !== undefined) {
      throw new ProposalError(
        'invalid_params',
        "a coined word's approval takes no reason: its record keeps none",
        { param: 'reason' }
      );
    }
    const kinds: readonly Kind[] = word === undefined ? ['NamespaceProposal'] : ['ActionProposal'];
    return withProposal(controlHome(deps, kinds), args, async (kind, row, held) => {
      if (kind === 'ActionProposal') return approveWord(deps, ctx, held, row);
      assertAwaiting(kind, row);
      assertNotProposer(ctx, row);
      await assertNamespaceStillApplies(deps.namespace, held, row);
      const decision = decisionOf(ctx, reason, deps.now());
      return applyNamespaceRow(deps.namespace, ctx, held, row, decision);
    });
  };
}

/**
 * `_system_proposals/reject_proposal { id, reason }` on a NamespaceProposal,
 * once the approve capability check on the control plane passes. A word is
 * refused `invalid_params`: the veto is an archive.
 */
export function makeControlRejectResolver(deps: ControlDecideDeps): RegistryEntryResolver {
  return rejectIn(controlHome(deps), (ctx, args) => {
    const denied = controlDenial(deps, ctx, args);
    if (denied !== undefined) throw denied;
  });
}

/**
 * Takes back the pending or earned word `row`, held with its type's action
 * lock, for the proposer who coined it: the record ends `withdrawn` and
 * archived, its name free for anyone to coin again as a new record. Once the
 * caller's transaction commits the word leaves this engine's layer and peers
 * are told.
 *
 * @throws ProposalError `not_awaiting` when the word is promoted or closed
 */
async function withdrawWord(
  deps: ControlDecideDeps,
  home: Home,
  ctx: RequestContext,
  held: Held,
  row: Row
): Promise<Row> {
  const layer = deps.layer();
  if (layer === undefined) {
    throw new ProposalError(
      'engine_not_wired',
      'withdraw_proposal runs once the plugin has started'
    );
  }
  if (!isPrivate(row.status) || row.archived === true) {
    const state = row.archived === true ? 'archived' : `status ${String(row.status)}`;
    throw new ProposalError(
      'not_awaiting',
      `ActionProposal ${String(row.id)} is not pending or earned, so it cannot be withdrawn (${state}); a shared word is retired by an archive`,
      { id: row.id, status: row.status ?? null }
    );
  }
  const withdrawn = await closeRow(home, ctx, held, 'ActionProposal', row, {
    status: 'withdrawn',
    archived: true,
    ...withdrawalOf(ctx, home)
  });
  await notifyAfterCommit(held, async () => {
    layer.apply(withdrawn);
    await deps.namespace.pubsub.notify(ACTIONS_CHANNEL, String(withdrawn.id));
  });
  return withdrawn;
}

/**
 * What coining a word in `ns` needs, so what withdrawing one needs: `mutate`
 * there, as `propose_action` checks (`mutate` on the control plane is the
 * engine's own check of the frame).
 *
 * @returns the `policy_denied` refusal when the caller does not hold it, else undefined
 */
function coinDenial(ctx: RequestContext, ns: string): ResolverFrameError | undefined {
  const gate = checkIdentityGrant(ctx.identity, ns, 'mutate');
  if (gate.ok) return undefined;
  return new ResolverFrameError(
    'policy_denied',
    `withdrawing a word needs what coining one does: ${grantRefusal(ns, gate)}`,
    { required: `${ns}:mutate` }
  );
}

/**
 * `_system_proposals/withdraw_proposal { id }` on a NamespaceProposal, or on a
 * pending or earned word by the key that coined it. It carries no registry
 * policy; before any lock, a word needs what coining it needs (read without a
 * lock: its namespace never changes), and any other id the propose policy,
 * refused as that policy refuses.
 */
export function makeControlWithdrawResolver(deps: ControlDecideDeps): RegistryEntryResolver {
  return async (ctx, args) => {
    // A request with no identity is refused before any lock, as propose_action refuses it.
    resolveIdentity(ctx);
    const word = await wordOf(deps, args);
    if (word !== undefined) {
      const denied = coinDenial(ctx, String(word.targetNamespace));
      if (denied !== undefined) throw denied;
    } else {
      const namespace = deps.namespace.controlNamespace;
      const decision = deps.proposePolicy({ ...ctx, namespace }, args);
      if (!decision.allow) {
        throw new ResolverFrameError('policy_denied', decision.reason ?? 'policy denied');
      }
    }
    const home = controlHome(deps, word === undefined ? ['NamespaceProposal'] : ['ActionProposal']);
    return withdrawIn(home, (c, held, row) => withdrawWord(deps, home, c, held, row))(ctx, args);
  };
}
