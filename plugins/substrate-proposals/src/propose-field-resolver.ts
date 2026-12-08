/**
 * Factory for the propose_field mutation resolver.
 *
 * Validates ownership, looks up the target type in the live Registry, handles
 * idempotent re-proposals, refuses a field another proposal awaits a decision
 * on, applies the destructive-change guards, stores the FieldProposal row,
 * applies the field to the live Registry, marks the row applied, and emits a
 * PubSub notification. In a gated namespace it checks a value map's shape
 * only, stores the row as `awaiting` and stops; `approve_proposal` rewrites
 * the stored values and applies the field later through `applyFieldRow`.
 *
 * Writes route through the autoCRUD `createFieldProposal` resolver on the
 * caller's own transaction when the engine handle is wired (production). Raw
 * `dataset.write` is the fallback for resolver-direct tests that don't boot an
 * engine (as in propose-type-resolver). The registry apply is taken back if
 * the caller's transaction rolls back.
 */

import {
  MigrationError,
  type MigrationResult,
  migrateFieldValues,
  type ValueMap
} from '@mnmal-ai/substrate-compose';
import { publishSchema } from '@mnmal-ai/substrate-core';
import { resolveIdentity } from '@mnmal-ai/substrate-sdk';
import {
  type Dataset,
  type EdgesStore,
  type FieldDef,
  type Id,
  type RegistryEntry,
  type RequestContext,
  type ResolverArgs,
  ResolverFrameError,
  type Row
} from '@mnmal-ai/substrate-types';
import { applyFieldProposal, assertValidFieldProposal } from './apply.js';
import type { PubSub } from './config.js';
import { canReadNamespace, crossRefTargetCheck } from './cross-ref-targets.js';
import {
  applyUntilRollback,
  ensureStorageAfterCommit,
  notifyAfterCommit,
  writeInTx
} from './engine-write.js';
import { ProposalError } from './errors.js';
import {
  assertEnumValues,
  assertNotEngineInjected,
  assertReasonText,
  assertStorableFieldName,
  type FieldSpecJson,
  parseFieldSpec,
  stringifyFieldDef
} from './field-spec-json.js';
import { LIVE_STATUS } from './gate.js';
import { storedSpec } from './multi-instance.js';
import { proposalLockKey, withProposalLock } from './proposal-lock.js';
import type { Decision } from './propose-type-resolver.js';
import type { RegistryStore } from './registry-store.js';
import { assertValueMapShape, assertValueMapText } from './value-map-shape.js';

export interface ProposeFieldResolverDeps {
  namespace: string;
  ownedNamespaces: ReadonlySet<string>;
  registryStore: RegistryStore;
  dataset: Dataset;
  edges: EdgesStore;
  pubsub: PubSub;
  /** Typically `ns => \`_substrate_proposals_${ns}\`` */
  channelFor: (ns: string) => string;
}

export interface ProposeFieldInput {
  targetType: string;
  fieldName: string;
  fieldSpec: FieldSpecJson;
  proposedReason: string;
  /**
   * Value map for enum narrowing: stranded source value →
   * target value, or null to knowingly strand (REJECT). Triggers
   * migrate-first-then-narrow on the destructive path; absent means the
   * destructive path stays refused.
   */
  valueMap?: ValueMap | null;
}

/** Canonical JSON string for a FieldSpecJson — parse then stringify to normalise defaults. */
function canonicalize(spec: FieldSpecJson): string {
  return JSON.stringify(stringifyFieldDef(parseFieldSpec(spec)));
}

export function makeProposeFieldResolver(
  deps: ProposeFieldResolverDeps
): (ctx: RequestContext, args: ResolverArgs) => Promise<Row> {
  return async (ctx: RequestContext, args: ResolverArgs): Promise<Row> => {
    // Step 1 — namespace ownership gate. Accept the static ownedNamespaces set
    // captured at construction OR any namespace registered in registryStore
    // (covers hot-added namespaces from propose_namespace).
    if (!deps.ownedNamespaces.has(deps.namespace) && !deps.registryStore.has(deps.namespace)) {
      throw new ProposalError(
        'unowned_namespace',
        `Namespace '${deps.namespace}' is not owned by this plugin instance`
      );
    }

    const input = (args.params ?? {}) as unknown as ProposeFieldInput;
    // Refused before the lock and any row write; the crossRef target must exist.
    assertValidFieldProposal(
      input.targetType,
      input.fieldName,
      input.fieldSpec,
      crossRefTargetCheck(
        deps.registryStore,
        deps.namespace,
        (ns, type) => deps.registryStore.ownsType(ns, type),
        (ns) => canReadNamespace(ctx.identity, ns)
      )
    );
    assertNotEngineInjected(input.fieldName);
    if (input.proposedReason !== undefined && typeof input.proposedReason !== 'string') {
      throw new ProposalError('invalid_params', "'proposedReason' must be a string", {
        param: 'proposedReason'
      });
    }
    if (input.proposedReason !== undefined) {
      assertReasonText('proposedReason', input.proposedReason);
    }
    assertEnumValues(input.fieldName, input.fieldSpec);
    assertValueMapText(input.valueMap);
    // The caller's transaction, so the lock, reads and writes share its one
    // connection.
    const dataset = args.dataset ?? deps.dataset;
    return withProposalLock(
      dataset,
      proposalLockKey('field', deps.namespace, `${input.targetType}.${input.fieldName}`),
      () => proposeFieldLocked(deps, ctx, { ...args, dataset }, input)
    );
  };
}

/** An enum narrowing of a stored field: both vocabularies, and the map that migrates between them. */
interface Narrowing {
  oldEnum: readonly string[] | null;
  newEnum: readonly string[];
  map: ValueMap;
}

/** Whether `fieldSpec` declares exactly the live field `existing`. */
function sameSpec(existing: FieldDef, fieldSpec: FieldSpecJson): boolean {
  return canonicalize(fieldSpec) === JSON.stringify(stringifyFieldDef(existing));
}

/**
 * The live registry entry of `targetType`.
 *
 * @throws ProposalError `unknown_type` when it is not registered
 */
function targetEntry(deps: ProposeFieldResolverDeps, targetType: string): RegistryEntry {
  const entry = deps.registryStore.getBinding(deps.namespace).registry.get(targetType);
  if (!entry) {
    throw new ProposalError(
      'unknown_type',
      `Target type '${targetType}' is not registered in namespace '${deps.namespace}'`,
      { targetType }
    );
  }
  return entry;
}

/**
 * The narrowing `fieldSpec` makes of `existing`, the live field it does not
 * match; null when the field does not exist yet.
 *
 * @throws ProposalError `destructive_change_required` without a value map, or
 *   when `fieldSpec` declares no vocabulary for the map to migrate into
 */
function narrowingOf(
  targetType: string,
  fieldName: string,
  existing: FieldDef | undefined,
  fieldSpec: FieldSpecJson,
  map: ValueMap | null
): Narrowing | null {
  if (existing === undefined) return null;
  // Specs differ — destructive change. Without a value map the path stays
  // refused; with one, migrate first, then narrow. The map
  // only applies to enum narrowing — any other destructive shape has no
  // vocabulary to migrate between.
  if (map === null) {
    throw new ProposalError(
      'destructive_change_required',
      `Field '${fieldName}' on '${targetType}' already exists with a different spec. ` +
        `Pass a valueMap (stranded source value → target value, null to knowingly strand) ` +
        `to migrate stored rows first, then narrow.`,
      {
        existing: JSON.stringify(stringifyFieldDef(existing)),
        proposed: canonicalize(fieldSpec)
      }
    );
  }
  const newEnum: readonly string[] | null =
    fieldSpec.kind === 'scalar' ? (fieldSpec.enum ?? null) : null;
  if (newEnum === null) {
    throw new ProposalError(
      'destructive_change_required',
      `Field '${fieldName}' on '${targetType}' already exists with a different spec, and the ` +
        `supplied valueMap only applies to enum narrowing — the proposed spec declares no vocabulary.`,
      {
        existing: JSON.stringify(stringifyFieldDef(existing)),
        proposed: canonicalize(fieldSpec)
      }
    );
  }
  const oldEnum: readonly string[] | null =
    existing.kind === 'scalar' ? (existing.enum ?? null) : null;
  return { oldEnum, newEnum, map };
}

/** Rewrites the stored values of `targetType.fieldName` that `narrowing` drops, as its map says. */
function rewrite(
  deps: ProposeFieldResolverDeps,
  dataset: Dataset,
  targetType: string,
  fieldName: string,
  narrowing: Narrowing
): Promise<MigrationResult> {
  return migrateFieldValues(
    {
      dataset,
      namespace: deps.namespace,
      type: targetType,
      field: fieldName,
      vocabulary: narrowing.newEnum
    },
    narrowing.map,
    { oldVocabulary: narrowing.oldEnum }
  );
}

/** `row`, carrying the summary of `migration` when a rewrite ran, so its counts need no re-scan. */
function withMigration(row: Row, migration: MigrationResult | null): Row {
  if (migration === null) return row;
  const { ids: _written, ...summary } = migration;
  return { ...row, migration: summary };
}

/** A stored FieldProposal row's target, field, spec and value map, parsed. */
function storedField(row: Row): {
  targetType: string;
  fieldName: string;
  fieldSpec: FieldSpecJson;
  valueMap: ValueMap | null;
} {
  return {
    targetType: row.targetType as string,
    fieldName: row.fieldName as string,
    fieldSpec: storedSpec(row, 'fieldSpecJson') as FieldSpecJson,
    valueMap:
      typeof row.valueMapJson === 'string' ? (JSON.parse(row.valueMapJson) as ValueMap) : null
  };
}

/**
 * Steps 2-8, run while holding the proposal lock for this field. In a gated
 * namespace it stops after the step-4 write; `applyFieldRow` is the rewrite
 * and steps 5-8.
 */
async function proposeFieldLocked(
  deps: ProposeFieldResolverDeps,
  ctx: RequestContext,
  args: ResolverArgs & { dataset: Dataset },
  input: ProposeFieldInput
): Promise<Row> {
  const { targetType, fieldName, fieldSpec } = input;
  const proposedReason = input.proposedReason ?? '';
  // The signed caller, never a param: the row is the audit trail.
  const proposedBy = resolveIdentity(ctx).id;
  const suppliedMap: ValueMap | null = input.valueMap ?? null;

  // Step 2 — look up the target type in the live registry
  const entry = targetEntry(deps, targetType);

  // Step 3 — check if the target already has this field
  const existingFieldDef = entry.fields[fieldName];
  if (existingFieldDef === undefined) assertStorableFieldName(fieldName, Object.keys(entry.fields));
  if (existingFieldDef !== undefined && sameSpec(existingFieldDef, fieldSpec)) {
    // Idempotent noop — look up the FieldProposal row that applied the field
    // (not an awaiting, rejected or withdrawn one)
    const priorResult = await args.dataset.read('FieldProposal', {
      where: {
        AND: [
          { targetType: { eq: targetType } },
          { fieldName: { eq: fieldName } },
          { archived: { eq: false } },
          { applied: { eq: true } },
          LIVE_STATUS
        ]
      },
      limit: 1
    });

    if (priorResult.rows.length > 0) {
      return priorResult.rows[0] as Row;
    }

    // No proposal row — field was code-declared; return a synthesized placeholder
    return {
      id: `code-declared:${targetType}.${fieldName}`,
      targetType,
      fieldName,
      fieldSpecJson: canonicalize(fieldSpec),
      applied: true,
      proposedBy: 'code',
      proposedReason: 'code-declared'
    } as Row;
  }

  // Refuse while another proposal for this field awaits a decision. An
  // applied one does not hold the field: narrowing it again is the value-map
  // path below.
  const awaiting = await args.dataset.read('FieldProposal', {
    where: {
      AND: [
        { targetType: { eq: targetType } },
        { fieldName: { eq: fieldName } },
        { archived: { eq: false } },
        { status: { eq: 'awaiting' } }
      ]
    },
    limit: 1
  });
  const prior = awaiting.rows[0];
  if (prior !== undefined) {
    throw new ProposalError(
      'field_already_proposed',
      `A FieldProposal for '${targetType}.${fieldName}' is awaiting a decision (proposed by ${String(prior.proposedBy)})`,
      { by: prior.proposedBy, at: prior.proposedAt }
    );
  }

  const narrowing = narrowingOf(targetType, fieldName, existingFieldDef, fieldSpec, suppliedMap);
  const gated = await deps.registryStore.isGatedNow(deps.namespace);
  // In a gated namespace the rewrite waits for approval, so only what needs
  // no stored rows is checked now.
  if (narrowing !== null && gated) {
    assertValueMapShape(narrowing.newEnum, narrowing.map);
  }
  // Migrate BEFORE the proposal row or the narrowing below exists: a map
  // that refuses (unmapped values, illegal targets) is an authoring error
  // and must fail before anything is recorded.
  const migration =
    narrowing !== null && !gated
      ? await rewrite(deps, args.dataset, targetType, fieldName, narrowing)
      : null;

  // Step 4 — write the FieldProposal row (applied=false; `awaiting` in a
  // gated namespace). Engine path runs through autoCRUD; fallback path
  // raw-writes.
  const proposedAt = new Date();
  const initialParams: Record<string, unknown> = {
    targetType,
    fieldName,
    fieldSpecJson: JSON.stringify(fieldSpec),
    proposedBy,
    proposedAt,
    proposedReason,
    valueMapJson: suppliedMap === null ? null : JSON.stringify(suppliedMap),
    applied: false,
    appliedAt: null,
    resultingSchemaVersion: null,
    supersededByCode: false,
    archived: false,
    ...(gated ? { status: 'awaiting' } : {})
  };

  const binding = deps.registryStore.getBinding(deps.namespace);
  const engine = binding.engine;
  // The dataset assigns the proposal's id.
  const newId: Id | undefined =
    engine !== undefined
      ? // Trusted: steps 1-3 already authorised this proposal, a narrowing's
        // migration or shape check included.
        (
          await writeInTx(
            binding.registry,
            ctx,
            args,
            'createFieldProposal',
            initialParams,
            false,
            true
          )
        ).id
      : (await args.dataset.write('FieldProposal', [initialParams])).ids[0];
  if (newId === undefined) throw new Error('dataset.write did not return an id for FieldProposal');

  if (gated) {
    // Awaiting approval: no rewrite, no registry change, no notification, no storage.
    const stored = (await args.dataset.read('FieldProposal', { id: newId })).rows[0];
    if (!stored) throw new Error(`FieldProposal row ${newId} not found after write`);
    return stored;
  }
  // Step 8 — return the applied row, carrying the migration summary when
  // the destructive path ran.
  return withMigration(
    await installField(deps, ctx, args, { ...initialParams, id: newId }),
    migration
  );
}

/**
 * The checks that are about the world, not the caller: the target type still
 * registered, every crossRef target still a stored type, and the field not
 * there already as proposed. Whether the proposer could read a target was
 * decided when it proposed.
 *
 * @throws ProposalError `unknown_type`, `invalid_field_spec` or `field_already_exists`
 */
export function assertFieldStillApplies(deps: ProposeFieldResolverDeps, row: Row): void {
  const { targetType, fieldName, fieldSpec } = storedField(row);
  const existing = targetEntry(deps, targetType).fields[fieldName];
  assertValidFieldProposal(
    targetType,
    fieldName,
    fieldSpec,
    crossRefTargetCheck(
      deps.registryStore,
      deps.namespace,
      (ns, type) => deps.registryStore.ownsType(ns, type),
      () => true
    )
  );
  if (existing !== undefined && sameSpec(existing, fieldSpec)) {
    throw new ProposalError(
      'field_already_exists',
      `Field '${fieldName}' on '${targetType}' already exists as proposed`,
      { targetType, fieldName }
    );
  }
}

/**
 * Applies the stored FieldProposal `row`: when the row has a value map and
 * the field it narrows exists, checks the map's shape and runs the rewrite;
 * then steps 5 to 8. Returns the row, with `migration` when a rewrite ran.
 * The caller holds the field's proposal lock and has run
 * {@link assertFieldStillApplies}. The migration's counts, and the message and
 * details of a rewrite that refuses, quote stored values, so a caller that
 * cannot read the namespace gets the applied row without `migration`, and a
 * refusal's code alone.
 *
 * @throws ProposalError `destructive_change_required` when the field now
 *   exists with another spec and the row has no map that narrows it, or
 *   `invalid_params` when the map's shape is wrong
 * @throws ResolverFrameError `unmapped_source_values`,
 *   `target_outside_new_vocabulary`, `target_violates_current_gate` or
 *   `verification_failed` when the rewrite refuses
 */
export async function applyFieldRow(
  deps: ProposeFieldResolverDeps,
  ctx: RequestContext,
  args: ResolverArgs & { dataset: Dataset },
  row: Row,
  decision?: Decision
): Promise<Row> {
  const { targetType, fieldName, fieldSpec, valueMap } = storedField(row);
  const fields = targetEntry(deps, targetType).fields;
  const existing = fields[fieldName];
  // The type may have gained a clashing field since this one was proposed.
  if (existing === undefined) assertStorableFieldName(fieldName, Object.keys(fields));
  const narrowing = narrowingOf(targetType, fieldName, existing, fieldSpec, valueMap);
  const readable = canReadNamespace(ctx.identity, deps.namespace);
  let migration: MigrationResult | null = null;
  if (narrowing !== null) {
    // A new field's map was not checked at propose; this field may exist now.
    assertValueMapShape(narrowing.newEnum, narrowing.map);
    try {
      migration = await rewrite(deps, args.dataset, targetType, fieldName, narrowing);
    } catch (err) {
      if (!(err instanceof MigrationError)) throw err;
      throw new ResolverFrameError(
        err.code,
        readable ? err.message : `the value map cannot rewrite the stored values (${err.code})`,
        readable ? err.details : {}
      );
    }
  }
  return withMigration(
    await installField(deps, ctx, args, row, decision),
    readable ? migration : null
  );
}

/**
 * Steps 5 to 7 for the stored FieldProposal `row`: adds the field to the live
 * registry, marks the row applied with `status: 'applied'` and `decision`
 * when given, notifies peers, prepares storage. Returns the row as stored.
 */
async function installField(
  deps: ProposeFieldResolverDeps,
  ctx: RequestContext,
  args: ResolverArgs & { dataset: Dataset },
  row: Row,
  decision?: Decision
): Promise<Row> {
  const { targetType, fieldName, fieldSpec } = storedField(row);
  const newId = row.id;
  const binding = deps.registryStore.getBinding(deps.namespace);
  const engine = binding.engine;

  // Step 5 — apply the field to the live registry
  try {
    applyUntilRollback(
      args,
      binding.registry,
      () =>
        applyFieldProposal({
          namespace: deps.namespace,
          targetType,
          fieldName,
          fieldSpec,
          registryStore: deps.registryStore,
          dataset: deps.dataset,
          edges: deps.edges
        }),
      () => binding.invalidateSchemaCaches?.()
    );
  } catch (cause) {
    throw new ProposalError(
      'field_already_exists',
      `Could not apply field '${fieldName}' to '${targetType}': ${cause instanceof Error ? cause.message : String(cause)}`,
      {},
      { cause }
    );
  }

  // Step 6 — mark the row as applied, stamping the schemaVersion that
  // RESULTED from the step-5 apply: the registry is already mutated, so the
  // engine's schema (published coined words included) reads the post-apply
  // state, as publishSchema does where no engine is wired.
  const now = new Date();
  const resultingSchemaVersion = (
    engine?.schemaFor(deps.namespace) ?? publishSchema(binding.registry)
  ).schemaVersion;
  const applied = {
    applied: true,
    appliedAt: now,
    resultingSchemaVersion,
    status: 'applied',
    ...decision
  };
  if (engine !== undefined) {
    // Trusted, and past the update policy: the propose or approve call has
    // already authorised this proposal.
    await writeInTx(
      binding.registry,
      ctx,
      args,
      'updateFieldProposal',
      { id: newId, ...applied },
      true,
      true
    );
  }
  const readBack = await args.dataset.read('FieldProposal', { id: newId });
  const rawRow = readBack.rows[0];
  if (!rawRow) {
    throw new Error(`FieldProposal row ${newId} not found after write`);
  }
  let appliedRow: Row;
  if (engine !== undefined) {
    appliedRow = rawRow;
  } else {
    appliedRow = { ...rawRow, ...applied };
    await args.dataset.write('FieldProposal', [appliedRow]);
  }

  // Step 7 — notify
  await notifyAfterCommit(args, () =>
    deps.pubsub.notify(deps.channelFor(deps.namespace), String(newId))
  );
  ensureStorageAfterCommit(
    args.afterTx,
    deps.dataset,
    targetType,
    engine,
    deps.registryStore.storage
  );
  return appliedRow;
}
