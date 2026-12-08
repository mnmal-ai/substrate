/**
 * Multi-instance invalidation helpers for substrate-proposals.
 *
 * `setupNamespaceListener` wires a PubSub LISTEN handler so that when another
 * instance applies a proposal (and emits a NOTIFY), this instance immediately
 * re-applies it to its own live Registry.
 *
 * `reconcileNamespace` replays all applied=true proposals at startup so a
 * freshly-booted instance is immediately consistent without waiting for a NOTIFY.
 *
 * `applyProposalFromNotification` is the shared "look up the row, apply if
 * needed" helper used by both the listener and any ad-hoc invalidation path.
 */

import type {
  ActionDecl,
  Dataset,
  DropParticipant,
  EdgesStore,
  EngineHandle,
  Registry,
  Row,
  WhereClause
} from '@mnmal-ai/substrate-types';
import {
  type ApplyTypeProposalArgs,
  applyFieldProposal,
  applyTypeIndexOptions,
  applyTypeProposal,
  hasTypeIndexOptions,
  typeIndexOptionsOf
} from './apply.js';
import type { PubSub } from './config.js';
import { isProposableNamespace } from './control-plane.js';
import { ensureStorageAfterCommit } from './engine-write.js';
import { ProposalError } from './errors.js';
import type { FieldSpecJson } from './field-spec-json.js';
import { hasGatedRow, isLiveProposal, LIVE_NAMESPACE, LIVE_PROPOSAL } from './gate.js';
import { defineProposalTypes } from './namespace.js';
import { CLUSTER_CHANNEL } from './propose-namespace-resolver.js';
import type { RegistryStore } from './registry-store.js';

/** A TypeProposal row as `applyTypeProposal` takes it; its actions are checked there. */
export function storedType(
  row: Row
): Pick<ApplyTypeProposalArgs, 'typeName' | 'fields' | 'actions'> {
  return {
    typeName: row.typeName as string,
    fields: storedSpec(row, 'fieldsJson') as Record<string, FieldSpecJson>,
    ...(row.actionsJson == null
      ? {}
      : { actions: storedSpec(row, 'actionsJson') as Record<string, ActionDecl> })
  };
}

/** Why a stored field proposal is skipped when replay skipped its type. */
function typeSkipped(row: Row): ProposalError {
  const type = String(row.targetType);
  const field = String(row.fieldName);
  return new ProposalError(
    'unknown_type',
    `type '${type}' was skipped at replay, so its field '${field}' is not added`,
    { typeName: type, fieldName: field, typeSkipped: true }
  );
}

/**
 * A stored row's field specs, or born actions, parsed.
 *
 * @throws ProposalError `invalid_field_spec` when the stored value is not a
 *   string, as `JSON.parse` would read an array as its joined elements
 * @throws SyntaxError when it is not JSON
 */
export function storedSpec(
  row: Row,
  param: 'fieldsJson' | 'fieldSpecJson' | 'actionsJson'
): unknown {
  const json = row[param];
  if (typeof json !== 'string') {
    throw new ProposalError('invalid_field_spec', `stored '${param}' is not a string`, { param });
  }
  return JSON.parse(json);
}

/**
 * The warning line for a stored proposal skipped at replay: the reserved-name
 * and skipped-type wordings below, else one naming its namespace, type, field
 * and the error.
 */
export function skipLine(namespace: string, row: Row, err: unknown): string {
  const reserved = reservedSkipLine(namespace, row, err);
  if (reserved !== undefined) return reserved;
  const type = row.typeName ?? row.targetType;
  const field = (err instanceof ProposalError ? err.details.fieldName : undefined) ?? row.fieldName;
  const where = `${namespace}${type === undefined ? '' : `/${String(type)}`}`;
  const what = field === undefined ? '' : ` field '${String(field)}'`;
  return oneLine(
    `substrate-proposals: ${where}${what}: skipped at replay: ${err instanceof Error ? err.message : String(err)}`
  );
}

/** `line` with each control character and line separator escaped, so a stored name cannot start a new log line. */
function oneLine(line: string): string {
  return line.replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/**
 * The warning line for a stored proposal skipped because it names a field reserved for
 * server metadata, or because its type was skipped; undefined for any other reason.
 */
export function reservedSkipLine(namespace: string, row: Row, err: unknown): string | undefined {
  if (err instanceof ProposalError && err.details.typeSkipped === true) {
    return oneLine(
      `substrate-proposals: ${namespace}/${String(row.targetType)}: field '${String(row.fieldName)}' is not added, because its type was skipped`
    );
  }
  if (!(err instanceof ProposalError) || !err.message.includes('reserved for server metadata')) {
    return undefined;
  }
  const type = String(row.typeName ?? row.targetType);
  const field = String(err.details.fieldName ?? row.fieldName);
  const effect =
    row.typeName !== undefined ? 'the type is not registered' : 'the field is not added';
  return oneLine(
    `substrate-proposals: ${namespace}/${type}: field '${field}' is reserved for server metadata; ${effect}`
  );
}

export interface SetupListenerArgs {
  namespace: string;
  channel: string;
  pubsub: PubSub;
  registryStore: RegistryStore;
  /** Told about each row that could not be applied; the row is skipped. */
  onSkip?: (row: Row, err: unknown) => void;
}

export async function setupNamespaceListener(args: SetupListenerArgs): Promise<void> {
  await args.pubsub.listen(args.channel, async (payload) => {
    // A throw here would end the listener. Boot replay reports the same row through onSkip.
    await applyProposalFromNotification({
      namespace: args.namespace,
      proposalId: payload,
      registryStore: args.registryStore,
      ...(args.onSkip !== undefined ? { onSkip: args.onSkip } : {})
    }).catch(() => {});
  });
}

export interface ApplyFromNotificationArgs {
  namespace: string;
  proposalId: string;
  registryStore: RegistryStore;
  /** Told about a row that could not be applied; the row is skipped, never thrown. */
  onSkip?: (row: Row, err: unknown) => void;
}

export async function applyProposalFromNotification(
  args: ApplyFromNotificationArgs
): Promise<void> {
  const binding = args.registryStore.getBinding(args.namespace);

  // Try TypeProposal first, then FieldProposal
  const typeHit = await binding.dataset.read('TypeProposal', { id: args.proposalId });
  if (typeHit.rows.length > 0) {
    const row = typeHit.rows[0] as Row;
    if (!isLiveProposal(row)) return;
    try {
      const typeName = row.typeName as string;
      let changed = false;
      if (!binding.registry.get(typeName)) {
        applyTypeProposal({
          namespace: args.namespace,
          ...storedType(row),
          registryStore: args.registryStore,
          dataset: binding.dataset,
          edges: binding.edges
        });
        changed = true;
      }
      // A propose_index on a peer changes an applied row's indexes or order.
      changed = replayTypeIndexOptions(args.registryStore, args.namespace, row) || changed;
      if (changed)
        ensureStorageAfterCommit(
          undefined,
          binding.dataset,
          typeName,
          binding.engine,
          args.registryStore.storage
        );
    } catch (err) {
      args.onSkip?.(row, err);
    }
    return;
  }

  const fieldHit = await binding.dataset.read('FieldProposal', { id: args.proposalId });
  if (fieldHit.rows.length > 0) {
    const row = fieldHit.rows[0] as Row;
    if (isLiveProposal(row)) {
      try {
        const entry = binding.registry.get(row.targetType as string);
        if (entry && fieldNeedsReplay(entry, row)) {
          const fieldSpec = storedSpec(row, 'fieldSpecJson') as FieldSpecJson;
          applyFieldProposal({
            namespace: args.namespace,
            targetType: row.targetType as string,
            fieldName: row.fieldName as string,
            fieldSpec,
            registryStore: args.registryStore,
            dataset: binding.dataset,
            edges: binding.edges
          });
          ensureStorageAfterCommit(
            undefined,
            binding.dataset,
            row.targetType as string,
            binding.engine,
            args.registryStore.storage
          );
        }
      } catch (err) {
        args.onSkip?.(row, err);
      }
    }
  }
}

/**
 * Bring a registered proposed type's indexes and natural order in line with
 * its row. False when they already match (or the type is not registered).
 *
 * @throws when the row's options are malformed or invalid for the type
 */
function replayTypeIndexOptions(
  registryStore: RegistryStore,
  namespace: string,
  row: Row,
  onSkip?: (row: Row, err: unknown) => void
): boolean {
  const binding = registryStore.getBinding(namespace);
  const entry = binding.registry.get(row.typeName as string);
  const opts = typeIndexOptionsOf(row, (err) => onSkip?.(row, err));
  if (entry === undefined || hasTypeIndexOptions(entry, opts)) return false;
  applyTypeIndexOptions({
    namespace,
    typeName: row.typeName as string,
    ...opts,
    registryStore,
    dataset: binding.dataset,
    edges: binding.edges
  });
  return true;
}

export interface ReconcileArgs {
  namespace: string;
  registryStore: RegistryStore;
  /** Told about each row that could not be replayed; the row is skipped, not fatal. */
  onSkip?: (row: Row, err: unknown) => void;
}

/**
 * A field proposal needs replaying when its field is absent, or when it
 * narrowed an enum: the type was registered with the wider spec, and the
 * narrowing exists only in the proposal row.
 */
function fieldNeedsReplay(entry: { fields: Record<string, unknown> }, row: Row): boolean {
  return !((row.fieldName as string) in entry.fields) || typeof row.valueMapJson === 'string';
}

export async function reconcileNamespace(args: ReconcileArgs): Promise<void> {
  const binding = args.registryStore.getBinding(args.namespace);

  // TypeProposals first so field additions find their types.
  const typeRows = await binding.dataset.read('TypeProposal', {
    where: LIVE_PROPOSAL,
    // Oldest first by the server-set createdAt, which no caller can write: the first
    // registration of a name wins, so the original definition does.
    orderBy: [{ createdAt: 'asc' }],
    limit: 10000
  });
  // Prepared once each, after every replay pass, so storage sees the final indexes.
  const prepare = new Set<string>();
  const skippedTypes = new Set<string>();
  for (const row of typeRows.rows) {
    if (binding.registry.get(row.typeName as string)) continue;
    try {
      applyTypeProposal({
        namespace: args.namespace,
        ...storedType(row),
        registryStore: args.registryStore,
        dataset: binding.dataset,
        edges: binding.edges
      });
    } catch (err) {
      args.onSkip?.(row, err);
      skippedTypes.add(row.typeName as string);
      continue;
    }
    prepare.add(row.typeName as string);
  }

  const fieldRows = await binding.dataset.read('FieldProposal', {
    where: LIVE_PROPOSAL,
    // Oldest first, so successive narrowings of one field land in order.
    orderBy: [{ appliedAt: 'asc' }],
    limit: 10000
  });
  for (const row of fieldRows.rows) {
    const entry = binding.registry.get(row.targetType as string);
    if (!entry && skippedTypes.has(row.targetType as string)) {
      args.onSkip?.(row, typeSkipped(row));
      continue;
    }
    if (!entry) {
      args.onSkip?.(
        row,
        new ProposalError(
          'unknown_type',
          `type '${String(row.targetType)}' is not registered, so its field is not added`,
          { typeName: row.targetType, fieldName: row.fieldName }
        )
      );
      continue;
    }
    if (!fieldNeedsReplay(entry, row)) continue;
    try {
      const fieldSpec = storedSpec(row, 'fieldSpecJson') as FieldSpecJson;
      applyFieldProposal({
        namespace: args.namespace,
        targetType: row.targetType as string,
        fieldName: row.fieldName as string,
        fieldSpec,
        registryStore: args.registryStore,
        dataset: binding.dataset,
        edges: binding.edges
      });
    } catch (err) {
      args.onSkip?.(row, err);
      continue;
    }
    prepare.add(row.targetType as string);
  }

  // Indexes and order last: they may key on a field a field proposal added.
  // A bad one is skipped and reported; the type stays, without it.
  for (const row of typeRows.rows) {
    try {
      if (replayTypeIndexOptions(args.registryStore, args.namespace, row, args.onSkip)) {
        prepare.add(row.typeName as string);
      }
    } catch (err) {
      args.onSkip?.(row, err);
    }
  }
  for (const type of prepare) {
    ensureStorageAfterCommit(
      undefined,
      binding.dataset,
      type,
      binding.engine,
      args.registryStore.storage
    );
  }
}

export interface InstallHotAddedNamespaceArgs {
  ns: string;
  /** Capability that writes to the proposal record types need; see `defineProposalTypes`. */
  proposeCapability?: string;
  /** Capability that writes to a proposal row's indexes need; see `proposeToWrite`. */
  indexCapability?: string;
  /** Capability that removing a proposal record needs; see `defineProposalTypes`. */
  dropCapability?: string;
  dataset: Dataset;
  registryStore: RegistryStore;
  engine: EngineHandle;
  edges: EdgesStore;
  /** True for a namespace approved under `gateNewNamespaces`: its proposals await approval. */
  gated?: boolean;
  /**
   * Optional callback the plugin uses to register `propose_type` /
   * `propose_field` mutations onto the new ns's registry. Closed over the
   * plugin's pubsub + policy + ownedNamespaces so `multi-instance.ts` doesn't
   * need to import resolver factories or substrate-policy directly. When omitted
   * (resolver-direct test harnesses that don't go through the plugin), only
   * the autoCRUD types are installed — `propose_type` won't be reachable on
   * the hot-added ns.
   *
   * Synchronous by contract — runs during install, no await.
   */
  registerProposalMutations?: (registerArgs: {
    namespace: string;
    dataset: Dataset;
    edges: EdgesStore;
    registry: ReturnType<EngineHandle['createRegistry']>;
  }) => void;
}

/**
 * Shared install path for a hot-added namespace. Three call sites use this:
 *   - `setupClusterNamespaceListener` (NOTIFY-triggered install on a peer)
 *   - `reconcileClusterNamespaces` (cold-boot replay of applied=true rows)
 *   - `makeProposeNamespaceResolver` (the original propose_namespace mutation)
 *
 * Resumable: when `registryStore` already binds `ns` (an earlier install
 * failed part-way), the engine add is skipped and the existing binding is
 * completed, registering only the entries not yet present. Uses
 * `engine.createRegistry()` so the plugin stays zero-runtime-dep on substrate-core.
 *
 * The listener and reconcile skip a bound ns before calling; the resolver
 * calls through to resume a stranded proposal.
 *
 * @throws Error when `ns` is not a name propose_namespace accepts (a replayed
 *   row is caller-written data), from `engine.addNamespace` when the engine
 *   already holds an unbound `ns`, or from `registerProposalMutations`
 */
export function installHotAddedNamespace(args: InstallHotAddedNamespaceArgs): void {
  if (!isProposableNamespace(args.ns)) {
    throw new Error(`refusing to install ${JSON.stringify(args.ns)}: not a proposable namespace`);
  }
  let binding = args.registryStore.has(args.ns)
    ? args.registryStore.getBinding(args.ns)
    : undefined;
  if (binding === undefined) {
    const newRegistry = args.engine.createRegistry();
    args.engine.addNamespace(args.ns, { registry: newRegistry });
    binding = {
      registry: newRegistry,
      dataset: args.dataset,
      edges: args.edges,
      engine: args.engine,
      invalidateSchemaCaches: () => args.engine.invalidateSchemaCaches(args.ns),
      hotAdded: true
    };
    args.registryStore.set(args.ns, binding);
  }
  // Never cleared here: a binding gated once stays gated.
  if (args.gated === true) binding.gated = true;
  const registry = skipRegistered(binding.registry);
  defineProposalTypes(
    args.ns,
    args.registryStore,
    args.proposeCapability,
    args.indexCapability,
    args.dropCapability
  ).install({
    registry,
    dataset: binding.dataset,
    edges: binding.edges
  });
  if (args.registerProposalMutations !== undefined) {
    args.registerProposalMutations({
      namespace: args.ns,
      dataset: binding.dataset,
      edges: binding.edges,
      registry
    });
  }
}

/** A view of `registry` whose `register` is a no-op for names already present. */
function skipRegistered(registry: Registry): Registry {
  return {
    register: (key, input): void => {
      if (!registry.has(key)) registry.register(key, input);
    },
    replace: (key, input): void => registry.replace(key, input),
    get: (key) => registry.get(key),
    has: (key) => registry.has(key),
    all: () => registry.all(),
    ...(registry.unregister !== undefined && {
      unregister: (key): void => registry.unregister?.(key)
    }),
    get epoch(): number | undefined {
      return registry.epoch;
    }
  };
}

export interface SetupClusterListenerArgs {
  /** Where the NamespaceProposal rows a message is checked against live. */
  controlNamespace: string;
  proposeCapability?: string;
  /** Capability that writes to a proposal row's indexes need; see `proposeToWrite`. */
  indexCapability?: string;
  /** Capability that removing a proposal record needs; see `defineProposalTypes`. */
  dropCapability?: string;
  pubsub: PubSub;
  registryStore: RegistryStore;
  engine: EngineHandle;
  datasetFor: (ns: string) => Dataset | undefined;
  edges: EdgesStore;
  /**
   * Optional metric sink — invoked when a peer broadcasts a ns this host
   * can't see locally (datasetFor returns undefined). Without this, the
   * silent-skip is invisible to operators; with it, the host emits
   * `_system_proposals.cluster_skip_no_dataset` with the offending ns name.
   * Caller in index.ts onStart passes ctx.metric.
   */
  metric?: (name: string, payload?: unknown) => void;
  /** See InstallHotAddedNamespaceArgs.registerProposalMutations. */
  registerProposalMutations?: InstallHotAddedNamespaceArgs['registerProposalMutations'];
}

/**
 * Subscribe to the cluster-wide namespace channel (`_substrate_proposals_cluster`).
 *
 * When a peer instance applies a `propose_namespace` mutation, it fires a
 * NOTIFY with the new ns name. This handler installs the ns into the local
 * engine + registers proposal CRUD types + stashes the binding so subsequent
 * per-ns NOTIFYs (TypeProposal / FieldProposal applies) can find a registry.
 *
 * Idempotency: if `registryStore.has(ns)` is already true, no-op. Covers
 * cold-boot reconcile races and accidental re-broadcasts. The check
 * runs BEFORE `engine.addNamespace`, whose collision semantics would otherwise
 * throw — and throwing in a NOTIFY handler kills the listener.
 *
 * Race-window assumption: NOTIFY delivery is serial per channel — pg LISTEN
 * guarantees this; the test's LoopbackPubSub honors it (synchronous await
 * loop). A future async-fanout PubSub would race the has/set window and
 * need a lock.
 *
 * If the ns is broadcast but the local host hasn't provisioned a dataset for
 * it (hosts diverge on dataset registration), the handler skips and emits
 * `_system_proposals.cluster_skip_no_dataset` via `args.metric`.
 * Throwing in a NOTIFY handler tears down the LISTEN connection, so a metric
 * is the only way to surface this without losing the listener.
 *
 * The message is checked against the control plane. A host with
 * `gateNewNamespaces` installs the ns only when a live NamespaceProposal row
 * stands behind it (else `_system_proposals.cluster_skip_not_live`); any other
 * host installs it whatever the rows say. Either installs it gated when any
 * row for it, an archived one included, is gated. When the control plane
 * cannot be read, nothing is installed (`_system_proposals.cluster_skip_invalid`)
 * and the next boot's reconcile picks the ns up.
 *
 * A message for a hot-added ns already installed ungated sets its binding
 * gated when a row for it is gated. When the control plane cannot be read, a
 * host with the gate configured (`gatedNamespaces` or `gateNewNamespaces`)
 * sets it gated too (fail closed). A host with no gate config marks the
 * binding `gateUnread` instead: the next call that asks whether the namespace
 * is gated reads its rows again first, and is refused `store_busy` while they
 * still cannot be read (`RegistryStore.isGatedNow`). Either emits
 * `_system_proposals.cluster_skip_invalid`. Nothing here un-gates a binding.
 * A binding gated by a failed read stays gated until restart, unless a later
 * `propose_namespace` on this host adopts it first: adopting a gated binding
 * stores `gated: true` on the row, which keeps the namespace gated from then
 * on.
 */
export async function setupClusterNamespaceListener(args: SetupClusterListenerArgs): Promise<void> {
  const control = (): Dataset => args.registryStore.getBinding(args.controlNamespace).dataset;
  const skip = (ns: string, err: unknown): void =>
    args.metric?.('_system_proposals.cluster_skip_invalid', {
      ns,
      error: err instanceof Error ? err.message : String(err)
    });
  await args.pubsub.listen(CLUSTER_CHANNEL, async (ns) => {
    if (args.registryStore.has(ns)) {
      const held = args.registryStore.getBinding(ns);
      if (held.hotAdded === true && held.gated !== true) {
        const mark = held.gateUnread;
        try {
          if (await hasGatedRow(control(), ns)) held.gated = true;
          // Only this read's own mark: a newer failed read keeps the gate unread.
          if (held.gateUnread === mark) held.gateUnread = 0;
        } catch (err) {
          // Fail closed where a gate is configured: gated until restart, or for good once an
          // adoption here stores it on the row. Elsewhere the next call that asks settles it.
          if (args.registryStore.gate.configured) held.gated = true;
          else held.gateUnread = (held.gateUnread ?? 0) + 1;
          skip(ns, err);
        }
      }
      return;
    }
    const dataset = args.datasetFor(ns);
    if (dataset === undefined) {
      // Peer added a ns this host can't see locally — host misconfiguration.
      // Surface via metric (throwing in a NOTIFY handler kills the listener).
      args.metric?.('_system_proposals.cluster_skip_no_dataset', { ns });
      return;
    }
    try {
      if (
        args.registryStore.gate.gateNewNamespaces &&
        !(await holdsRow(control(), { AND: [{ ns: { eq: ns } }, LIVE_NAMESPACE] }))
      ) {
        args.metric?.('_system_proposals.cluster_skip_not_live', { ns });
        return;
      }
      installHotAddedNamespace({
        ns,
        dataset,
        registryStore: args.registryStore,
        engine: args.engine,
        edges: args.edges,
        gated: await hasGatedRow(control(), ns),
        ...(args.proposeCapability !== undefined && { proposeCapability: args.proposeCapability }),
        ...(args.indexCapability !== undefined && { indexCapability: args.indexCapability }),
        ...(args.dropCapability !== undefined && { dropCapability: args.dropCapability }),
        ...(args.registerProposalMutations !== undefined && {
          registerProposalMutations: args.registerProposalMutations
        })
      });
    } catch (err) {
      skip(ns, err);
    }
  });
}

/** Whether `control` holds a NamespaceProposal row matching `where`. */
async function holdsRow(control: Dataset, where: WhereClause): Promise<boolean> {
  const { rows } = await control.read('NamespaceProposal', { where, limit: 1 });
  return rows.length > 0;
}

export interface ReconcileClusterArgs {
  proposeCapability?: string;
  /** Capability that writes to a proposal row's indexes need; see `proposeToWrite`. */
  indexCapability?: string;
  /** Capability that removing a proposal record needs; see `defineProposalTypes`. */
  dropCapability?: string;
  controlNamespace: string;
  registryStore: RegistryStore;
  engine: EngineHandle;
  datasetFor: (ns: string) => Dataset | undefined;
  edges: EdgesStore;
  /** See InstallHotAddedNamespaceArgs.registerProposalMutations. */
  registerProposalMutations?: InstallHotAddedNamespaceArgs['registerProposalMutations'];
  /** Told about each row that could not be installed; the row is skipped, not fatal. */
  onSkip?: (row: Row, err: unknown) => void;
}

/**
 * Cold-boot replay of applied=true NamespaceProposal rows from the control-plane
 * dataset. For each row whose ns isn't already in registryStore (idempotent
 * against partial-replay states) and whose dataset is provisioned locally,
 * install it into the engine + register proposal CRUD types + set binding.
 *
 * Returns the list of namespaces actually added so the caller can extend its
 * per-ns reconcile pass to cover them too — TypeProposals proposed for
 * hot-added namespaces before restart need to be replayed alongside the
 * static-ownedNamespace TypeProposals.
 *
 * Mirrors setupClusterNamespaceListener's per-ns install path.
 *
 * Silently skips a row whose dataset the host has not provisioned (the
 * cluster listener's misconfig case): throwing would tear down boot. Unlike
 * the listener, no metric is emitted.
 */
export async function reconcileClusterNamespaces(args: ReconcileClusterArgs): Promise<string[]> {
  const controlBinding = args.registryStore.getBinding(args.controlNamespace);
  const rows = await controlBinding.dataset.read('NamespaceProposal', {
    where: LIVE_NAMESPACE,
    limit: 10000
  });
  const added: string[] = [];
  for (const row of rows.rows) {
    const ns = row.ns as string;
    if (args.registryStore.has(ns)) continue;
    const dataset = args.datasetFor(ns);
    if (dataset === undefined) {
      args.onSkip?.(
        row,
        new ProposalError(
          'dataset_not_provisioned',
          `namespace '${ns}' has no dataset on this host, so it is not installed`,
          { ns }
        )
      );
      continue;
    }
    try {
      installHotAddedNamespace({
        ns,
        dataset,
        registryStore: args.registryStore,
        engine: args.engine,
        edges: args.edges,
        gated: await hasGatedRow(controlBinding.dataset, ns),
        ...(args.proposeCapability !== undefined && { proposeCapability: args.proposeCapability }),
        ...(args.indexCapability !== undefined && { indexCapability: args.indexCapability }),
        ...(args.dropCapability !== undefined && { dropCapability: args.dropCapability }),
        ...(args.registerProposalMutations !== undefined && {
          registerProposalMutations: args.registerProposalMutations
        })
      });
    } catch (err) {
      args.onSkip?.(row, err);
      continue;
    }
    added.push(ns);
  }
  return added;
}

/** Peers are told on this channel that a hot-added namespace was dropped. */
export const CLUSTER_DROP_CHANNEL = '_substrate_proposals_cluster_drop';

/** True when `ns` is a namespace this plugin hot-added and still holds. */
function isHotAdded(registryStore: RegistryStore, ns: string): boolean {
  return registryStore.has(ns) && registryStore.getBinding(ns).hotAdded === true;
}

/** Archives every row of `type` matching `where` that is not archived, `patch` merged in. */
async function archiveAll(
  dataset: Dataset,
  type: string,
  where: WhereClause,
  patch: Record<string, unknown> = {}
): Promise<void> {
  for (;;) {
    const standing = await dataset.read(type, {
      where: { AND: [where, { archived: { eq: false } }] },
      limit: 500
    });
    if (standing.rows.length === 0) return;
    await dataset.write(
      type,
      standing.rows.map((row) => ({ ...row, ...patch, archived: true }))
    );
  }
}

/**
 * Drop participant: inside the drop's own transaction, archive every
 * NamespaceProposal row for the dropped namespace, so boot replay does not
 * reinstall it and the name stays reserved (`namespace_retired`), and retire
 * every ActionProposal targeting it. Decided from the control plane, not this
 * process's bindings: only a proposed namespace has NamespaceProposal rows. A
 * throw rolls the drop back.
 */
export function namespaceDropParticipant(controlNamespace: string): DropParticipant {
  return {
    namespaces: [controlNamespace],
    async onDrop(ns, datasetFor) {
      const control = datasetFor(controlNamespace);
      await archiveAll(control, 'NamespaceProposal', { ns: { eq: ns } });
      // shortcut: this instance's action layer and its peers' keep the dropped namespace's
      // words until restart. Locally nothing reaches them (re-creating the name is refused and
      // act skips a missing namespace); on a peer a pending word stays usable by its proposer.
      // Apply the retired rows and tell peers on ACTIONS_CHANNEL if that window matters.
      await archiveAll(
        control,
        'ActionProposal',
        { targetNamespace: { eq: ns } },
        { status: 'retired' }
      );
    }
  };
}

export interface RetireDroppedNamespaceArgs {
  ns: string;
  registryStore: RegistryStore;
  engine: EngineHandle;
  pubsub: PubSub;
}

/**
 * After a drop has committed (its rows archived by the participant above):
 * take a hot-added namespace off this engine and tell peers to do the same.
 */
export async function retireDroppedNamespace(args: RetireDroppedNamespaceArgs): Promise<void> {
  if (!isHotAdded(args.registryStore, args.ns)) return;
  args.engine.removeNamespace(args.ns);
  args.registryStore.delete(args.ns);
  await args.pubsub.notify(CLUSTER_DROP_CHANNEL, args.ns);
}

export interface SetupClusterDropListenerArgs {
  controlNamespace: string;
  registryStore: RegistryStore;
  engine: EngineHandle;
  pubsub: PubSub;
  metric?: (name: string, payload?: unknown) => void;
}

/**
 * Take a peer-dropped hot-added namespace off this engine too. The message is
 * only a hint: the namespace is removed only when no live NamespaceProposal
 * row stands behind it in the shared control plane.
 */
export async function setupClusterDropListener(args: SetupClusterDropListenerArgs): Promise<void> {
  await args.pubsub.listen(CLUSTER_DROP_CHANNEL, async (ns) => {
    const { registryStore } = args;
    if (!isHotAdded(registryStore, ns)) return;
    try {
      const control = registryStore.getBinding(args.controlNamespace).dataset;
      const standing = await control.read('NamespaceProposal', {
        where: { AND: [{ ns: { eq: ns } }, LIVE_NAMESPACE] },
        limit: 1
      });
      if (standing.rows.length > 0) {
        args.metric?.('_system_proposals.cluster_drop_ignored', { ns });
        return;
      }
      args.engine.removeNamespace(ns);
      registryStore.delete(ns);
    } catch (err) {
      // A throw here would end the listener.
      args.metric?.('_system_proposals.cluster_drop_failed', {
        ns,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });
}
