/**
 * `_system` namespace wire-up. Spec §5.12.
 *
 * Registers `Key`, `Invite`, `AuditEvent` and the enum-verdict type with
 * admin-gated autoCRUD. Returns a live `KeyRegistry` whose cache is
 * synchronously updated by `Key` create/update/delete/purge.
 *
 * Invalidation strategy: we wrap the `Registry` surface that
 * `installAutoCrud` writes into. The `Key` mutations get their resolver
 * replaced by a thin wrapper that awaits the underlying resolver, then calls
 * `registry.install(row)` (create/update) or `registry.evict(kid)`
 * (delete/purge), and returns the original value.
 *
 * Admin policy: every registered resolver gets
 * `and(requireCapability(adminCapability), requireNamespace('_system'))`. A
 * deployment's token must carry BOTH the admin claim AND a namespace grant
 * that covers `_system`. The per-frame engine gate already enforces the ns
 * check once a frame lands, but the policy copy makes `_system` safe against
 * any future resolver-direct call path.
 *
 * Algorithm guard: `createKey` and `updateKey` fail fast with a
 * `ResolverFrameError` when `params.algorithm` is missing or unknown
 * (`unsupported_algorithm`), is HS256 (`hmac_not_allowed`), is outside the
 * deployment's accepted set (`algorithm_not_accepted`), or does not match the
 * PEM (`algorithm_key_mismatch`); a private-key PEM is `invalid_public_key` and
 * an RSA key under 2048 bits is `weak_public_key`. The same pre-write refuses
 * a kid or a name that `keyTextProblem` names (`invalid_kid`,
 * `invalid_key_name`). The engine surfaces each as
 * an envelope error with that `code` (HTTP 200, `envelope.errors`), rather than
 * the generic `resolver_error` a plain Error would produce. Done in a resolver
 * pre-write rather than a policy because the check is value-dependent
 * (algorithm is a param on the frame, not a property of the identity) and
 * the client deserves a dedicated code to branch on.
 */

import { ResolverFrameError } from '@mnmal-ai/substrate-core';
import {
  algorithmOfKey,
  allowVerbs,
  and,
  decodeList,
  denyVerbs,
  grantEntryError,
  isActiveAdminKeyRow,
  isKeyRowAlgorithm,
  type JwtAlgorithm,
  KEY_ROW_ALGORITHMS,
  keyFingerprint,
  keyMatchesAlgorithm,
  newlyGrantedPairs,
  or,
  parseGrantEntries,
  requireCapability,
  requireNamespace
} from '@mnmal-ai/substrate-policy';
import { type AutoCrudResolver, installAutoCrud, resolveIdentity } from '@mnmal-ai/substrate-sdk';
import type {
  Dataset,
  EdgesStore,
  FieldDef,
  IndexDecl,
  Policy,
  Registry,
  RequestContext,
  ResolverArgs,
  Row,
  WriteRow
} from '@mnmal-ai/substrate-types';
import { createKeyedMutex, grantedIn, grantOf } from '@mnmal-ai/substrate-types';
import type { StoreProfileName } from '../advisor/profiles.js';
import { type CreateKeyRegistryOptions, createKeyRegistry, type KeyRegistry } from './registry.js';
import {
  grantProblem,
  keyTextProblem,
  kidProblem,
  MIN_RSA_MODULUS_BITS,
  readPublicKey
} from './routes/shared.js';
import {
  ADVISOR_STATE_FIELDS,
  ADVISOR_STATE_TYPE,
  AUDIT_EVENT_FIELDS,
  AUDIT_EVENT_TYPE,
  type AuditEventKind,
  ENUM_VERDICT_FIELDS,
  ENUM_VERDICT_TYPE,
  INDEX_RECOMMENDATION_FIELDS,
  INDEX_RECOMMENDATION_TYPE,
  INVITE_FIELDS,
  INVITE_TYPE,
  KEY_FIELDS,
  KEY_INDEXES,
  KEY_TYPE,
  STORE_PROFILE_FIELDS,
  STORE_PROFILE_ID,
  STORE_PROFILE_TYPE,
  SYSTEM_NAMESPACE
} from './types.js';

/** The capability that changes indexes: the store profile and index recommendations. */
export const INDEX_CAPABILITY = 'substrate.index';

/**
 * Capability that, held on `_system` without admin, allows `createInvite` and
 * nothing else there: an invite no wider than the caller's own grant.
 */
export const INVITE_CAPABILITY = 'substrate.invite';

/** Longest life of an invite minted under {@link INVITE_CAPABILITY}. */
export const DELEGATED_INVITE_MAX_TTL_MS = 86_400_000;

/** Advisory-lock key held by key writes that can remove an admin. */
const KEY_WRITE_LOCK = 'substrate-system:key-write';

export interface InstallSystemNamespaceOptions {
  registry: Registry;
  dataset: Dataset;
  edges: EdgesStore;
  /**
   * Capability name that grants admin on `_system`. Matches the binary's
   * `SUBSTRATE_ADMIN_CAPABILITY` env var; defaults to the literal `'admin'` when
   * the env var is unset.
   */
  adminCapability?: string;
  /** Forwarded to `createKeyRegistry`. */
  now?: () => Date;
  onWarn?: CreateKeyRegistryOptions['onWarn'];
  /**
   * Forwarded to `createKeyRegistry` — opt-in periodic re-prime interval
   * (ms) that bounds cross-instance revocation staleness.
   * Omit / non-positive → disabled.
   */
  reprimeIntervalMs?: number;
  /** Seeds the `StoreProfile` row when it does not exist yet. Default `personal`. */
  storeProfile?: StoreProfileName;
  /** Algorithms a `Key` write may carry. Omitted: every key-row algorithm. */
  acceptedAlgorithms?: ReadonlySet<JwtAlgorithm>;
}

export interface InstalledSystemNamespace {
  /** The `KeyRegistry` tied to this namespace's dataset. */
  keyRegistry: KeyRegistry;
}

/**
 * Wrap a `Registry` so `register` AND `replace` calls for the configured
 * mutation names route their resolver through `wrap(resolver, mutationName)`.
 * Other type names pass through untouched. `get` is a transparent passthrough.
 * A wrapped entry loses its `batch` resolver, so arrays reach the interceptor.
 *
 * This is the seam autoCRUD writes into — we cannot modify the resolver after
 * the fact because `Registry.register` throws on duplicates. `replace` is
 * wrapped too so live type extension (e.g. via `applyFieldProposal`) won't
 * silently drop the wrapper.
 */
function wrapRegistryMutations(
  registry: Registry,
  interceptors: Record<string, (base: AutoCrudResolver) => AutoCrudResolver>
): Registry {
  const keyName = (key: Parameters<Registry['register']>[0]): string =>
    typeof key === 'string' ? key : key.name;

  type Input = Parameters<Registry['register']>[1];
  const wrapInput = (name: string, input: Input): Input => {
    const interceptor = interceptors[name];
    if (interceptor === undefined) return input;
    // Drop autoCRUD's `batch`: a mutate array would call it directly and skip
    // the interceptor (#1953). Without it the engine runs each element through
    // the wrapped resolver, still inside the array's one transaction.
    const { batch: _batch, ...rest } = input;
    return {
      ...rest,
      // The interceptor's AutoCrudResolver shape is a structural subset of the
      // Registry resolver shape (no AsyncIterable). The cast is safe at
      // every callsite below — autoCRUD never registers stream resolvers.
      resolver: interceptor(input.resolver as AutoCrudResolver) as Input['resolver']
    };
  };

  return {
    register: (key, input): void => registry.register(key, wrapInput(keyName(key), input)),
    replace: (key, input): void => registry.replace(key, wrapInput(keyName(key), input)),
    get: (key) => registry.get(key),
    has: (key): boolean => registry.has(key),
    all: () => registry.all(),
    // Must be forwarded by hand: the member is optional, so omitting it compiles
    // but silently makes the `_system` published schema uncacheable.
    get epoch(): number | undefined {
      return registry.epoch;
    }
  };
}

/**
 * Pull the `id` out of an autoCRUD resolver return shape. Covers:
 *   - `Row` (create / update merged row) — `id` is a top-level field.
 *   - `{ id, deleted }` (delete) — same.
 *   - `{ id, purged }` (purge) — same.
 *   - `null` (update miss, delete miss) — no id to invalidate.
 *
 * Arrays and `ReadResult` shapes yield null.
 */
function extractIdForInvalidation(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return null;
  if (typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if ('rows' in obj) return null;
  const id = obj.id;
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

/**
 * Hand the registry the row the resolver just returned.
 *
 * NEVER re-read here: this runs inside the writing transaction, and a read can
 * miss the uncommitted write (evicting a just-created key) or return the stale
 * pre-update row (re-caching a revoked key as live). The resolver's return
 * value is already the full post-write row.
 */
function installFromResult(
  registry: KeyRegistry,
  result: unknown,
  kid: string,
  warn: CreateKeyRegistryOptions['onWarn']
): void {
  if (result === null || typeof result !== 'object') {
    warn?.('substrate_key_registry_uninstallable_result', { kid });
    return;
  }
  if (!registry.install(result as Row)) {
    warn?.('substrate_key_registry_malformed_row', { kid });
  }
}

/**
 * Returns the `kid` field of an autoCRUD resolver result when it is a
 * non-empty string, otherwise null. Delete results (`{ id, deleted }`) carry
 * no kid, so destructive ops must pre-read the row's kid.
 */
function extractKidForInvalidation(value: unknown): string | null {
  if (value !== null && typeof value === 'object') {
    const kid = (value as Record<string, unknown>).kid;
    if (typeof kid === 'string' && kid.length > 0) return kid;
  }
  return null;
}

/**
 * Resolve the actor `kid` for an audit emit. Identity carries `kid` when the
 * bearer token matched a keyed entry (dataset Key or a file entry with
 * an explicit kid). When identity or kid is absent, fall back to the subject
 * claim (`identity.id`). An emit with no resolvable actor is a boundary
 * violation — throw so the enclosing tx rolls back rather than persisting a
 * nameless audit row.
 */
function resolveActorKid(ctx: RequestContext): string {
  const identity = ctx.identity;
  if (identity !== null) {
    const kid = identity.kid;
    if (typeof kid === 'string' && kid.length > 0) return kid;
    if (typeof identity.id === 'string' && identity.id.length > 0) return identity.id;
  }
  throw new Error('AuditEvent: actorKid is empty — audit emit without a verified identity');
}

export interface AuditEmitInput {
  actorKid: string;
  kind: AuditEventKind;
  targetKid?: string | undefined;
  clientIp?: string | undefined;
  details: Record<string, unknown>;
  now: Date;
}

/**
 * Build the AuditEvent row. Shared between the interceptor emits (which
 * write via `args.dataset` to stay in-tx) and the route emits (which write via
 * the ambient dataset post-tx). The dataset assigns the `id`.
 */
export function buildAuditRow(input: AuditEmitInput): WriteRow {
  const row: WriteRow = {
    ts: input.now.toISOString(),
    actorKid: input.actorKid,
    kind: input.kind,
    targetKid: input.targetKid ?? null,
    clientIp: input.clientIp ?? null,
    details: input.details
  };
  return row;
}

/**
 * Write an audit event inside the active tx (interceptor path). `args.dataset`
 * is engine-injected with the tx-scoped handle; using it guarantees atomicity
 * with the wrapping mutation — if this throws, the tx rolls back and the
 * original mutation never commits.
 *
 * An emit failure propagates out of the interceptor, rolling back the entire
 * frame: audit-emit failure blocks the operation.
 */
async function emitAuditInTx(
  ctx: RequestContext,
  args: ResolverArgs,
  input: AuditEmitInput
): Promise<void> {
  const dataset = args.dataset;
  if (dataset === undefined) {
    // engine-invoked paths always supply `args.dataset`; a missing handle is
    // a direct-call unit-test scenario where audit emission is out of scope.
    // Treat as a boundary failure rather than silently skipping — audit
    // emission is SYNCHRONOUS by spec.
    throw new Error('AuditEvent: args.dataset is undefined — audit emit requires a tx handle');
  }
  // Pass the substrate auto-fill hint so `_metadata.createdBy` / `updatedBy`
  // land populated from the request identity rather than null.
  await dataset.write(AUDIT_EVENT_TYPE, [buildAuditRow(input)], {
    identity: resolveIdentity(ctx),
    now: ctx.now
  });
}

/**
 * Record a `destructive_op_refused` audit row when the kill switch refuses a
 * `_system` purge. The refusal rolls back the mutate it is part of, so the row
 * is written after that transaction settles (`args.afterTx`), through the
 * install closure's `_system` dataset; called outside a transaction, it is
 * written at once. The identity hint mirrors `emitAuditInTx` so
 * `_metadata.createdBy` lands populated.
 */
async function emitRefusalAudit(
  ctx: RequestContext,
  dataset: Dataset,
  args: ResolverArgs,
  surface: string,
  targetKid: string | undefined
): Promise<void> {
  const write = async (): Promise<void> => {
    await dataset.write(
      AUDIT_EVENT_TYPE,
      [
        buildAuditRow({
          actorKid: resolveActorKid(ctx),
          kind: 'destructive_op_refused',
          targetKid,
          clientIp: ctx.clientIp,
          details: { surface, params: args.params },
          now: ctx.now
        })
      ],
      { identity: resolveIdentity(ctx), now: ctx.now }
    );
  };
  if (args.afterTx !== undefined) args.afterTx(write);
  else await write();
}

/**
 * Check whether a bootstrap event has already been recorded for this dataset.
 * Idempotent across restarts — the first live key triggers one bootstrap event
 * and subsequent composes see the prior row and no-op.
 */
async function bootstrapEventExists(dataset: Dataset): Promise<boolean> {
  // Filter server-side on `kind`: an unfiltered page scan would miss the
  // bootstrap row once the table outgrows the page, causing duplicate emits.
  const res = await dataset.read(AUDIT_EVENT_TYPE, {
    where: { kind: { eq: 'bootstrap' } },
    limit: 1
  });
  return res.rows.length > 0;
}

/**
 * Emit a bootstrap audit event iff the dataset has ≥1 Key AND no prior
 * bootstrap event exists. Idempotent — safe to call on every compose(). First
 * boot with keys → one event. Subsequent boots → no-op. Empty dataset → no-op
 * (no actor to attribute to; bootstrap is synthesised lazily once keys exist).
 */
export async function backfillBootstrapAuditIfNeeded(dataset: Dataset): Promise<void> {
  if (await bootstrapEventExists(dataset)) return;
  const keysRead = await dataset.read(KEY_TYPE, { limit: 1 });
  const firstKey = keysRead.rows[0];
  if (firstKey === undefined) return;
  const kid = firstKey.kid;
  if (typeof kid !== 'string' || kid.length === 0) {
    throw new Error(`_system/Key row ${String(firstKey.id)} has no kid`);
  }
  const name = typeof firstKey.name === 'string' ? firstKey.name : '';
  // One instant for both the body's `ts` and `_metadata.createdAt`.
  const now = new Date();
  // Auto-fill hint so `_metadata.createdBy` mirrors `actorKid: 'bootstrap'`.
  await dataset.write(
    AUDIT_EVENT_TYPE,
    [
      buildAuditRow({
        // Attributed to the bootstrap process, not the key that happened to
        // exist first.
        actorKid: 'bootstrap',
        kind: 'bootstrap',
        details: { bootKeyKid: kid, bootKeyName: name },
        now
      })
    ],
    { identity: { kind: 'system', id: 'bootstrap' }, now }
  );
}

/**
 * Refuses a future `revokedAt`. The registry reads such a key as live until
 * then, but the live-kid unique index (partial on `revokedAt IS NULL`) reads
 * it as revoked, so a second live key for the kid would slip past the index.
 * Checked against the clock, not `ctx.now`, which predates a route's own stamp.
 */
function assertRevokedAtNotFuture(params: ResolverArgs['params']): void {
  const value = params?.revokedAt;
  if (value === undefined || value === null || value === '') return;
  const at = new Date(value as string | Date).getTime();
  if (at > Date.now()) {
    throw new ResolverFrameError(
      'invalid_params',
      'Key: revokedAt may not be in the future; revoke at the moment it should take effect',
      { field: 'revokedAt', supplied: value }
    );
  }
}

/**
 * Refuses a `Key` write whose kid or name `keyTextProblem` names. A create
 * checks both; an update checks a name it sets, and a kid never changes. Runs
 * before the write, so every path to the store shares the rule the routes apply.
 */
function assertKeyText(params: ResolverArgs['params'], creating: boolean): void {
  const kid = creating ? keyTextProblem('kid', params?.kid) : null;
  if (kid !== null) throw new ResolverFrameError('invalid_kid', `Key: ${kid}`, { field: 'kid' });
  const name = params?.name === undefined ? null : keyTextProblem('name', params.name);
  if (name !== null) {
    throw new ResolverFrameError('invalid_key_name', `Key: ${name}`, { field: 'name' });
  }
}

/**
 * Refuses a `Key` write whose algorithm is missing, unknown, symmetric, outside
 * the deployment's accepted set, or does not match the PEM's key type. Runs
 * inside the autoCRUD resolver's tx, so the throw rolls back the frame.
 */
function assertAllowedAlgorithm(
  params: ResolverArgs['params'],
  acceptedAlgorithms: ReadonlySet<JwtAlgorithm> | undefined
): void {
  const algorithm = params?.algorithm;
  const allowed = [...KEY_ROW_ALGORITHMS];
  if (algorithm === 'HS256') {
    throw new ResolverFrameError(
      'hmac_not_allowed',
      `Key: symmetric algorithms (HS256) are rejected at the store boundary; use ${allowed.join(' | ')}`,
      { field: 'algorithm', supplied: algorithm, allowed }
    );
  }
  if (!isKeyRowAlgorithm(algorithm)) {
    throw new ResolverFrameError(
      'unsupported_algorithm',
      `Key: params.algorithm is required and must be one of ${allowed.join(', ')}`,
      { field: 'algorithm', supplied: algorithm, allowed }
    );
  }
  if (acceptedAlgorithms !== undefined && !acceptedAlgorithms.has(algorithm)) {
    throw new ResolverFrameError(
      'algorithm_not_accepted',
      `Key: algorithm '${algorithm}' is outside this deployment's accepted set (${[...acceptedAlgorithms].join(', ')})`,
      { field: 'algorithm', supplied: algorithm, accepted: [...acceptedAlgorithms] }
    );
  }
  const pem = params?.publicKey;
  if (typeof pem === 'string') {
    const key = readPublicKey(pem);
    if (key === null) {
      throw new ResolverFrameError(
        'invalid_public_key',
        'Key: publicKey is not a readable public-key PEM (a private key is refused)',
        { field: 'publicKey' }
      );
    }
    const bits = key.asymmetricKeyDetails?.modulusLength;
    if (key.asymmetricKeyType === 'rsa' && (bits ?? 0) < MIN_RSA_MODULUS_BITS) {
      throw new ResolverFrameError(
        'weak_public_key',
        `Key: RSA publicKey is ${bits ?? 'unknown'} bits; at least ${MIN_RSA_MODULUS_BITS} are required`,
        { field: 'publicKey' }
      );
    }
    if (!keyMatchesAlgorithm(algorithm, key)) {
      throw new ResolverFrameError(
        'algorithm_key_mismatch',
        `Key: publicKey is ${key.asymmetricKeyType ?? 'unknown'}, which does not match algorithm '${algorithm}'`,
        { field: 'algorithm', supplied: algorithm }
      );
    }
  }
}

export async function installSystemNamespace(
  opts: InstallSystemNamespaceOptions
): Promise<InstalledSystemNamespace> {
  const adminCapability = opts.adminCapability ?? 'admin';
  const adminGate: Policy = and(
    requireCapability(adminCapability),
    requireNamespace(SYSTEM_NAMESPACE)
  );

  const keyRegistryOpts: CreateKeyRegistryOptions = { dataset: opts.dataset };
  if (opts.now !== undefined) keyRegistryOpts.now = opts.now;
  if (opts.onWarn !== undefined) keyRegistryOpts.onWarn = opts.onWarn;
  if (opts.reprimeIntervalMs !== undefined) {
    keyRegistryOpts.reprimeIntervalMs = opts.reprimeIntervalMs;
  }
  const keyRegistry = createKeyRegistry(keyRegistryOpts);

  // --- Key ---
  //
  // Wrap create/update/delete/purge so the cache stays coherent with the
  // dataset. The list/get paths don't mutate, so they pass through untouched.
  //
  // Audit-trail emission: `createKey` and `updateKey` emit a `AuditEvent` inside the SAME tx —
  // `args.dataset` is the tx handle, so the audit row either lands with the
  // key write or both roll back on an emit failure. `ctx.clientIp` is
  // populated by the HTTP route's `buildContext` with trust gating already
  // applied; interceptors read it verbatim (never re-apply XFF rules).
  //
  // Guards that hold whoever the caller is. The key verbs are reachable
  // through plain `mutate` as well as the `/_system/keys` routes and the CLI,
  // so these run here, in the write's own transaction: a stored grant must
  // parse (the verifier skips a key whose grant does not, so it would verify
  // nothing), and no write may leave zero active admins. The confirmable gates (`widen`,
  // `allowAdmin`) stay with the routes and CLI that offer the confirmation.
  const keysFor = async (args: ResolverArgs): Promise<Array<Row>> =>
    // Unpaged on purpose: a partial table silently weakens the lockout count.
    (await (args.dataset ?? opts.dataset).read(KEY_TYPE, {})).rows;
  const assertGrantParses = (row: Record<string, unknown>): void => {
    const err = grantEntryError(decodeList(row.namespaces), decodeList(row.capabilities));
    if (err !== null) {
      throw new ResolverFrameError(
        'invalid_grant_entry',
        `${err} — each entry is '<namespace>' or '<namespace>:<cap>[+<cap>...]'.`
      );
    }
  };
  const assertAdminSurvives = (rows: Array<Row>, targetId: unknown, next: Row | null): void => {
    const isAdmin = (r: Row): boolean => isActiveAdminKeyRow(r, adminCapability);
    const after = [...rows.filter((r) => r.id !== targetId), ...(next === null ? [] : [next])];
    if (rows.some(isAdmin) && !after.some(isAdmin)) {
      throw new ResolverFrameError(
        'last_active_admin',
        'refusing a key write that would leave no active admin key — rotate instead via `substrate-admin rotate`.'
      );
    }
  };
  // Serialises key writes that can remove an admin, so two concurrent revokes
  // cannot each count the other's admin as still live. On a tx-bound pg
  // dataset the lock is held until commit; the local mutex covers datasets
  // without one.
  const localKeyLock = createKeyedMutex();
  /**
   * Brings `kid`'s cache entry in line with the store once the key write
   * commits, by re-reading its committed rows; nothing happens on rollback.
   * Each refresh reads at the time it runs and refreshes of one kid run one at
   * a time, so callbacks that finish out of order still end on the newest
   * committed state. If the re-read fails, the kid is evicted. With no
   * surrounding transaction, `direct` applies the written row at once.
   */
  const refreshLock = createKeyedMutex();
  const syncKid = (args: ResolverArgs, kid: string, direct: () => void): void => {
    if (args.afterTx === undefined) {
      direct();
      return;
    }
    args.afterTx(async ({ committed }) => {
      if (!committed) return;
      try {
        await refreshLock(kid, () => keyRegistry.refresh(kid));
      } catch (err) {
        // A failed re-read fails closed: the kid stays out of the cache until the next reload.
        keyRegistry.evict(kid);
        throw err;
      }
    });
  };
  const lockedKeyWrite =
    (fn: AutoCrudResolver): AutoCrudResolver =>
    (ctx, args) => {
      const ds = args.dataset ?? opts.dataset;
      const run = () => fn(ctx, args);
      return ds.withAdvisoryLock !== undefined
        ? ds.withAdvisoryLock(KEY_WRITE_LOCK, run)
        : localKeyLock(KEY_WRITE_LOCK, run);
    };
  const isLive = (row: Row | undefined): boolean =>
    row !== undefined && row.revokedAt == null && row._deletedAt == null;

  /**
   * `updateKey { id, publicKey, algorithm? }`: replaces a live key's material,
   * keeping its kid and grant. The target is revoked BEFORE the new row is
   * inserted, because the live-kid unique index is checked per statement.
   * Runs under the key-write lock, in the frame's transaction.
   */
  const rekey = async (
    ctx: RequestContext,
    args: ResolverArgs,
    base: AutoCrudResolver
  ): Promise<Row> => {
    const params = args.params ?? {};
    const extra = Object.keys(params).filter(
      (k) => params[k] !== undefined && k !== 'id' && k !== 'publicKey' && k !== 'algorithm'
    );
    if (extra.length > 0) {
      throw new ResolverFrameError(
        'rekey_exclusive',
        `Key: a re-key changes only publicKey and algorithm; send ${extra.join(', ')} in a separate update`,
        { fields: extra }
      );
    }
    const rows = await keysFor(args);
    const target = rows.find((r) => r.id === params.id);
    if (target === undefined || !isLive(target)) {
      throw new ResolverFrameError(
        'key_not_live',
        `Key: '${String(params.id)}' is not a live key; only a live key can be re-keyed`
      );
    }
    const pem = params.publicKey;
    const key = typeof pem === 'string' ? readPublicKey(pem) : null;
    if (typeof pem !== 'string' || key === null) {
      throw new ResolverFrameError(
        'invalid_public_key',
        'Key: publicKey is not a readable public-key PEM (a private key is refused)',
        { field: 'publicKey' }
      );
    }
    // From the NEW key: the stored algorithm describes the key being replaced.
    const algorithm = params.algorithm ?? algorithmOfKey(key);
    assertAllowedAlgorithm({ algorithm, publicKey: pem }, opts.acceptedAlgorithms);

    // The target's own fields carry over; server-managed `_` fields are the new row's own.
    const { id: _id, publicKey: oldPem, algorithm: oldAlgorithm, revokedAt: _r, ...rest } = target;
    const kept = Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith('_')));
    const next: WriteRow = { ...kept, algorithm, publicKey: pem, revokedAt: null };
    assertAdminSurvives(rows, target.id, next as Row);
    const actorKid = resolveActorKid(ctx);

    await base(ctx, { ...args, params: { id: target.id, revokedAt: ctx.now.toISOString() } });
    const ds = args.dataset ?? opts.dataset;
    const written = await ds.write(KEY_TYPE, [next], {
      identity: resolveIdentity(ctx),
      now: ctx.now
    });
    const row = written.rows[0] ?? { ...next, id: written.ids[0] };
    args.onWrite?.({
      ns: ds.namespace,
      type: KEY_TYPE,
      id: row.id as Row['id'],
      operation: 'create',
      row: row as Row
    });
    const kid = String(target.kid);
    await emitAuditInTx(ctx, args, {
      actorKid,
      kind: 'key_rekeyed',
      targetKid: kid,
      clientIp: ctx.clientIp,
      details: {
        oldAlgorithm,
        newAlgorithm: algorithm,
        oldFingerprint: typeof oldPem === 'string' ? keyFingerprint(oldPem) : null,
        newFingerprint: keyFingerprint(pem)
      },
      now: ctx.now
    });
    syncKid(args, kid, () => installFromResult(keyRegistry, row, kid, opts.onWarn));
    return row as Row;
  };

  const keyInterceptors: Record<string, (base: AutoCrudResolver) => AutoCrudResolver> = {
    createKey: (base) =>
      lockedKeyWrite(async (ctx: RequestContext, args: ResolverArgs) => {
        assertKeyText(args.params, true);
        assertAllowedAlgorithm(args.params, opts.acceptedAlgorithms);
        assertGrantParses(args.params ?? {});
        assertRevokedAtNotFuture(args.params);
        // Checked under the lock, so of two concurrent registrations of one kid
        // the second sees the first (the pg unique index would refuse it as 500).
        const newKid = args.params?.kid;
        if (
          isLive(args.params as Row) &&
          (await keysFor(args)).some((r) => r.kid === newKid && isLive(r))
        ) {
          throw new ResolverFrameError(
            'kid_already_live',
            `kid '${String(newKid)}' is already registered and live — rotate or revoke it before re-registering`
          );
        }
        const result = await base(ctx, args);
        const kid = extractKidForInvalidation(result);
        if (kid !== null) {
          const params = args.params ?? {};
          await emitAuditInTx(ctx, args, {
            actorKid: resolveActorKid(ctx),
            kind: 'key_created',
            targetKid: kid,
            clientIp: ctx.clientIp,
            details: {
              name: params.name,
              capabilities: params.capabilities,
              namespaces: params.namespaces
            },
            now: ctx.now
          });
          syncKid(args, kid, () => installFromResult(keyRegistry, result, kid, opts.onWarn));
        }
        return result;
      }),
    updateKey: (base) =>
      lockedKeyWrite(async (ctx: RequestContext, args: ResolverArgs) => {
        assertKeyText(args.params, false);
        if (args.params?.publicKey !== undefined) return rekey(ctx, args, base);
        if (args.params?.kid !== undefined) {
          throw new Error('Key.kid is immutable; rotate or re-register instead of changing kid');
        }
        assertRevokedAtNotFuture(args.params);
        const params = args.params ?? {};
        const rows = await keysFor(args);
        const target = rows.find((r) => r.id === params.id);
        // Only enforce algorithm if the update touches it — a revoke (which only
        // sets `revokedAt`) must never fail on the algorithm policy. The merged
        // row is checked, so an algorithm-only change is matched against the
        // stored key. A new `publicKey` is a re-key, handled above.
        if (params.algorithm !== undefined) {
          assertAllowedAlgorithm({ ...target, ...params }, opts.acceptedAlgorithms);
        }
        if (target !== undefined) {
          const next = { ...target, ...params } as Row;
          // Only a grant the caller supplies is checked: a stored grant that no
          // longer parses must stay revocable.
          if (params.namespaces !== undefined || params.capabilities !== undefined) {
            assertGrantParses(next);
          }
          assertAdminSurvives(rows, target.id, next);
        }
        // Decided before the write: a dataset may hand back the stored row itself.
        const wasLive = isLive(target);
        const result = await base(ctx, args);
        const kid = extractKidForInvalidation(result);
        // A rotated kid keeps its revoked rows beside the live one, and the
        // cache is keyed by kid: writing an already-revoked row through would
        // overwrite the live key.
        if (kid !== null && wasLive) {
          // Emit `key_revoked` when the update frame sets a non-empty
          // `revokedAt`. There is no prior-value probe, so re-setting an
          // already-revoked key emits a redundant event. Other updates skip it.
          const revokedAt = args.params?.revokedAt;
          if (revokedAt !== undefined && revokedAt !== null && revokedAt !== '') {
            await emitAuditInTx(ctx, args, {
              actorKid: resolveActorKid(ctx),
              kind: 'key_revoked',
              targetKid: kid,
              clientIp: ctx.clientIp,
              details: { revokedAt },
              now: ctx.now
            });
          }
          syncKid(args, kid, () => installFromResult(keyRegistry, result, kid, opts.onWarn));
        }
        return result;
      }),
    deleteKey: (base) =>
      lockedKeyWrite(async (ctx: RequestContext, args: ResolverArgs) => {
        // Pre-read the kid BEFORE delete: the result only carries { id, deleted },
        // and the cache is keyed by the kid FIELD, which can differ from the row
        // id. A pre-read row with no kid is malformed — skip eviction.
        const targetId = typeof args.params?.id === 'string' ? args.params.id : undefined;
        let kidToEvict: string | null = null;
        if (targetId !== undefined) {
          const rows = await keysFor(args);
          const target = rows.find((r) => r.id === targetId);
          assertAdminSurvives(rows, targetId, null);
          // Evict only for the live row: the kid's other rows are revoked history.
          if (isLive(target)) kidToEvict = extractKidForInvalidation(target);
        }
        const result = await base(ctx, args);
        const evicted = kidToEvict;
        if (evicted !== null) syncKid(args, evicted, () => keyRegistry.evict(evicted));
        return result;
      }),
    purgeKey: (base) =>
      lockedKeyWrite(async (ctx: RequestContext, args: ResolverArgs) => {
        // Pre-read the kid BEFORE purge, as for deleteKey. If the kill
        // switch refuses, nothing was deleted and the catch below skips the
        // evict.
        const targetId = typeof args.params?.id === 'string' ? args.params.id : undefined;
        let kidToEvict: string | null = null;
        if (targetId !== undefined) {
          const ds = args.dataset ?? opts.dataset;
          const { rows } = await ds.read(KEY_TYPE, { id: targetId, includeDeleted: true });
          assertAdminSurvives(await keysFor(args), targetId, null);
          // As for deleteKey: a revoked or soft-deleted row is not the cached one.
          if (isLive(rows[0])) kidToEvict = extractKidForInvalidation(rows[0]);
        }
        try {
          const result = await base(ctx, args);
          const evicted = kidToEvict;
          if (evicted !== null) syncKid(args, evicted, () => keyRegistry.evict(evicted));
          return result;
        } catch (err) {
          // Kill-switch refusal: emit `destructive_op_refused` BEFORE re-throw so
          // the engine surfaces the envelope error to the client. The re-throw
          // is load-bearing — without it the client sees a successful no-op.
          if (err instanceof ResolverFrameError && err.code === 'destructive_ops_disabled') {
            // targetKid is the key's KID, not the row UUID; a kid-less row
            // surfaces as undefined rather than mislabelling the row id.
            const targetKid = kidToEvict ?? undefined;
            await emitRefusalAudit(ctx, opts.dataset, args, 'purge_substrate_key', targetKid);
          }
          throw err;
        }
      })
  };

  const wrappedForSubstrateKey = wrapRegistryMutations(opts.registry, keyInterceptors);
  installAutoCrud(wrappedForSubstrateKey, KEY_TYPE, opts.dataset, opts.edges, {
    fields: KEY_DEF.fields,
    indexes: KEY_DEF.indexes,
    policy: adminGate,
    purgeable: true,
    adminCapability
  });

  // --- Invite ---
  //
  // No cache to keep coherent. `createInvite` emits an `invite_created`
  // event inside the same tx as the insert. The `/invites` route dispatches
  // through `engine.mutate(createInvite)`, so this interceptor is the
  // single emit site — the route must not emit too.
  //
  // A redeemed invite becomes a key row, so an invite's grant passes the checks
  // `POST /_system/invites` runs, whichever way it arrives. `allowAdmin` is the
  // admin opt-in and is stripped before the write; it is not a stored field.
  const assertInviteGrant = (row: Record<string, unknown>, allowAdmin: unknown): void => {
    const problem = grantProblem(
      decodeList(row.namespaces),
      decodeList(row.capabilities),
      adminCapability,
      allowAdmin === true
    );
    if (problem !== null) throw new ResolverFrameError(problem.code, problem.message);
  };
  // What a caller holding `substrate.invite` but not admin may mint. An identity
  // with no grant claim is a direct call or the system actor, and is not held to it.
  // Returns whether the caller is such a holder.
  const assertDelegatedInvite = (
    ctx: RequestContext,
    row: Record<string, unknown>,
    allowAdmin: unknown
  ): boolean => {
    const held = grantOf(ctx.identity);
    if (held === null || grantedIn(held, SYSTEM_NAMESPACE).includes(adminCapability)) return false;
    const refuse = (message: string): never => {
      throw new ResolverFrameError('invite_exceeds_grant', message);
    };
    const wanted = parseGrantEntries(decodeList(row.namespaces), decodeList(row.capabilities));
    const caps = [...wanted.values()];
    if (
      allowAdmin === true ||
      wanted.has(SYSTEM_NAMESPACE) ||
      // A wildcard reaches `_system` without naming it.
      wanted.has('*') ||
      caps.some((c) => c.has(adminCapability) || c.has(INVITE_CAPABILITY))
    ) {
      refuse(
        `a key without '${adminCapability}' cannot mint an invite that names '${SYSTEM_NAMESPACE}' or '*', or confers '${adminCapability}' or '${INVITE_CAPABILITY}'`
      );
    }
    const extra = newlyGrantedPairs(
      held,
      Object.fromEntries([...wanted].map(([ns, c]) => [ns, [...c]]))
    );
    if (extra.length > 0) {
      refuse(`the invite grants what the minting key does not hold: ${extra.join(', ')}`);
    }
    const expires = new Date(row.expiresAt as string | Date).getTime();
    // Written so a missing or unreadable expiry is refused too.
    if (!(expires - ctx.now.getTime() <= DELEGATED_INVITE_MAX_TTL_MS)) {
      refuse(
        `an invite minted without '${adminCapability}' must expire within ${DELEGATED_INVITE_MAX_TTL_MS}ms (24 hours)`
      );
    }
    return true;
  };
  const inviteInterceptors: Record<string, (base: AutoCrudResolver) => AutoCrudResolver> = {
    // Under the key-write lock, so the kid checks below hold against a
    // concurrent mint or key write.
    createInvite: (base) =>
      lockedKeyWrite(async (ctx: RequestContext, args: ResolverArgs) => {
        const { allowAdmin, ...params } = args.params ?? {};
        assertInviteGrant(params, allowAdmin);
        const delegated = assertDelegatedInvite(ctx, params, allowAdmin);
        if (params.kid != null) {
          const problem = kidProblem(params.kid);
          if (problem !== null) throw new ResolverFrameError(problem.code, problem.message);
          // A second invite for the kid would outlive the first one's key being revoked.
          // Read before the keys: a redemption that commits in between then shows as a key.
          if (delegated) {
            const pending = (await (args.dataset ?? opts.dataset).read(INVITE_TYPE, {})).rows.some(
              (r) =>
                r.kid === params.kid &&
                r.consumedAt == null &&
                new Date(r.expiresAt as string | Date).getTime() > ctx.now.getTime()
            );
            if (pending) {
              throw new ResolverFrameError(
                'kid_invite_pending',
                `kid '${String(params.kid)}' already has an unredeemed invite; wait for it to expire, or have a key with '${adminCapability}' delete it`
              );
            }
          }
          const holders = (
            delegated
              ? (await (args.dataset ?? opts.dataset).read(KEY_TYPE, { includeDeleted: true })).rows
              : await keysFor(args)
          ).filter((r) => r.kid === params.kid);
          // Redeeming would be refused, so the invite is not minted.
          if (holders.some(isLive)) {
            throw new ResolverFrameError(
              'kid_already_live',
              `kid '${String(params.kid)}' is already registered and live — rotate or revoke it before inviting it`
            );
          }
          // A name that a key once held carries that key's history; only an admin reissues it.
          if (delegated && holders.length > 0) {
            throw new ResolverFrameError(
              'invite_exceeds_grant',
              `kid '${String(params.kid)}' has been registered before; only a key with '${adminCapability}' may reissue it`
            );
          }
        }
        const result = await base(ctx, { ...args, params });
        const inviteId = extractIdForInvalidation(result);
        if (inviteId !== null) {
          await emitAuditInTx(ctx, args, {
            actorKid: resolveActorKid(ctx),
            kind: 'invite_created',
            targetKid: inviteId,
            clientIp: ctx.clientIp,
            details: {
              capabilities: params.capabilities,
              namespaces: params.namespaces,
              expiresAt: params.expiresAt,
              ...(params.kid != null ? { kid: params.kid } : {})
            },
            now: ctx.now
          });
        }
        return result;
      }),
    updateInvite: (base) => async (ctx: RequestContext, args: ResolverArgs) => {
      const { allowAdmin, ...params } = args.params ?? {};
      // An invite's name is fixed at mint.
      if (params.kid !== undefined) {
        throw new ResolverFrameError(
          'invalid_kid',
          "an invite's kid cannot be changed; mint a new invite"
        );
      }
      // Only a grant the caller supplies is checked, as for `updateKey`.
      if (params.namespaces !== undefined || params.capabilities !== undefined) {
        const ds = args.dataset ?? opts.dataset;
        const target =
          typeof params.id === 'string'
            ? (await ds.read(INVITE_TYPE, { id: params.id })).rows[0]
            : undefined;
        assertInviteGrant({ ...target, ...params }, allowAdmin);
      }
      return base(ctx, { ...args, params });
    },
    purgeInvite: (base) => async (ctx: RequestContext, args: ResolverArgs) => {
      try {
        return await base(ctx, args);
      } catch (err) {
        // Kill-switch refusal: emit `destructive_op_refused`, then re-throw so
        // the engine surfaces the envelope error.
        if (err instanceof ResolverFrameError && err.code === 'destructive_ops_disabled') {
          const targetKid = typeof args.params?.id === 'string' ? args.params.id : undefined;
          await emitRefusalAudit(ctx, opts.dataset, args, 'purge_substrate_invite', targetKid);
        }
        throw err;
      }
    }
  };
  const wrappedForSubstrateInvite = wrapRegistryMutations(opts.registry, inviteInterceptors);
  // An admin does anything; a `substrate.invite` holder only creates, and the
  // `createInvite` interceptor bounds what it creates.
  const inviteGate: Policy = or(
    adminGate,
    and(
      requireCapability(INVITE_CAPABILITY),
      requireNamespace(SYSTEM_NAMESPACE),
      allowVerbs(['create'])
    )
  );
  installAutoCrud(wrappedForSubstrateInvite, INVITE_TYPE, opts.dataset, opts.edges, {
    fields: INVITE_DEF.fields,
    policy: inviteGate,
    purgeable: true,
    adminCapability
  });

  // --- AuditEvent ---
  //
  // Append-only audit trail. AutoCRUD installs the full CRUD
  // surface under the admin gate for operator compliance (e.g. purge when
  // retention becomes an issue); normal code paths never call update/delete —
  // interceptors and routes only ever emit via `create`.
  //
  // Kill-switch wiring: `purgeAuditEvent` is intercepted to emit a
  // `destructive_op_refused` audit row when `SUBSTRATE_HARD_DELETE=refuse`. Yes,
  // refusing-to-purge-an-audit-row writes another audit row — by design, the
  // refusal trail is itself audit-eligible. Cannot recurse: `emitRefusalAudit`
  // uses `dataset.write(...)` (a create, not a destructive op) so no gate fires.
  const auditInterceptors: Record<string, (base: AutoCrudResolver) => AutoCrudResolver> = {
    purgeAuditEvent: (base) => async (ctx: RequestContext, args: ResolverArgs) => {
      try {
        return await base(ctx, args);
      } catch (err) {
        if (err instanceof ResolverFrameError && err.code === 'destructive_ops_disabled') {
          const targetKid = typeof args.params?.id === 'string' ? args.params.id : undefined;
          await emitRefusalAudit(ctx, opts.dataset, args, 'purge_substrate_audit_event', targetKid);
        }
        throw err;
      }
    }
  };
  const wrappedForSubstrateAuditEvent = wrapRegistryMutations(opts.registry, auditInterceptors);
  installAutoCrud(wrappedForSubstrateAuditEvent, AUDIT_EVENT_TYPE, opts.dataset, opts.edges, {
    fields: AUDIT_EVENT_DEF.fields,
    policy: adminGate,
    purgeable: true,
    adminCapability
  });

  // --- EnumCheckVerdict ---
  //
  // Durable `substrate check-enums --record` verdicts, under the admin gate so
  // "verified" cannot be minted by anonymous callers. Upsert-by-key, not
  // append-only: one live verdict per (namespace, type, field), rewritten each
  // run. No interceptors: a purged verdict is restored by the next run.
  installAutoCrud(opts.registry, ENUM_VERDICT_TYPE, opts.dataset, opts.edges, {
    fields: ENUM_VERDICT_DEF.fields,
    policy: adminGate,
    purgeable: true,
    adminCapability
  });

  // --- StoreProfile, IndexRecommendation ---
  //
  // Read and changed by an admin, or by a holder of `substrate.index` on
  // `_system` (the operator or a designated reviewing agent). The advisor
  // writes recommendations through the dataset, not through these verbs.
  const indexGate: Policy = or(
    adminGate,
    and(requireCapability(INDEX_CAPABILITY), requireNamespace(SYSTEM_NAMESPACE))
  );
  installAutoCrud(opts.registry, STORE_PROFILE_TYPE, opts.dataset, opts.edges, {
    fields: STORE_PROFILE_DEF.fields,
    policy: indexGate,
    adminCapability
  });
  installAutoCrud(opts.registry, INDEX_RECOMMENDATION_TYPE, opts.dataset, opts.edges, {
    fields: INDEX_RECOMMENDATION_DEF.fields,
    policy: indexGate,
    purgeable: true,
    adminCapability
  });
  // Admins read the advisor's baseline; every write verb is refused for
  // everyone, so evidence behind a `remove` cannot be backdated by a caller.
  installAutoCrud(opts.registry, ADVISOR_STATE_TYPE, opts.dataset, opts.edges, {
    fields: ADVISOR_STATE_DEF.fields,
    policy: and(
      adminGate,
      denyVerbs(['create', 'update', 'delete'], 'AdvisorState is written by the index advisor only')
    ),
    adminCapability
  });
  // Seeded once: a profile changed live outlives the env var on restart.
  await opts.dataset.write(
    STORE_PROFILE_TYPE,
    [
      {
        id: STORE_PROFILE_ID,
        profile: opts.storeProfile ?? 'personal',
        updatedReason:
          opts.storeProfile === undefined ? 'default' : 'seeded from SUBSTRATE_STORE_PROFILE'
      }
    ],
    { insertOnly: true, identity: { kind: 'system', id: 'bootstrap' } }
  );

  // §5.12 bootstrap audit — idempotent across restarts. See
  // `backfillBootstrapAuditIfNeeded` for the ruleset. Fires after autoCRUD is
  // registered so a test-seeded dataset with pre-existing keys (but no audit
  // rows) gets its one-off bootstrap event lazily on first compose.
  await backfillBootstrapAuditIfNeeded(opts.dataset);

  return { keyRegistry };
}

/**
 * Prepend an explicit `id: string` field to the given field map. autoCRUD
 * treats `id` as always-present for query purposes, but we publish it into
 * the schema so clients can select it explicitly.
 */
function mergeIdField(fields: Record<string, FieldDef>): Record<string, FieldDef> {
  const idDef: FieldDef = { kind: 'scalar', type: 'string', indexed: true };
  // Object-spread order: a caller-declared `id` overrides this one.
  return { id: idDef, ...fields };
}

/** Each `_system` type's def, which `installAutoCrud` registers and `SYSTEM_TYPE_DEFS` lists. */
const KEY_DEF = { fields: /* @__PURE__ */ mergeIdField(KEY_FIELDS), indexes: KEY_INDEXES };
const INVITE_DEF = { fields: /* @__PURE__ */ mergeIdField(INVITE_FIELDS) };
const AUDIT_EVENT_DEF = { fields: /* @__PURE__ */ mergeIdField(AUDIT_EVENT_FIELDS) };
const ENUM_VERDICT_DEF = { fields: /* @__PURE__ */ mergeIdField(ENUM_VERDICT_FIELDS) };
const STORE_PROFILE_DEF = { fields: /* @__PURE__ */ mergeIdField(STORE_PROFILE_FIELDS) };
const INDEX_RECOMMENDATION_DEF = {
  fields: /* @__PURE__ */ mergeIdField(INDEX_RECOMMENDATION_FIELDS)
};
const ADVISOR_STATE_DEF = { fields: /* @__PURE__ */ mergeIdField(ADVISOR_STATE_FIELDS) };

/**
 * Each `_system` type's fields and declared indexes, as `installSystemNamespace`
 * registers them. A dataset that writes `_system` outside the engine (the admin
 * CLI) takes its type defs from here, so it creates each type's table as a boot
 * would: typed columns, and `Key`'s live-kid unique index. A test pins it to
 * the registry's entries both ways.
 */
export const SYSTEM_TYPE_DEFS: Readonly<
  Record<string, { fields: Record<string, FieldDef>; indexes?: IndexDecl[] }>
> = {
  [KEY_TYPE]: KEY_DEF,
  [INVITE_TYPE]: INVITE_DEF,
  [AUDIT_EVENT_TYPE]: AUDIT_EVENT_DEF,
  [ENUM_VERDICT_TYPE]: ENUM_VERDICT_DEF,
  [STORE_PROFILE_TYPE]: STORE_PROFILE_DEF,
  [INDEX_RECOMMENDATION_TYPE]: INDEX_RECOMMENDATION_DEF,
  [ADVISOR_STATE_TYPE]: ADVISOR_STATE_DEF
};

// Re-export Row so downstream modules that consume the install result but
// want row-shape typing don't need to cross-import from substrate-types.
export type { Row } from '@mnmal-ai/substrate-types';
