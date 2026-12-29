/**
 * Barrel re-exports for the `_system` namespace module. Spec §5.12.
 */

export {
  capabilitiesFor,
  checkRevocable,
  checkUpdatable,
  decodeList,
  encodeList,
  type Grant,
  grantCovers,
  grantEntriesConfer,
  grantEntryError,
  isActiveAdminKeyRow,
  type KeyMutationRefusal,
  type KeyUpdateRefusal,
  newlyGranted,
  parseGrantEntries,
  revokedAtIso
} from '@mnmal-ai/substrate-policy';
export { whoamiRoute } from '../routes/whoami.js';
export {
  BACKFILL_MAX_ROWS,
  type BackfillFieldRouteDeps,
  backfillFieldRoute,
  PROPOSAL_NOTE_FIELDS
} from './backfill-field.js';
export {
  type AuditEmitInput,
  buildAuditRow,
  DELEGATED_INVITE_MAX_TTL_MS,
  INDEX_CAPABILITY,
  INVITE_CAPABILITY,
  type InstalledSystemNamespace,
  type InstallSystemNamespaceOptions,
  installSystemNamespace,
  SYSTEM_TYPE_DEFS
} from './install.js';
export {
  type InviteSweepResult,
  type RunInviteSweepOptions,
  runInviteSweep
} from './invite-sweep.js';
export { type NormaliseVocabRouteDeps, normaliseVocabRoute } from './normalise-vocab.js';
export {
  createPromoteFieldsRunner,
  emitFieldEvents,
  type FieldEvent,
  PROMOTE_BATCH_ROWS,
  PROMOTE_LOCK_TIMEOUT_MS,
  type PromoteFieldsRunner,
  promoteFieldsRoute
} from './promote-fields.js';
export {
  type CreateRateLimiterOptions,
  createRateLimiter,
  type RateLimiter,
  type RateLimitResult
} from './rate-limit.js';
export {
  type CreateKeyRegistryOptions,
  createKeyRegistry,
  type KeyRecord,
  type KeyRegistry
} from './registry.js';
export { MIN_RSA_MODULUS_BITS } from './routes/shared.js';
export {
  extractClientIp,
  invitesRoute,
  type KeysRouteOptions,
  keyPatchRoute,
  keysRoute,
  kidProblem,
  registerRoute
} from './routes.js';
export {
  ADVISOR_STATE_FIELDS,
  ADVISOR_STATE_ID,
  ADVISOR_STATE_TYPE,
  AUDIT_EVENT_FIELDS,
  AUDIT_EVENT_KINDS,
  AUDIT_EVENT_TYPE,
  type AuditEventKind,
  ENUM_VERDICT_FIELDS,
  ENUM_VERDICT_TYPE,
  type IdentityDirectoryConfig,
  INDEX_RECOMMENDATION_FIELDS,
  INDEX_RECOMMENDATION_TYPE,
  INVITE_FIELDS,
  INVITE_TYPE,
  inviteRowId,
  isKeyAlgorithm,
  KEY_ALGORITHMS,
  KEY_FIELDS,
  KEY_INDEXES,
  KEY_TYPE,
  type KeyAlgorithm,
  STORE_PROFILE_FIELDS,
  STORE_PROFILE_ID,
  STORE_PROFILE_TYPE,
  SYSTEM_NAMESPACE
} from './types.js';
export {
  MigrationError,
  type MigrationPlan,
  type MigrationResult,
  type MigrationScan,
  migrateFieldValues,
  type Offender,
  planMigration,
  type ScanDeps,
  scanNonconforming,
  type ValueMap
} from './value-map-migration.js';
