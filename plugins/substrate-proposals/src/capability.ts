/**
 * Substrate.propose capability policy helper.
 */

import { requireCapability } from '@mnmal-ai/substrate-policy';
import { resolveIdentity } from '@mnmal-ai/substrate-sdk';
import {
  BatchElementError,
  CLIENT_SUPPLIED_SERVER_FIELD,
  checkIdentityGrant,
  type Dataset,
  type Id,
  type Policy,
  type Registry,
  type RegistryEntryResolver,
  type RequestContext,
  type ResolverArgs,
  ResolverFrameError
} from '@mnmal-ai/substrate-types';
import { ProposalError } from './errors.js';
import { liveStatus } from './gate.js';
import { proposalLockKey, withProposalLock } from './proposal-lock.js';
import type { RegistryStore } from './registry-store.js';
import { isLiveProposal, lockedInIdOrder, lockedRow } from './row-lock.js';

export const DEFAULT_PROPOSE_CAPABILITY = 'substrate.propose';
/** Changes a type's indexes or natural order (`propose_index`); separate from proposing schema. */
export const DEFAULT_INDEX_CAPABILITY = 'substrate.index';
/** What `drop_type` / `drop_namespace` require in the target namespace (the compose default). */
export const DEFAULT_DROP_CAPABILITY = 'admin';

/**
 * Create a policy that requires the given capability to be present in the
 * request identity. Passing an empty string disables the gate entirely
 * (allow-all) — intended for dev / smoke-test deployments where JWT auth
 * isn't configured and every request would otherwise have no identity.
 * Production deployments should always supply a real capability name.
 */
export function makeProposePolicy(capability: string = DEFAULT_PROPOSE_CAPABILITY): Policy {
  if (capability === '') {
    return () => ({ allow: true });
  }
  return requireCapability(capability);
}

/** TypeProposal fields boot replays as indexes and natural order. */
const INDEX_FIELDS = ['indexesJson', 'orderedByJson'] as const;

/**
 * Writes to the proposal record types need the propose capability: boot
 * replays every row marked applied, so a row written directly would become
 * live schema. A write that names a type's indexes or natural order (null, which clears
 * them, included) also needs
 * the index capability, which `propose_index` is gated by. Reads stay open to
 * anyone the namespace grant admits.
 */
export function proposeToWrite(
  capability: string = DEFAULT_PROPOSE_CAPABILITY,
  indexCapability: string = DEFAULT_INDEX_CAPABILITY
): Policy {
  const gate = makeProposePolicy(capability);
  const indexGate = makeProposePolicy(indexCapability);
  return (ctx, args) => {
    if (ctx.operation !== 'mutate') return { allow: true };
    const decision = gate(ctx, args);
    const params = args.params ?? {};
    if (!decision.allow || !INDEX_FIELDS.some((f) => f in params)) return decision;
    return indexGate(ctx, args);
  };
}

/**
 * `propose_index`'s gate: the index capability in the namespace whose indexes
 * the call changes (`params.namespace`), else in the frame's namespace.
 */
export function makeIndexPolicy(capability: string = DEFAULT_INDEX_CAPABILITY): Policy {
  const gate = makeProposePolicy(capability);
  return (ctx, args) => {
    const target = args.params?.namespace;
    return gate(typeof target === 'string' ? { ...ctx, namespace: target } : ctx, args);
  };
}

/** Whether `typeName` has rows, archived and tombstoned ones included (purged ones are gone). */
async function typeHasRows(dataset: Dataset, typeName: string): Promise<boolean> {
  return (await dataset.read(typeName, { includeDeleted: true, limit: 1 })).rows.length > 0;
}

/** Why a type's stored rows cannot be checked while another transaction writes it. */
const busy = (typeName: string): string => `'${typeName}' is being written; retry`;

/**
 * Whether `typeName` has rows, as {@link typeHasRows}, with the answer held
 * until the caller's transaction ends, so a row committed concurrently cannot
 * slip past a check that it has none: `hasRowsLocked` makes a write adding one
 * wait, and a dataset that runs transactions one at a time admits none.
 *
 * @throws ResolverFrameError `policy_denied` when the dataset can do neither,
 *   or another transaction holds the type
 */
export async function typeHasRowsHeld(dataset: Dataset, typeName: string): Promise<boolean> {
  if (dataset.hasRowsLocked !== undefined) {
    const has = await dataset.hasRowsLocked(typeName);
    if (has === undefined) {
      throw new ResolverFrameError(
        'policy_denied',
        `cannot check for stored rows now: ${busy(typeName)}`
      );
    }
    return has;
  }
  if (dataset.serialTransactions !== true) {
    throw new ResolverFrameError(
      'policy_denied',
      `cannot hold '${typeName}' still to check it for stored rows: the store neither locks a type's rows nor runs one transaction at a time`
    );
  }
  return typeHasRows(dataset, typeName);
}

/**
 * TypeProposal and FieldProposal fields boot replay never reads, and no write
 * of which changes stored data: an update that touches only these leaves the
 * replayed type or field as it was. Anything else, a field added later
 * included, is checked. A gated namespace lets no client change them either
 * ({@link gateDirectWrites}).
 */
export const BENIGN_PROPOSAL_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'proposedReason',
  'proposedAt',
  'resultingSchemaVersion'
]);

/**
 * A proposal record's `proposedBy` is the signed caller, never a param, as
 * the propose resolvers write it: a create of each of `types` stores the
 * caller's id whatever its params say, and an update that sets it is refused
 * as a server-controlled field, single or in a mutate array.
 *
 * @throws ResolverFrameError `client_supplied_server_field` from an update that sets it
 */
export function stampProposedBy(registry: Registry, types: readonly string[]): void {
  wrapProposalWrites(registry, types, (ctx, args, isCreate) => {
    const params = args.params ?? {};
    if (isCreate) {
      return { ...args, params: { ...params, proposedBy: resolveIdentity(ctx).id } };
    }
    if (params.proposedBy !== undefined) {
      throw new ResolverFrameError(
        CLIENT_SUPPLIED_SERVER_FIELD,
        "Cannot supply server-controlled field 'proposedBy' on update",
        { field: 'proposedBy', phase: 'update' }
      );
    }
    return args;
  });
}

/**
 * Replaces each `create<Type>` and `update<Type>` entry of `types` so that
 * `transform` runs on the args of the single resolver and of every element of
 * a mutate array; a throw from an array element is reported against its index.
 */
function wrapProposalWrites(
  registry: Registry,
  types: readonly string[],
  transform: (ctx: RequestContext, args: ResolverArgs, isCreate: boolean) => ResolverArgs
): void {
  for (const type of types) {
    for (const key of [`create${type}`, `update${type}`]) {
      const entry = registry.get(key);
      if (entry === undefined) continue;
      const { resolver, batch } = entry;
      const isCreate = key.startsWith('create');
      registry.replace(key, {
        ...entry,
        resolver: (ctx, args) => resolver(ctx, transform(ctx, args, isCreate)),
        ...(batch === undefined
          ? {}
          : {
              batch: (ctx, list) =>
                batch(
                  ctx,
                  list.map((args, i) => {
                    try {
                      return transform(ctx, args, isCreate);
                    } catch (err) {
                      throw new BatchElementError(i, err);
                    }
                  })
                )
            })
      });
    }
  }
}

/** Fields the server sets on a proposal record; no client write names them. */
export const DECISION_FIELDS = [
  'status',
  'decidedBy',
  'decidedAt',
  'decisionReason',
  'gated'
] as const;

/**
 * A create or update of each of `types` that names a decision field is refused
 * `client_supplied_server_field`, single or in a mutate array, unless the write
 * carries TRUSTED_WRITE.
 */
export function guardDecisionFields(registry: Registry, types: readonly string[]): void {
  wrapProposalWrites(registry, types, (_ctx, args) => {
    if ((args as { [TRUSTED_WRITE]?: true })[TRUSTED_WRITE] === true) return args;
    const params = args.params ?? {};
    for (const field of DECISION_FIELDS) {
      if (params[field] === undefined) continue;
      throw new ResolverFrameError(
        CLIENT_SUPPLIED_SERVER_FIELD,
        `Cannot supply server-controlled field '${field}'`,
        { field }
      );
    }
    return args;
  });
}

/** Records held one by one, whatever `isGated` says (see {@link gateDirectWrites}). */
export interface HeldRecords {
  /** Opens a refusal while `isGated` holds every write, in place of "namespace '<ns>' is gated". */
  because: string;
  /** Opens a refusal for a stored row held on its own; undefined when it is not held. */
  row: (row: Record<string, unknown>) => string | undefined;
}

/**
 * In a gated namespace (`isGated(namespace)`, asked on each call), for every
 * caller: a direct create of each of `types` is refused, and an update is
 * allowed only when it archives the row and nothing else; the fields an
 * ungated namespace lets a client change ({@link BENIGN_PROPOSAL_FIELDS}) are
 * refused too, so the record keeps who proposed, when and why. Archiving or
 * deleting a row with any other status (awaiting, rejected, withdrawn) needs
 * `dropCapability` in the namespace. Everything else is refused
 * 'gated_direct_write'. A write let through goes on to the gates this one
 * wraps, so archiving or deleting an applied row stays theirs. The decision
 * is made on the stored row, found as the write finds it, locked until the
 * write's transaction ends, and written by its stored id; a row that cannot
 * be loaded is refused. A mutate array runs per element, an array of updates
 * or deletes first locking every row it names in id order. A write carrying
 * TRUSTED_WRITE passes, and an ungated namespace is left as it was.
 *
 * Given `held`, every update and delete loads its stored row, and a row
 * `held.row` names is held by the same rules whatever `isGated` says, and is
 * never deleted; arrays then always run per element.
 */
export function gateDirectWrites(
  registry: Registry,
  namespace: string,
  isGated: (ns: string) => boolean | Promise<boolean>,
  types: readonly string[],
  dropCapability: string = DEFAULT_DROP_CAPABILITY,
  held?: HeldRecords
): void {
  const drop = makeProposePolicy(dropCapability);
  const because = held?.because ?? `namespace '${namespace}' is gated`;
  for (const type of types) {
    for (const op of ['create', 'update', 'delete'] as const) {
      const key = `${op}${type}`;
      const entry = registry.get(key);
      if (entry === undefined) continue;
      const { batch, resolver, ...rest } = entry;
      const refuse = (opening: string, why: string): ProposalError =>
        new ProposalError('gated_direct_write', `${key}: ${opening}; ${why}`, { namespace, type });
      const guard: RegistryEntryResolver = async (ctx, args) => {
        if ((args as { [TRUSTED_WRITE]?: true })[TRUSTED_WRITE] === true) {
          return resolver(ctx, args);
        }
        const gated = await isGated(namespace);
        if (!gated && (held === undefined || op === 'create')) return resolver(ctx, args);
        if (op === 'create') {
          throw refuse(because, `a ${type} row comes to exist only through its propose mutation`);
        }
        const params = Object.fromEntries(
          Object.entries(args.params ?? {}).filter(([, v]) => v !== undefined)
        );
        const row = await lockedRow(type, params.id, args.dataset);
        const own = row === null ? undefined : held?.row(row);
        if (!gated && own === undefined) return resolver(ctx, args);
        const opening = own ?? because;
        if (row === null) {
          throw refuse(opening, 'the row this write names cannot be loaded to check it');
        }
        if (own !== undefined && op === 'delete') {
          throw refuse(opening, 'no client deletes it');
        }
        const changes = Object.keys(params).filter((k) => k !== 'id');
        const removes = op === 'delete' || (changes.length === 1 && params.archived === true);
        if (removes) {
          if (!liveStatus(row) && !drop(ctx, args).allow) {
            throw refuse(
              opening,
              `removing a proposal whose status is '${String(row.status)}' needs '${dropCapability}'; its proposer withdraws an awaiting one with withdraw_proposal`
            );
          }
        } else {
          throw refuse(
            opening,
            'a direct update may only archive a proposal, so its record keeps who proposed it, when and why; approve_proposal is the only way a proposal becomes live'
          );
        }
        return resolver(ctx, { ...args, params: { ...args.params, id: row.id } });
      };
      const locked = lockedInIdOrder(type, guard);
      registry.replace(key, {
        ...rest,
        resolver: guard,
        // A create names no stored row to lock, and runs per element.
        ...(op === 'create'
          ? {}
          : {
              batch: async (ctx, list) =>
                held !== undefined || (await isGated(namespace)) || batch === undefined
                  ? locked(ctx, list)
                  : batch(ctx, list)
            })
      });
    }
  }
}

/**
 * The refusal for a caller who cannot read `ns`, or undefined for one who
 * can: whether a namespace holds rows is told only to its readers.
 */
function unread(ctx: RequestContext, ns: string, dropCapability: string): string | undefined {
  return checkIdentityGrant(ctx.identity, ns, 'query').ok
    ? undefined
    : `needs '${dropCapability}', or read in '${ns}' to show that no stored rows are affected`;
}

/**
 * Why `typeName` is already defined, or undefined when it is free: it has
 * stored rows, or another live (applied, not archived) proposal defines it.
 * A second live definition would make boot replay choose between them.
 */
async function defined(
  dataset: Dataset,
  typeName: string,
  exceptId?: Id
): Promise<string | undefined> {
  if (await typeHasRowsHeld(dataset, typeName)) return 'has stored rows';
  const live = await dataset.read('TypeProposal', {
    where: {
      AND: [{ typeName: { eq: typeName } }, { applied: { eq: true } }, { archived: { eq: false } }]
    },
    limit: 2
  });
  return live.rows.some((r) => r.id !== exceptId) ? 'already has an applied proposal' : undefined;
}

/**
 * Marks a write the plugin makes on its own behalf after it has authorised the
 * whole operation (propose_type's step 5, propose_field's and
 * propose_namespace's writes). A symbol, so no wire frame can set it.
 */
export const TRUSTED_WRITE: unique symbol = Symbol('substrate-proposals.trustedWrite');

/**
 * Deleting a TypeProposal, or any update that changes what boot replays
 * (archiving, `applied`, renaming `typeName`, `fieldsJson`, ...), drops or
 * redefines its type at the next boot. For a type with storage that needs the
 * drop capability, as `drop_type` does; a proposal for a type with no rows
 * stays the propose capability's alone (#1792, #1954). Storage is checked
 * under the proposal's stored `typeName`, read before the write, so a rename
 * cannot point the check at an empty name. An update that leaves the proposal
 * live (a rename's target, or a return to live) also needs it when the name it
 * leaves has stored rows or another live proposal. The proposal is found as
 * the write finds it (a raw id, then a short id), locked until the write's
 * transaction ends, and the write then reaches it by its stored id, so the
 * row checked is the row written. A removal whose proposal cannot be loaded
 * or locked is refused. A mutate array runs per element through the guard,
 * an array of updates or deletes first locking every row it names in id
 * order, and `updateMany` / `deleteMany` refuse once their single-row entry
 * is replaced. An empty capability drops the capability requirement. Whatever
 * the capability, a write that takes a live proposal's type away (a delete, an
 * update leaving it not live, a rename, or a rewrite of its fields or actions)
 * is refused while `chainsInto` names an action of another type whose `then`
 * targets one of its actions.
 */
export function gateTypeProposalRemoval(
  registry: Registry,
  dropCapability: string = DEFAULT_DROP_CAPABILITY,
  chainsInto: (typeName: string) => string[] = () => []
): void {
  const gate = makeProposePolicy(dropCapability);
  const removes: Record<string, (params: Record<string, unknown>) => boolean> = {
    deleteTypeProposal: () => true,
    updateTypeProposal: (params) => Object.keys(params).some((k) => !BENIGN_PROPOSAL_FIELDS.has(k)),
    // A fresh applied proposal for a stored name redefines that type at boot (#1956).
    createTypeProposal: (params) => params.applied === true
  };
  for (const [key, isRemoval] of Object.entries(removes)) {
    const entry = registry.get(key);
    if (entry === undefined) continue;
    const { batch: _batch, resolver, ...rest } = entry;
    const deny = (ctx: RequestContext, why: string): ResolverFrameError =>
      new ResolverFrameError('policy_denied', `${key}: ${why}`, {
        required: `${ctx.namespace}:${dropCapability}`
      });
    /**
     * Refuses taking away a type that other actions chain to; resolves `args`
     * naming the row it locked by its stored id, so the checks below read it.
     */
    const unchained = async (args: ResolverArgs): Promise<ResolverArgs> => {
      const params = args.params ?? {};
      const row = await lockedRow('TypeProposal', params.id, args.dataset);
      if (row === null) return args;
      const name = String(row.typeName);
      const after = { ...row, ...params };
      // A rewritten spec may drop an action a chain targets, or stop it fitting.
      const takesAway =
        key === 'deleteTypeProposal' ||
        !isLiveProposal(after) ||
        after.typeName !== row.typeName ||
        'actionsJson' in params ||
        'fieldsJson' in params;
      const from = isLiveProposal(row) && takesAway ? chainsInto(name) : [];
      if (from.length > 0) {
        throw new ProposalError(
          'action_chained',
          `'${name}' cannot be taken away while ${from.join(', ')} chain${from.length === 1 ? 's' : ''} to its actions`,
          { typeName: name, chainedFrom: from }
        );
      }
      return { ...args, params: { ...params, id: row.id } };
    };
    const guard: RegistryEntryResolver = async (ctx, given) => {
      const trusted = (given as { [TRUSTED_WRITE]?: true })[TRUSTED_WRITE] === true;
      const args =
        !trusted && isRemoval(given.params ?? {}) && key !== 'createTypeProposal'
          ? await unchained(given)
          : given;
      const params = args.params ?? {};
      if (!trusted && isRemoval(params) && !gate(ctx, args).allow) {
        const blind = unread(ctx, ctx.namespace, dropCapability);
        if (blind !== undefined) throw deny(ctx, blind);
        if (key === 'createTypeProposal') {
          // No stored row yet: the name it would apply is the one to check.
          const name = params.typeName;
          if (args.dataset === undefined) {
            throw deny(
              ctx,
              `cannot check '${String(name)}' for stored rows; needs '${dropCapability}'`
            );
          }
          const why = typeof name === 'string' ? await defined(args.dataset, name) : undefined;
          if (why !== undefined) {
            throw deny(
              ctx,
              `'${String(name)}' ${why}; an applied proposal for it redefines the type, which needs '${dropCapability}' as drop_type does`
            );
          }
          return resolver(ctx, args);
        }
        const { dataset } = args;
        const row = await lockedRow('TypeProposal', params.id, dataset);
        if (row === null || dataset === undefined) {
          throw deny(
            ctx,
            `cannot load the proposal to check its type for stored rows; needs '${dropCapability}'`
          );
        }
        const stored = row.typeName;
        if (typeof stored === 'string' && (await typeHasRowsHeld(dataset, stored))) {
          throw deny(
            ctx,
            `'${stored}' has stored rows; this change to its proposal drops or redefines the type, which needs '${dropCapability}' as drop_type does`
          );
        }
        // A proposal left live by this update (applied, not archived) must be the
        // only definition of its name, the stored one or a rename's target.
        const name = typeof params.typeName === 'string' ? params.typeName : stored;
        const live =
          (params.applied ?? row.applied) === true && (params.archived ?? row.archived) !== true;
        if (live && typeof name === 'string') {
          const why = await defined(dataset, name, row.id);
          if (why !== undefined) {
            throw deny(
              ctx,
              `'${name}' ${why}; this change makes a second live definition of it, which needs '${dropCapability}' as drop_type does`
            );
          }
        }
        return resolver(ctx, { ...args, params: { ...params, id: row.id } });
      }
      return resolver(ctx, args);
    };
    registry.replace(key, {
      ...rest,
      resolver: guard,
      // A create names no stored row to lock.
      ...(key === 'createTypeProposal' ? {} : { batch: lockedInIdOrder('TypeProposal', guard) })
    });
  }
}

/**
 * A FieldProposal write can drop, redefine, reorder or bring back a field at
 * the next boot, and a `valueMapJson` rewrites stored values. A create,
 * update or delete is let through when the plugin makes it for itself
 * ({@link TRUSTED_WRITE}), when every param is one boot replay never reads
 * (`BENIGN_PROPOSAL_FIELDS`; a delete never is), or when the writer holds the
 * drop capability, as `drop_type` needs. Otherwise it is refused when a type
 * it affects has stored rows: the type a live proposal it changes or deletes
 * targets (the field as it stands), and the type a proposal it leaves live,
 * or creates live, targets (the field as it will stand, after a retarget, a
 * rename or a return to live). A target that is not a string is refused as
 * unknowable. As for TypeProposal, an updated or deleted proposal is found as
 * the write finds it, locked until the write's transaction ends, and written
 * by its stored id; one that cannot be loaded or locked is refused; an array
 * of updates or deletes first locks every row it names in id order; and
 * `updateMany` / `deleteMany` refuse once their single-row entry is replaced.
 * Params whose value is undefined are left out first, as the update resolver
 * leaves them. An empty capability opts out.
 */
export function gateFieldProposalRemoval(
  registry: Registry,
  dropCapability: string = DEFAULT_DROP_CAPABILITY
): void {
  if (dropCapability === '') return;
  const gate = makeProposePolicy(dropCapability);
  for (const key of ['createFieldProposal', 'deleteFieldProposal', 'updateFieldProposal']) {
    const entry = registry.get(key);
    if (entry === undefined) continue;
    const { batch: _batch, resolver, ...rest } = entry;
    const isCreate = key === 'createFieldProposal';
    const isDelete = key === 'deleteFieldProposal';
    const guard: RegistryEntryResolver = async (ctx, args) => {
      const params = Object.fromEntries(
        Object.entries(args.params ?? {}).filter(([, v]) => v !== undefined)
      );
      const trusted = (args as { [TRUSTED_WRITE]?: true })[TRUSTED_WRITE] === true;
      // A delete names only its id, and is never benign.
      const benign = !isDelete && Object.keys(params).every((k) => BENIGN_PROPOSAL_FIELDS.has(k));
      if (trusted || benign || gate(ctx, args).allow) return resolver(ctx, args);
      const deny = (why: string): ResolverFrameError =>
        new ResolverFrameError('policy_denied', `${key}: ${why}`, {
          required: `${ctx.namespace}:${dropCapability}`
        });
      const blind = unread(ctx, ctx.namespace, dropCapability);
      if (blind !== undefined) throw deny(blind);
      const { dataset } = args;
      const row = isCreate ? null : await lockedRow('FieldProposal', params.id, dataset);
      if (dataset === undefined || (!isCreate && row === null)) {
        throw deny(
          `cannot load the proposal to check its target type for stored rows; needs '${dropCapability}'`
        );
      }
      /** Why a live proposal `r` must not change unchecked: its target's rows. */
      const populated = async (r: Record<string, unknown>): Promise<string | undefined> => {
        const target = r.targetType;
        if (typeof target !== 'string') return 'names no target type to check for stored rows';
        return (await typeHasRowsHeld(dataset, target)) ? `'${target}' has stored rows` : undefined;
      };
      if (row !== null && isLiveProposal(row)) {
        const why = await populated(row);
        if (why !== undefined) {
          throw deny(
            `${why}; this change to a live proposal of its field '${String(row.fieldName)}' drops or redefines the field, which needs '${dropCapability}' as drop_type does`
          );
        }
      }
      const after = isDelete ? undefined : { ...row, ...params };
      if (after !== undefined && isLiveProposal(after)) {
        const why = await populated(after);
        if (why !== undefined) {
          throw deny(
            `${why}; this change leaves a live proposal of its field '${String(after.fieldName)}', which redefines the field and needs '${dropCapability}' as drop_type does`
          );
        }
      }
      return resolver(
        ctx,
        row === null ? args : { ...args, params: { ...args.params, id: row.id } }
      );
    };
    registry.replace(key, {
      ...rest,
      resolver: guard,
      // A create names no stored row to lock.
      ...(isCreate ? {} : { batch: lockedInIdOrder('FieldProposal', guard) })
    });
  }
}

/**
 * Whether boot installs a NamespaceProposal row's namespace: the rows replay
 * reads (applied, not archived), and only a namespace named by a string.
 */
function installsNamespace(row: Record<string, unknown>): boolean {
  return row.applied === true && row.archived === false && typeof row.ns === 'string';
}

/**
 * Why namespace `ns` may hold a stored row in a type this engine registers
 * there, proposal records included, or undefined when it holds none. Where
 * `ns` locks its rows, the gate's transaction (`tx`) must share its store, so
 * that each type's answer holds until that transaction ends, as
 * {@link typeHasRowsHeld}'s does.
 */
async function namespaceRows(
  store: RegistryStore,
  ns: string,
  tx: Dataset | undefined
): Promise<string | undefined> {
  const unchecked = 'is not held here to check for stored rows';
  if (!store.has(ns)) return unchecked;
  const { registry, dataset } = store.getBinding(ns);
  const locked = tx?.txScopeId === dataset.txScopeId ? tx?.hasRowsLocked?.bind(tx) : undefined;
  if (dataset.hasRowsLocked !== undefined && locked === undefined) return unchecked;
  for (const [name, entry] of registry.all()) {
    if (entry.kind !== 'type') continue;
    // shortcut: a store without row locks (memory) is read unheld, so a first row
    // racing the check can slip past; such a store serves one process, for tests.
    const has = locked === undefined ? await typeHasRows(dataset, name) : await locked(name, ns);
    if (has === undefined) return `cannot be checked for stored rows now, as ${busy(name)}`;
    if (has) return 'has stored rows';
  }
  return undefined;
}

/** Whether a NamespaceProposal that is not archived names `ns`. */
async function standing(dataset: Dataset, ns: string): Promise<boolean> {
  const { rows } = await dataset.read('NamespaceProposal', {
    where: { AND: [{ ns: { eq: ns } }, { archived: { eq: false } }] },
    limit: 1
  });
  return rows.length > 0;
}

/** Whether a NamespaceProposal row is live: boot installs it and code has not superseded it. */
function liveNamespace(row: Record<string, unknown>): boolean {
  return installsNamespace(row) && row.supersededByCode === false;
}

/**
 * A NamespaceProposal write can take a namespace off the engine at the next
 * boot, or put one on. Deleting a proposal boot installs, or an update that
 * archives it, unapplies it or renames its `ns`, takes its namespace off: when
 * that namespace holds stored rows, or this engine does not hold it to check,
 * that needs the drop capability in that namespace, as `drop_namespace` does.
 * A create of an applied proposal, or an update that leaves one boot installs
 * where it was not live (`archived: false`, `applied: true` or
 * `supersededByCode: false` on a row that is not live, or a new `ns`), puts a
 * namespace on, which needs the drop capability in that namespace whatever its
 * rows: a dropped namespace's rows are gone, and its name stays retired. An
 * archived proposal is that retired name's marker, as a drop archives one:
 * archiving one (a create or an update), and any change to or delete of an
 * archived one, needs the drop capability in its namespace, and an archived
 * proposal's `ns` never changes. A second proposal that is not archived for
 * one name, created or renamed onto it, needs the drop capability there too;
 * either takes the name's proposal lock first, as propose_namespace does. The
 * plugin's own writes ({@link TRUSTED_WRITE}, as propose_namespace makes) pass
 * unchecked. As for TypeProposal, the
 * proposal is found as the write finds it, locked until the write's
 * transaction ends, and written by its stored id; one that cannot be loaded or
 * locked is refused; an array of updates or deletes first locks every row it
 * names in id order; and `updateMany` / `deleteMany` refuse once their
 * single-row entry is replaced. Params whose value is undefined are left out
 * first, as the update resolver leaves them. An empty capability opts out.
 */
export function gateNamespaceProposalLiveness(
  registry: Registry,
  store: RegistryStore,
  dropCapability: string = DEFAULT_DROP_CAPABILITY
): void {
  if (dropCapability === '') return;
  const gate = makeProposePolicy(dropCapability);
  for (const key of [
    'createNamespaceProposal',
    'deleteNamespaceProposal',
    'updateNamespaceProposal'
  ]) {
    const entry = registry.get(key);
    if (entry === undefined) continue;
    const { batch: _batch, resolver, ...rest } = entry;
    const isCreate = key === 'createNamespaceProposal';
    const isDelete = key === 'deleteNamespaceProposal';
    const deny = (ns: string, why: string): ResolverFrameError =>
      new ResolverFrameError('policy_denied', `${key}: ${why}`, {
        required: `${ns}:${dropCapability}`
      });
    const secondFor = (ns: string): string =>
      `'${ns}' already has a proposal that is not archived; a second one needs '${dropCapability}' as drop_namespace does`;
    const retired = (ns: string): string =>
      `'${ns}' was dropped and its name stays retired; changing or deleting its proposal frees the name, which needs '${dropCapability}' as drop_namespace does`;
    const retires = (ns: string): string =>
      `archiving a proposal retires the name '${ns}', as a drop does, which needs '${dropCapability}' as drop_namespace does`;
    const putsOn = (ns: string): string =>
      `this puts namespace '${ns}' on the engine at the next boot, which needs '${dropCapability}' as drop_namespace does`;
    const guard: RegistryEntryResolver = async (ctx, args) => {
      const params = Object.fromEntries(
        Object.entries(args.params ?? {}).filter(([, v]) => v !== undefined)
      );
      if ((args as { [TRUSTED_WRITE]?: true })[TRUSTED_WRITE] === true) {
        return resolver(ctx, args);
      }
      // A name that is not a string would pass every check below, which test strings only.
      if ('ns' in params && typeof params.ns !== 'string') {
        throw new ProposalError('invalid_namespace', `${key}: 'ns' must be a string`, {
          param: 'ns'
        });
      }
      const holds = (ns: string): boolean => gate({ ...ctx, namespace: ns }, args).allow;
      const { dataset } = args;
      if (isCreate) {
        const ns = params.ns;
        if (typeof ns !== 'string' || holds(ns)) return resolver(ctx, args);
        if (params.applied === true) throw deny(ns, `an applied proposal: ${putsOn(ns)}`);
        if (params.archived === true) throw deny(ns, retires(ns));
        if (dataset === undefined) {
          throw deny(ns, `cannot check '${ns}' for another proposal; needs '${dropCapability}'`);
        }
        // The lock propose_namespace takes for the name, so the check sees its row.
        return withProposalLock(
          dataset,
          proposalLockKey('namespace', ctx.namespace, ns),
          async () => {
            if (await standing(dataset, ns)) throw deny(ns, secondFor(ns));
            return resolver(ctx, args);
          }
        );
      }
      const restores =
        !isDelete &&
        ('ns' in params ||
          params.applied === true ||
          params.archived === false ||
          params.supersededByCode === false);
      const checked = async () => {
        const row = await lockedRow('NamespaceProposal', params.id, dataset);
        if (row === null || dataset === undefined) {
          throw deny(
            ctx.namespace,
            `cannot load the proposal to check the namespace it names; needs '${dropCapability}'`
          );
        }
        const after = isDelete ? undefined : { ...row, ...params };
        const from = row.ns;
        const to = after?.ns;
        if (row.archived === true) {
          if (!isDelete && to !== from) {
            throw new ProposalError(
              'namespace_retired',
              `${key}: '${String(from)}' was dropped and its name stays retired; its proposal's ns cannot change`,
              { ns: from }
            );
          }
          if (typeof from === 'string' && !holds(from)) throw deny(from, retired(from));
        } else if (params.archived === true && typeof to === 'string' && !holds(to)) {
          throw deny(to, retires(to));
        }
        const leaves =
          installsNamespace(row) &&
          (after === undefined || !installsNamespace(after) || to !== from);
        if (leaves && typeof from === 'string' && !holds(from)) {
          const blind = unread(ctx, from, dropCapability);
          if (blind !== undefined) throw deny(from, blind);
          const why = await namespaceRows(store, from, dataset);
          if (why !== undefined) {
            throw deny(
              from,
              `namespace '${from}' ${why}; this change to its proposal takes it off at the next boot, which needs '${dropCapability}' as drop_namespace does`
            );
          }
        }
        const arrives =
          restores &&
          after !== undefined &&
          installsNamespace(after) &&
          (!liveNamespace(row) || to !== from);
        if (arrives && typeof to === 'string' && !holds(to)) throw deny(to, putsOn(to));
        if (to !== from && typeof to === 'string' && !holds(to) && (await standing(dataset, to))) {
          throw deny(to, secondFor(to));
        }
        return resolver(ctx, { ...args, params: { ...args.params, id: row.id } });
      };
      // A rename onto a name takes that name's proposal lock, so its check for
      // another proposal sees theirs. The control plane's direct-write gate,
      // outside this one, has already locked the row.
      const onto = params.ns;
      return typeof onto === 'string' && !holds(onto) && dataset !== undefined
        ? withProposalLock(dataset, proposalLockKey('namespace', ctx.namespace, onto), checked)
        : checked();
    };
    registry.replace(key, {
      ...rest,
      resolver: guard,
      // A create names no stored row to lock.
      ...(isCreate ? {} : { batch: lockedInIdOrder('NamespaceProposal', guard) })
    });
  }
}
