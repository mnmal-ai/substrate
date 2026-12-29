# Changelog

Releases before 1.0.0-alpha.21 are recorded only in their GitHub release notes.

## 1.3.9 (2026-12-29)

### Changed

- **A named invite stops redeeming once a key has been registered for its kid after the mint.** `/register` only checked that the kid was not live, so an older invite for a kid redeemed again after that kid's key was revoked: with two invites for one kid, revoking the first one's key let the second bring the kid back. Such an invite is now refused 409 `invite_superseded` and stays unconsumed; mint a new invite to reissue the kid. An invite minted after the last key for its kid was registered redeems as before.

### Fixed

- **`updateMany` and `deleteMany` on a type with a policy test the filter again at the write.** They read the matches, ran the policy, then wrote those rows by id, so a row another writer moved out of the filter in between was still written: two concurrent calls with `where: { id, revision }` both returned `count: 1`. The write now tests `where` on each row under its lock, as it already did on a type with no policy, and the later call returns `count: 0`.

## 1.3.8 (2026-12-28)

### Added

- **A key can mint invites without holding admin.** A key that holds `mutate` and the new `substrate.invite` capability on `_system` may call `POST /substrate/v1/_system/invites` (or `createInvite`) and nothing else there: it cannot read, change or delete invites, or touch keys. Its invite must grant no more than the key's own grant, must not name `_system` or `*` or confer admin or `substrate.invite`, must not name a kid that any key has held before or that already has an unredeemed invite, and must expire within 24 hours; anything wider is refused 403 `invite_exceeds_grant`. Register one with `--ns '_system:mutate+substrate.invite,<namespaces>'`, and set `SUBSTRATE_AGENT_CAPABILITIES=read,mutate,substrate.invite` on its client so its tokens claim the capability. Admin keys mint as before.

### Changed

- **A caller refused by `POST /substrate/v1/_system/invites` now gets 403 `policy_denied` or `unauthorized_namespace` with a message**, where it used to get `{ code: "forbidden", required: "admin" }`. The route asks only for `mutate`; the invite policy decides who may mint.

## 1.3.7 (2026-12-23)

### Fixed

- **An invite voided while it is being redeemed no longer mints a key.** `/register` checked the invite's expiry before its transaction and consumed it on `consumedAt` alone, so an invite whose `expiresAt` was moved to the past in between still registered. The expiry is now checked again on the consumed row inside the transaction, and the request gets 410 `invite_expired` with nothing written.

## 1.3.6 (2026-12-21)

### Fixed

- **`substrate federate check` no longer reports a working bridge as an unknown key.** The check minted its token without an audience, so a peer answered 401 `missing_audience` and the check told the operator to register or rotate a good key. It now sets the audience to the peer's origin, as the bridge does, and when a peer gives a reason for a 401 the check shows that reason.

### Changed

- **A filtered read on the in-memory store analyses its `where` once, not once per row.** Evaluating a row re-derived the where's joint walk group each time, which cost about half of a filtered scan. The group is now kept per where object. Postgres compiles the where to SQL and is unchanged.

## 1.3.5 (2026-12-19)

### Changed

- **`GET /substrate/v1/federated-schema` lists every hosted namespace for an admin.** A key holding read and the admin capability on `_system` used to see only the namespaces its own grant named, so the terminal UI's grant editor could not offer a namespace the admin key did not hold. Reading rows in a namespace still needs a grant on it.

## 1.3.4 (2026-12-18)

### Fixed

- **A read through a bridge keeps the far server's `_pagination`, `_completeness` and `_diagnostics`.** They were dropped, so a list the far server cut off at its page limit arrived with no `hasMore` and no cursor and looked complete.
- **One failed sweep step no longer stops the steps after it.** A failure in the idempotency reap, the tombstone purge, the embeddings cleanup or the `act` result reap is logged and the remaining steps still run. An edge-sweep failure still ends the cycle.
- **The sweep skips the embeddings cleanup on a Postgres store without the recall plugin.** Its tables do not exist there, so every cycle failed at that step and expired `act` results were never deleted.

## 1.3.3 (2026-12-18)

### Security

- **Substrate requires Node 26.15.1 or newer.** Node 26 up to 26.15.0 has a critical memory corruption bug in `JSON.parse` (CVE-2026-143945): malformed JSON sent to the server can crash it or run code on it. The binaries now refuse to start on an affected Node, `engines` asks for `>=26.15.1`, and the container image ships 26.15.1. Upgrade Node on every host that runs Substrate; installing this release does not do it for you.

## 1.3.2 (2026-12-16)

### Fixed

- **A transaction on the in-memory store costs what it touches, not the size of the store.** Every mutation used to copy each row and each edge first, in case it had to roll back, so writes slowed as the store grew. It now records how to undo each change. Postgres stores are unaffected.

## 1.3.1 (2026-12-12)

### Added

- **`rollbackFloor` in `@mnmal-ai/substrate`'s `package.json` names the oldest release that may run on this release's data.** It is `1.0.0-beta.24` here. An upgrade script reads it to refuse a rollback target older than that; `docs/operator-decisions.md` describes it. The package now exports `./package.json` so the field can be read with `require`.

### Changed

- **The MCP session instructions carry type, action and mutation names, not fields.** They used to list every type's fields, which on a 20-type store came to about 9,700 characters; the same store now sends about 2,700. For fields, call `schema` with `namespace`, or with `namespace` and `type`.
- **The `query` tool description is about half as long.** It keeps `count: true`, walks and one worked example. Grouping, the other aggregates, computed values and walk options are in the no-argument `schema` reply under `queryOptions`.
- **`schema` with only `namespace` answers with one `field: type` line per type,** the same form as the no-argument overview. On one store the reply went from about 41,000 characters to 6,000. `shape: "full"` returns the whole namespace schema, which is what the bare call returned before. Only the MCP tool changes; the HTTP route and `s.schema()` in a `run` script answer as before.

### Fixed

- **The MCP session instructions stay under 4,000 characters while the type names fit.** Agent harnesses clip a server's instructions at about that length. The type index used to drop its actions only once the index alone passed 12,000 characters, so a larger store's text was cut mid-line by the client. The whole text is now measured, and the index falls back to type names before it would pass 4,000.

## 1.3.0 (2026-12-10)

### Added

- **`retention` on a type keeps a rolling window.** `retention: { field: 'readAt', days: 90 }` in `defineNamespace` has each sweep cycle hard-delete the live rows whose `field` is more than `days` old, in batches through the field's index. No tombstone is written, so the space is free at once, and no write event fires. `field` is `createdAt` or a date field declared `indexed: true`; the type may declare no crossRef and be no crossRef's target in its namespace. On a 2M-row table, a day's 20,000 expired rows took about 0.4 s and a cycle with nothing to purge 4 ms. Before, the only way was `deleteMany<T>` at 10,000 matches a call, whose tombstones held the space for `SUBSTRATE_TOMBSTONE_RETENTION_DAYS` more.

### Changed

- **The fleet toolchain moves to Biome 2.6.8, vitest ^5.1.1, tsdown ^0.23.7 and `@types/node` ^26.6.6,** up from 2.6.4, ^5.0.3, ^0.23.0 and ^26.6.4. `@mnmal-ai/substrate-config`'s `toolchain.json` names the new versions, so `substrate-toolchain-check` reports a repo on the old ones as drift, and `--fix` moves its catalog and Biome `$schema` to them. pnpm and Node are unchanged.

### Fixed

- **`substrate-toolchain-check` reads the pnpm version a `pnpm/action-setup` step pins,** given inline (`with: { version: X }`) or as a block. It reports it as `action-setup pnpm (<workflow>)`, and `--fix` rewrites it to the fleet version. Before, a repo that set pnpm only there passed the check while CI installed another pnpm. A step that pins no version still reads `packageManager` and is not checked.
- **The tombstone purge reads a type's tombstone index instead of walking its whole table.** Each sweep cycle used to read every row of every type table in id order, whether or not anything was deleted. Now the cost follows the expired rows: on a 2M-row table, a cycle with nothing to purge went from about 20 s to 3 ms, and purging 20,000 rows from about 36 s to under 0.5 s. A table whose index is not built yet is still walked once.

## 1.2.2 (2026-12-10)

### Changed

- **The fleet toolchain moves to pnpm 12.28.0,** up from 12.16.1. `@mnmal-ai/substrate-config`'s `toolchain.json` now names 12.28.0, so `substrate-toolchain-check` reports a repo on 12.16.1 as drift, and `--fix` moves `packageManager` and `mise.toml` to 12.28.0. The container image builds with pnpm 12.28.0 too. Node is unchanged at 26.15.0 or newer.

## 1.2.1 (2026-12-09)

### Changed

- **Node 26.15.0 or newer is required,** up from 26.13.1. 26.15.0 is the December 2026 security release. The binary refuses to start on an older Node and says which version it needs.
- **The container image installs Node itself,** from nodejs.org onto `debian:trixie-slim`, checked against the release's SHA-256. It built from the `node:26` images before, which can trail a Node release by days. The image still runs as the `node` user.

## 1.2.0 (2026-12-09)

### Added

- **`/approvals` in `substrate-tui`.** It lists what waits behind the approval gate, refreshed every 5 seconds while open: types and fields in each namespace that takes proposals, and new namespaces and earned words on `_system_proposals`. Enter shows a proposal's definition, proposer and reason; `d` adds the 20 most recently decided of each kind. Unlocked with `/admin unlock`, `a` approves and `x` rejects, each through a review that shows the definition and the frame before `y` then Enter sends it, and a refusal is shown as the server said it. Decisions are signed by the admin key, which must hold the approve capability. A word cannot be rejected here: vetoing one stays an `/admin mutate`. Locked, the view is read-only and reads as the configured identity.

### Fixed

- **A type whose fields map to one Postgres column is refused when its storage is set up,** with `ColumnNameClashError` naming both fields and the column. A field name that is not lower-case `[a-z0-9_]` gets a hashed column name, and a second field can spell that hashed name literally; the two then shared a column. Proposals have refused such names since 1.1.0; this covers types defined in code. A new field is also refused when a field already recorded for the type, declared or not, holds its column. A store that already records a clashing pair boots as before.
- **`migrate-store` writes names with a backslash as `E'...'` literals,** so the SQL it builds reads the same with `standard_conforming_strings = off`.

## 1.1.1 (2026-12-08)

### Changed

- **`@mnmal-ai/holomap-clusterer` moves from 0.2.1 to 0.2.2.** Recall's clustering gives the same assignments on ordinary input. Two differences can show: `nComponents` larger than the embedding width is now refused (`n_components 10 exceeds the input width 8`) where 0.2.1 accepted it, so an embedder narrower than the configured `nComponents` (default 10) needs that setting lowered; and an all-zero embedding row now sits at cosine distance 1 from every other row, which can move assignments in a run that contains one. Clusters record the new version in their provenance.

## 1.1.0 (2026-12-08)

An opt-in approval gate for schema proposals. With it off, which is the default, proposals apply at once as before. Every instance that shares a store must use the same gate settings.

Also two security fixes, and tighter checks on names and text that a deployment with the gate off will see too: some field names, look-alike names and proposal text that 1.0.0 accepted are now refused. They are marked **Security** and **API-visible** under Fixed. A store written by 1.0.0 boots unchanged.

### Added

- **The approval gate in `substrate-proposals`.** Config keys `gatedNamespaces` (default `[]`, `"*"` for all), `gateNewNamespaces` (default `false`) and `approveCapability` (default `substrate.approve`, never empty). In a gated namespace `propose_type` and `propose_field` store the proposal as `awaiting` and change nothing until another key holding the approve capability approves it. With `gateNewNamespaces`, `propose_namespace` waits the same way, and the namespace it adds is gated from birth. A coined word in a gated namespace that earns promotion waits as `earned`, frozen, until approved. See the [plugin README](plugins/substrate-proposals/README.md#approval-gate).
- **`approve_proposal`, `reject_proposal` and `withdraw_proposal`,** in each owned namespace and on `_system_proposals`. Each takes the proposal's UUID. New refusals: `not_awaiting`, `self_approval`, `not_proposer`, `reason_required`, `field_already_proposed` and `gated_direct_write`.
- **A coiner withdraws its own pending or earned word** with `_system_proposals/withdraw_proposal`, in any namespace, freeing the name. It needs what coining needs.
- **The plugin's onboard document has an `approvalGate` section:** which namespaces are gated, whether new namespaces wait, the approve capability, and the three mutations.

### Changed

- **API-visible: proposal records gain server-set fields.** `TypeProposal`, `FieldProposal` and `NamespaceProposal` gain `status` (`awaiting`, `applied`, `rejected`, `withdrawn`), `decidedBy`, `decidedAt` and `decisionReason`, and `NamespaceProposal` gains `gated`. A client write naming one is refused `client_supplied_server_field`. A proposal applied without the gate is stored with `status: "applied"`. `ActionProposal` gains the statuses `earned` and `withdrawn` and the fields `decidedBy` and `decidedAt`.
- **A peer instance installs a namespace another instance announced only once it has read the control plane,** gated or not. When the read fails it installs nothing, emits `_system_proposals.cluster_skip_invalid`, and picks the namespace up at its next boot. When that read fails for a namespace it already holds ungated, a host with the gate configured gates it; a host with no gate config reads again before the next proposal, direct write of a proposal record or word promotion there, and refuses that call `store_busy` while it still cannot.
- **`propose_namespace` resumes the oldest of several stranded records for a name,** by `createdAt`. Before, when more than one unapplied record from the same key held a name, which one it read was unspecified.
- **API-visible: the store-admin routes write only `proposedReason` on proposal records.** `POST /substrate/v1/_system/backfill-field` and `/normalise-vocab` refuse every other field of a `TypeProposal`, `FieldProposal`, `NamespaceProposal` or `ActionProposal` with 403 `forbidden_field`, for every caller, admin included. The `substrate backfill-field` CLI exits 2 on that refusal.

### Fixed

- **Security: a proposed field can no longer share a stored column with another field.** On Postgres a field whose name storage folds or cuts gets a column named with an eight-character hash, and a field proposed under that exact column name took the same column: after the next restart every write to the type failed, and the new field read the other field's values. `propose_type` and `propose_field` now refuse, with `invalid_params`, a new field name longer than 60 characters, one in lower case ending in an underscore and eight hex characters, and one that differs from another field of the type only by case. Stored proposals still replay. A type already holding such a pair needs the newer field dropped by hand.
- **API-visible: a key's `kid` and `name` are checked the same way on every route that writes them.** `POST /substrate/v1/_system/keys`, `PATCH /substrate/v1/_system/keys` (a new `name`) and `POST /substrate/v1/_system/register` (`keyName`) refuse, with 400 `invalid_kid` or `invalid_key_name`, a value that is empty, longer than 128 characters, or holds a control character, a bidi control or a zero-width or other invisible format character. The same rule holds for `_system/createKey` and for a `name` set through `_system/updateKey` in a `mutate` frame, which answer with those codes in `errors`. Before, the admin routes and the mutations took any kid and any name, and nothing refused bidi or zero-width characters. Stored keys are untouched and keep working.
- **API-visible: proposal text is capped and filtered.** `proposedReason`, the `reason` of `approve_proposal`, `reject_proposal` and `propose_index` are refused with `invalid_params` over 2000 characters, or when they hold a control character other than a line break or tab, a bidi control or a zero-width character. A proposed enum value or alias must be a non-empty string of at most 200 characters with none of those characters (`invalid_field_spec`), and so must each key and target of a `valueMap` (`invalid_params`). Stored proposals still replay.
- **API-visible: a proposed name may not read as an existing one.** `propose_type` refuses a type name that differs from another type of the namespace only by case or only in `I`, `l`, `1`, `O` or `0`; `propose_type` and `propose_field` refuse such a field name beside a sibling; `propose_action` and `define` refuse such a new word beside an action or built-in verb of the type. Each is `invalid_params` and names the existing name. Re-proposing a name that exists is answered as before, and a waiting type is checked again at approval. Stored proposals still replay.
- **API-visible: every HTTP response carries `X-Content-Type-Options: nosniff`.**
- **Server log lines write an error message or a stored kid as one JSON string,** so a line break inside it cannot start a forged log line. The lines for a key with an unreadable grant or a mismatched algorithm, the field promotion sweep and its per-field events, proposal storage, recall's salience and embedding failures and the 5xx cause are affected; a script matching those lines on the bare message needs the quotes.
- **Security: the operator CLIs strip escape and control bytes from text a server or a peer supplied.** `substrate federate`, `substrate-admin` and `substrate backfill-field` printed such text raw, so a peer's grant string or a server's error message could set the clipboard or the terminal title, or repaint earlier lines of a report. Their output now goes through the sanitiser `substrate-admin list` already used. Line breaks and tabs are kept, and clean output is unchanged byte for byte, `--json` included. In `--json` output a raw DEL inside a string value is dropped, and a raw C1 control byte is dropped by `substrate-admin` and written as a `\u00XX` escape by `backfill-field`; the output is valid JSON either way.
- **The proposal record types keep their write checks.** A stored proposal naming `TypeProposal` or `FieldProposal` no longer reinstalls that type from its index options at boot, from a peer's notice or through `propose_index`. `propose_index` `add` and `orderedBy` on those types are refused `index_on_code_defined_type`.

## 1.0.0 (2026-12-06)

The first stable release. The code is the same as 1.0.0-beta.24's. It publishes to npm's `latest` tag, which until now held a 0.0.0 placeholder, so `npm i @mnmal-ai/substrate` installs it with no `@next`. From here on, versions follow semver: the [Stability](README.md#stability) promises made at 1.0.0-beta.1 still hold, and a breaking change waits for 2.0.0.

## 1.0.0-beta.24 (2026-12-03)

Changes since 1.0.0-beta.23. ML-DSA-65 (FIPS 204, post-quantum) agent keys beside Ed25519 (#378). A server older than this release drops ML-DSA rows, so once any kid is re-keyed, roll forward and never back. An agent host signing with an ML-DSA-65 key needs this release of `@mnmal-ai/substrate` too: older versions sign every key as EdDSA, so its MCP calls get a 401.

### Added

- **ML-DSA-65 signing keys.** Tokens are verified with `node:crypto`, and the JWT `alg` follows the key type. An ML-DSA-65 token is about 4.5 KB.
- **`SUBSTRATE_AUTH_ALGORITHMS`.** A comma list of accepted algorithms. Unset accepts all. An unknown or empty value refuses boot. File-registry keys outside it are skipped and counted on `/health` as `auth.skippedFileKeys`. A token outside it gets 401 `algorithm_not_accepted`.
- **The boot report names each file key the policy skipped**, by kid (or `#<index>`) and algorithm.
- **`/config` reports `auth.algorithms`, `auth.skippedFileKeys` and `auth.fileKeys`.**
- **Re-key in place.** `PATCH /substrate/v1/_system/keys {kid, publicKey}`, `_system/updateKey` with `publicKey`, and the client's `admin.rekey()`. The kid never changes.
- **`substrate-admin keygen` and `rekey`**, and `--algorithm` on `bootstrap`, `onboard`, `rotate` and `federate join`.
- **TUI re-key on `c` in `/keys`**, and a `not PQ` mark on live keys that are not ML-DSA-65.
- **Doctor check `post-quantum`**, over live keys and the algorithm policy.
- **The CLI's direct-to-Postgres writers honour `SUBSTRATE_AUTH_ALGORITHMS`** when it is set in the CLI's env, and refuse RSA keys below 2048 bits.

### Changed

- **ML-DSA-65 is the default for new keys.** `--algorithm ed25519` mints EdDSA. RS256 and ES256 stay verifiable and registrable but are never minted.
- **Every `alg` is bound to its key type** (`ML-DSA-65` to `ml-dsa-65`, `EdDSA` to `ed25519`, `RS256` to `rsa`, `ES256` to `ec` on `prime256v1`). A token whose header `alg` does not match its key is refused, with no reason on the 401.
- **Operator note: boot refuses an unreadable file-registry PEM, or one whose key type does not match its `alg`.** Before, such a key loaded and failed only at verify.
- **API-visible: the `_system` keys route's refusal `invalid_algorithm` is now `unsupported_algorithm`.** New refusals: `algorithm_key_mismatch` 400, `algorithm_not_accepted` 422, `hmac_not_allowed` 400, `key_not_live` 409, `rekey_exclusive` 400 and `invalid_public_key` 400. The 401 bearer reason `algorithm_not_accepted` is new.
- **API-visible: `_system/createKey` and `_system/updateKey` answer `unsupported_algorithm` for an unknown algorithm** (was `hmac_not_allowed`, which is now HS256 only). The register route's `key_algorithm_mismatch` is now `algorithm_key_mismatch`, and an RSA key under 2048 bits is refused `weak_public_key` on the mutate surface as well as the routes.
- **API-visible: `updateKey {id, publicKey}` is a re-key.** It returns a row with a DIFFERENT id (the kid is unchanged), refuses any other field with `rekey_exclusive`, and records a new audit kind, `key_rekeyed`.
- **`substrate-admin rotate` no longer exits 5 on a non-EdDSA row.**
- **`federate join` defaults to ML-DSA-65.** Joining a peer older than this release needs `--algorithm ed25519`.

### Fixed

- **The onboard route text** named `inviteToken` and an EdDSA-only flow. It now documents `code`, the required `keyName`, and ML-DSA-65 as the default algorithm.
- **`/health` counts only real misfits (#377).** The codec also keeps under `$raw` the exact text of a value its column holds, such as a date not in `toISOString()` form, and the misfit count included those. A `$raw` entry now counts only when its field's column is NULL. On one live store the warning went from 480 misfits to 3.

## 1.0.0-beta.23 (2026-12-02)

Changes since 1.0.0-beta.22. Recall's vector search is faster again, after chunk vectors slowed it. Migration `0007_vector_storage_main` applies on boot and rewrites every stored vector once. On a store of about 11,000 vectors that took 11 s.

### Changed

- **Recall's vector search scans vectors before rows (#375).** A search without a row filter reads `embeddings` and `embedding_chunks` alone and joins rows only for the nearest hits. It takes twice k row-vector hits so a deleted row does not leave the result short. A search with a row filter still joins inside the scan, so a selective filter still fills k. On a copy of a live store, an unfiltered search at k=10 went from 9–76 ms to 7–15.5 ms, and the results were unchanged.
- **Vectors are stored inline (#375).** pgvector stores a vector out of line in TOAST by default, so a 768-dimension vector (about 3 KB) cost an extra fetch per distance. Migration `0007_vector_storage_main` sets `STORAGE MAIN` on both vector columns and rewrites existing vectors, which is exact. Vacuum reclaims the space the old values held. The boot-time dimension check sets it again after it re-types a column.
- **A bare `/reindex` in the TUI opens a picker (#373).** It lists each embedded type under its namespace with its row count, and space, `a` and enter choose what runs. It no longer reindexes every type at once: press `a`, then enter. `/reindex ns/Type …` works as before.

### Fixed

- **A read-only agent's schema fetch no longer logs a refusal (#374).** `GET /substrate/v1/federated-schema` probed `_system/EnumCheckVerdict` for any caller with read on `_system`, but those rows need the admin capability. Each fetch was refused and recorded, which filled the TUI's `/dash` with `policy_denied` lines. The probe now runs only for a caller with read and admin on `_system`.

## 1.0.0-beta.22 (2026-12-02)

Changes since 1.0.0-beta.21. Recall now covers the whole of a long row. Migration `0006_embedding_chunks` adds one table beside `embeddings`. It applies on boot, and it needs the `vector` extension, which recall already uses. Rows written before this release get their chunk vectors on their next write or a reindex (`POST /substrate/v1/embed/reindex`). Until then they are found as before.

### Added

- **Chunk vectors for long rows (#371).** The embedder reads only the start of a row (about 2,000 characters for bge-base), so a passage deep inside a long row could not be matched by meaning. A row whose embed text runs past 1,800 characters now also gets a vector per 1,400-character window of it.
  - Windows overlap by 200 characters, and each is prefixed with the row's first paragraph when that paragraph is short. A row gets at most 32 windows; text past that is covered only by keyword search.
  - Recall scores a row by the nearer of its own vector and its best window, in the dense arm, the `embeddingSimilar` filter and the `threshold` check on keyword-only hits.
  - In an offline eval on paraphrased questions about passages deep in long rows, hybrid recall's top-10 hit rate went from 0.72 to 0.84.
  - Set `chunking: false` in the recall config for one vector per row, or give window sizes.
- **`Embedder.embedMany` (#371).** An optional batch call. Ollama sends one `/api/embed` request with an input array, and the write path embeds a long row and its windows together, at most 16 texts per request.

### Changed

- **`migrate-store` copies `embedding_chunks` (#371),** and a restart empties its target with `TRUNCATE ... CASCADE`.
- **The boot-time vector dimension check covers `embedding_chunks` (#371).** It re-types the column with `embeddings` when the embedder's dimension changes.

### Fixed

- **A renamed key shows its name in the TUI's `/keys` table (#370).** A row for an `agent@host` kid was drawn from the kid alone, so a rename looked as if it had not happened. A name that differs from both the kid and the label shown now follows it, dimmed.

### Dependencies

- `cross-spawn` 7.0.6 to 7.1.2 (#369), which fixes three Windows-only command and argument injection advisories.

## 1.0.0-beta.21 (2026-12-01)

Changes since 1.0.0-beta.20. This release lets the TUI rename a key and copy a minted join token cleanly, and drops a redundant read from every generated `get<Type>`.

### Added

- **Rename a key from the TUI's `/keys` table (#367).** With the admin session unlocked, `e` on a live key opens a prompt prefilled with its name, and Enter saves the new one. A rename changes no access, so it applies without a review.
- **`client.admin.rename(kid, name)` (#367).** It PATCHes `/substrate/v1/_system/keys` with the kid and the name alone, so the key's stored grant is neither re-sent nor re-judged.

### Changed

- **A generated `get<Type>` reads its row once (#366).** It read the whole row to resolve the id, then read it again with the frame's fields. It now reads once with the frame's fields and asks the short id sidecar only when that read misses. On a local Postgres the p50 of a get by id went from about 2.9 ms to 2.0 ms, and of a get by short id from about 4.5 ms to 3.6 ms.

### Fixed

- **A join token minted in the TUI copies cleanly (#365).** The `/keys` panel sends the token to the terminal's clipboard (OSC 52) where the terminal allows it, and shows it wrapped with nothing beside it but indent, so a selection no longer carries a label or border character into it. `decodeJoinToken` drops whitespace anywhere in a token, so a selection of the wrapped lines decodes.

## 1.0.0-beta.20 (2026-11-27)

Changes since 1.0.0-beta.19. This release gives a write that Postgres aborts for a deadlock a retryable code, and fixes four faults in the proposals plugin and one in the memory dataset.

### Added

- **A `write_conflict` code for a write Postgres aborts (#363).** A mutate whose transaction Postgres aborts to break a deadlock (`40P01`) or a serialization conflict (`40001`) is refused `write_conflict`. Nothing was written, so the call can be sent again. A single frame carries the code at each key; an array under one key carries it beside `batched_frame_rolled_back`. Nothing retries it for the caller.
- **A `dropCapability` setting for the proposals plugin (#361).** It names the capability that removing a proposal record needs, in the namespace it changes. Unset, it takes `SUBSTRATE_ADMIN_CAPABILITY`, then `admin`.

### Changed

- **A store refusal on a write answers 200 with its code (#363).** `write_conflict` and `store_busy` on a mutate arrive in the envelope's `errors`, where the call answered 500 `internal_error`. A caller that detected these by status code should read `errors[].code`.

### Fixed

- **Control characters in a replay skip warning are escaped (#361).** A stored proposal name holding a newline or another control character could forge extra lines in the boot log.
- **A NamespaceProposal write with a non-string `ns` is refused `invalid_namespace` (#361).** It passed the liveness gate unchecked.
- **Boot replay reports two skips it made silently (#361).** A cluster namespace whose dataset is not provisioned is reported as `dataset_not_provisioned`, and a field proposal whose target type is not registered as `unknown_type`.
- **A row read from the memory dataset keeps its values (#362).** A tombstone, a conditional update, a single-field update or a short id bind changed the stored row in place, so a row an earlier read had returned changed with it. Each now replaces the stored row.

## 1.0.0-beta.19 (2026-11-27)

Changes since 1.0.0-beta.18. This release fixes minting an invite on a store that enforces UUID row ids, and adds spacing to the TUI's `/keys` panels.

### Fixed

- **Minting an invite failed on a store with the row id UUID check (#358).** `POST /substrate/v1/_system/invites` and `substrate federate enroll` answered 500 there, because an invite's row id was its code. The row id is now a UUID derived from the code. An unconsumed invite minted by an older server still redeems.
- **A server fault reaches the client with its code and message (#358).** `@mnmal-ai/substrate-client` reads the first entry of an `{ errors: [...] }` body into `code` and `serverMessage`, and a 5xx without a message reads `internal server error; the cause is in the server log`.

### Changed

- **An invite's code is no longer stored (#358).** The `_system/Invite` row and the `invite_created` and `invite_consumed` audit rows carry the row id where they carried the code.
- **The TUI's `/keys` panels have more room (#359).** Each is inset two columns and one row. The grant editor has a blank row under its title and bold column headings, and a prompt shows the kid it is asking about in bold.

## 1.0.0-beta.18 (2026-11-26)

Changes since 1.0.0-beta.17. This release adds a `percentile` aggregate and invites that name their kid, and makes Postgres order row ids as the memory dataset does. Two migrations run at boot and rebuild indexes under a table lock; see *Upgrade*. The `lean` MCP preset is unchanged.

### Added

- **A `percentile` aggregate (#356).** `{ percentile: { value, p } }` works wherever an aggregate does: a frame `aggregate`, a `groupBy` read (with its `having`, `select` and `orderBy`), and a walk `_agg` in `fields` or compared in `where`. `p` is a number from 0 to 1, so `p: 0.5` is the median; anything else is refused `agg_invalid`. The default interpolates between the two nearest values and answers a number. `nearest: true` answers a value that is in the rows, in the field's own type, so an int64 stays exact. Nulls are skipped, no values gives null, and an interpolated result that is not finite is null. It reads number and integer fields. The memory and Postgres datasets give the same answer. `docs/walks.md` describes it.
- **An invite can name the kid its redeemer gets (#355).** `POST /substrate/v1/_system/invites` accepts `kid` (`<name>` or `<name>@<host>` of letters, digits, `.`, `_` and `-`, at most 128 characters) and `POST /substrate/v1/_system/register` gives the redeemer that kid. Minting or redeeming for a kid a live key holds answers `409 kid_already_live`, and a refused redeem leaves the invite unconsumed. `substrate federate enroll --kid <name@host>` mints one, and the TUI keys screen asks for a key name and shows a join token ready for `substrate federate join`. An invite without a kid behaves as before. Upgrade the server before minting a named invite: an older server ignores `kid` and hands out a random one.
- **The ask completer shows each suggested value's row count (#351).** After `field:`, a suggestion reads `substrate  40 rows`. A count appears only when the whole type was read and the field stayed under the distinct cap. `NlPackValueRef` gains an optional `count`, so the pack's ETag now changes when a count changes.

### Changed

- **Row ids order and compare by code point on Postgres, as on memory (#352).** Postgres used the database collation, so client-supplied ids that differ in case or punctuation sorted and range-filtered differently on the two datasets. UUIDv7 ids were never affected. Every column that holds a row id is now `COLLATE "C"`.
- **In `act`, a bare `field=` is null (#349).** On a nullable field it clears the field, and in `find` it is the is-null filter. On a field that is not nullable it is refused, where it used to store an empty string. `field=""` is still the empty string.
- **The NL judge no longer drops a word that changes the question (#353).** A pick is refused, and the ask answers `unknown`, when a leftover word is an aggregate or unit word ("average", "daily"), names one of the picked type's fields, or sits right before the time expression ("due in 2026"). Some questions that used to return rows on a broader reading now answer `unknown`.
- **`admin.invite` in `@mnmal-ai/substrate-client` returns `token` (#355)**, the join token for `substrate federate join`. The join-token module moved there from `apps/substrate`, which re-exports it from its old path.

### Fixed

- **Three `act` sketches a small model kept sending (#349).** `find Todo fields=id,title` is allowed, `? define` answers with how a define step is written, and `Todo.unblock #6` is refused with the nearest valid sketch, `unblock Todo #6`.

### Upgrade

- dataset-pg migration `0010t_id_collation` and recall migration `0005_row_id_collation` run at boot (#352). They rewrite no rows, but every index on a converted column is rebuilt under an exclusive lock on its table. On a large store, boot takes as long as those rebuilds, and each table is unavailable for reads and writes while its indexes rebuild.
- `_system/Invite` gains the `kid` column at boot (#355).

### Internal

- `pg-dataset.ts` and the MCP `server.ts` are split by concern (#346, #347), and `<ns>/<Type>.<field>` is parsed in one place (#350).
- The pre-merge run starts only the Postgres passes a PR's changes reach (#354).

## 1.0.0-beta.17 (2026-11-24)

Changes since 1.0.0-beta.16. This release closes a guard bypass on mutate arrays, takes `fastembed` out of the ONNX embedder, and makes a revoke retire the kid's directory row.

### Fixed

- **A mutate array no longer skips a guard wrapped around a generated mutation (#344).** A plugin that wraps a resolver with `registry.replace(name, { ...entry, resolver: wrap(entry.resolver) })` carried autoCRUD's `batch` resolver across, and an array under that key called `batch` directly. `Registry.replace` now drops a `batch` that is the previous entry's own when the resolver beside it changed, so each element runs through the wrapper. A plugin that guards generated mutations this way should upgrade.
- **`act` refuses a bare word beside a reference (#344).** `update Todo #17 unblock` failed in the resolver as `not_found`; it is now refused before anything runs, and offers `unblock Todo #17` when the word is an action on the type.

### Changed

- **The ONNX embedder runs on `onnxruntime-node` and `@huggingface/tokenizers`, not `fastembed` (#343).** A deployment with `embedder.kind: 'onnx'` must install both: `onnxruntime-node@^1.30.0` and `@huggingface/tokenizers@^0.2.0`; `substrate init` scaffolds them. `fastembed` can be removed. Vectors match the old ones to a cosine of 0.999999 or better on the models compared (`all-MiniLM-L6-v2`, `bge-small-en`, `bge-small-en-v1.5`, `bge-base-en`, `bge-base-en-v1.5`), so no re-embed is needed. Models are fetched to `<cacheDir>/<repo>/`, so a model cached by `fastembed` is downloaded once more.
- **A revoke sets the kid's directory row inactive (#344).** `PATCH /substrate/v1/_system/keys` with `revoke: true` sets the directory row's active flag to `false` after the revoke commits and answers `directory: { deactivated, frame | reason }`; `substrate-admin revoke` prints the outcome. A directory that cannot be written never blocks the revoke. `identityDirectory.activeField` names the flag (default `active`), and `null` leaves the row alone. `revoke --direct` cannot reach the directory and says so.

## 1.0.0-beta.16 (2026-11-24)

Changes since 1.0.0-beta.15. This release closes the remaining authorization gaps from the second audit pass, works through its hardening notes, bounds calls that reach a model, and lets `act` drive types whose writes are their plugin's own mutations. No schema version moves and there is no migration. Several requests that used to be answered are now refused or answered differently; they are listed under *Changed* first. **Before upgrading, give `read` to any key that holds `mutate` without it and updates or deletes rows.**

### Changed

- **A generated update or delete needs `read` as well as `mutate` (#333).** `update<T>`, `delete<T>`, `updateMany<T>` and `deleteMany<T>` answer with what is stored, so a key holding `mutate` alone is refused `unauthorized_capability`. `create<T>` and a plugin's own mutations still need `mutate` alone, which suits a one-way writer.
- **Schema discovery describes only the namespaces a key's grant names (#334).** `/schema`, `/schema/<ns>`, `/schema/<ns>/<Type>`, `/federated-schema`, `/onboard` and the NL pack answer for a namespace only when the caller holds some capability there. Any other namespace answers `404` exactly as one that is not hosted. The MCP schema overview narrows with it. A caller with no grant claim sees what it did.
- **A grant refusal answers alike whatever is behind it (#335).** A refused read no longer hits the page limits first or carries the namespace's own `schemaVersion`. The `did you mean '<ns>/<name>'?` hint names only a namespace the caller holds something in. Subscribe and stream answer `unauthorized_capability` for a key that holds the namespace without `read`, as query does; they answered `unauthorized_namespace`.
- **A proposer who cannot read a namespace cannot change a proposal there without the drop capability (#335).** The gate used to say whether the type or namespace held stored rows.
- **`backfill-field` and `normalise-vocab` on a proposal record type need admin in every namespace (#336).** `TypeProposal`, `FieldProposal`, `NamespaceProposal` and `ActionProposal` answer `403` with `required: '*:admin'` to a namespace admin.
- **Calls that reach a model are bounded (#337).** One caller may have four `POST /recall` and four `POST /nl` requests running; one more answers `429 too_many_in_flight` with `retry-after`. Sessions sharing a key count as one caller. Across every caller, four query embeds run at once and 64 wait; one past both fails at once, as an embed timeout does. The four numbers are startup config (`queryEmbedRunning`, `queryEmbedWaiting`, `recallInFlightPerCaller` in the recall config, `inFlightPerCaller` in the NL config); `docs/operator-decisions.md` has an example.
- **Every `where` is capped (#331).** At most 256 predicates and 32 levels of nesting, on every surface and dataset; past either it answers `invalid_logical`. A subscription's tighter caps are unchanged.
- **Half of a type's subscription slots are kept for callers with an identity (#332).** Callers with none hold at most 512 of the 1,024.
- **A read takes back only the kind of cursor it hands out (#340).** A sealed cursor sent to a read with no row filter answers `invalid_cursor`.
- **The restrict-violation message no longer counts the blocking edges (#340).**
- **`propose_action` refuses a sketch over 2,000 characters (#340)**, and crystallise's `select.excludeTextPrefixes` takes at most 32 entries, each a plain field name with a prefix of at most 256 characters.
- **`propose_namespace` refuses any name starting `_system` (#329).**
- **`federate join` refuses a default key name that is not letters, digits, `.`, `_` or `-` (#339).** Pass `--name`.
- **The five read-only MCP tools carry `readOnlyHint` (#339).** `schema`, `query`, `ask`, `whoami` and `recall` grow by about 35 bytes each, which includes the `lean` preset's `whoami`. Every other tool keeps the protocol default, which a host reads as able to overwrite or delete.
- **`KernelRouteClaim` gains `maxInFlightPerCaller` (#337)**, for a plugin route whose work is costly per call.

### Added

- **A declared action can call a namespace mutation (#338).** `ActionDecl` gains `mutation`, so a type whose writes are its plugin's own mutations can declare actions: `ack: { mutation: 'ackMessage', past: 'acked' }` makes `ack Message #12` call `ackMessage` with that record's id, and each `field=value` is one of the mutation's params. Such a type may have `autoCrud: false`. A coined word cannot name a mutation.
- **A sketch can name a referenced record by one of its fields, and the caller as `@me` (#338).** `find Message recipient=kid:@me status=unread` needs no lookup first. No match fails with `not_found`, more than one with `ambiguous_reference`.

### Fixed

- **`backfill-field` and `normalise-vocab` write in one transaction and announce the rows (#336).** A failure part-way left some rows changed, and subscribers and write hooks never heard of the rows.
- **A lapsed coined word no longer holds its name against another proposer (#330).**
- **Relabelling a recall cluster needs read of every member (#330).**
- **`embed-stats?coverage=true` shares one scan between concurrent callers (#331).**
- **Operator commands print supplied text as data (#329, #339).** `act`, `ask`, `check-enums`, `normalise-vocab`, `substrate run`, `federate join` and the admin CLI flatten a server's or peer's message to one line and escape C1 control bytes in JSON they print.
- **`federate join` creates its key file exclusively (#339).**
- **The run sandbox refuses to run a script when the runtime grants network (#339).**
- **`substrate init` scaffolds `fastembed ^3.0.0` (#329)**, the major the repository tests.
- **Smaller guards (#340).** `embed-stats` keeps the first 500 characters of the last embed error, `alignVectorDimensions` checks its two HNSW parameters are positive integers, and the NL pack treats a null identity as anonymous.

### Documentation

- `docs/act.md` and the site's `act` page describe mutation actions, references by field and `@me`, and the page now shows the measured comparison of the `core` tools against `act` (#338).
- The getting-started guide tells operators how to pin the embedding model and the images (#336); the migration guide says `migrate-store` does not copy idempotency keys (#339).

## 1.0.0-beta.15 (2026-11-24)

Changes since 1.0.0-beta.14. This release closes the findings of a second security audit pass, over the surfaces the first pass left unexamined. No schema version moves and there is no migration. The `lean` MCP preset is unchanged. Several requests that used to be answered are now refused or answered differently; they are listed under *Changed* first.

### Changed

- **A write or reference to a row the caller cannot see answers as one to a missing row (#326).** `update<T>` on a row hidden by a `row()` policy answers `not_found`; it returned null. A batch update that names a hidden row is refused as a whole, as one naming a missing row is; it used to skip that element and apply the rest. A crossRef to a hidden row answers `missing_referent`, by id or short id.
- **A subscription's `where` is capped (#327).** At most 64 predicates and 1,000 values in one list; past either it answers `invalid_logical`. One type holds at most 1,024 open subscriptions across all callers; past that a subscribe answers `too_many_subscriptions` and the server emits `engine_subscription_type_full`. Query `where` is unchanged.
- **A `where` takes at most four extension-operator clauses (#324).** Past that it answers `invalid_logical`.
- **A sealed cursor belongs to the read it came from (#325).** Sent with a different `where`, `orderBy`, type or caller it answers `invalid_cursor`. Resending the frame that produced it works as before, in any key order.
- **A write by filter counts only rows the caller can see (#325).** Under a row policy, `updateMany` and `deleteMany` read all of their matches and answer `filter_too_broad` only when more than `maxMatch` visible rows match.
- **`backfill-field` and `normalise-vocab` on a `_system_*` namespace need admin in every namespace (#324).** Admin in that namespace alone answers `403` with `required: '*:admin'`, as the drop routes already did. Kernel route claims with `targetNamespace: 'body'` follow the same rule.
- **`POST /substrate/v1/_system/register` refuses a key name with control characters or line breaks (#324).** It answers `400 invalid_key_name`.
- **Recall `embed-stats` is scoped to the caller (#325).** A caller who does not read every namespace sees its own namespaces' types and no failing row, and `?coverage=true` answers `403`.
- **A recall cluster's medoid label can be an empty string (#324).** `ClusterStore` gains `clearMedoidLabels(clusterIds)`; an implementation outside this repository needs to add it.

### Fixed

- **A proposed type cannot take another type's generated mutations (#324).** A type whose name differs from a registered one only in the case of its first letter generates the same operation keys. Installing it left a half-registered entry that boot replay then used to replace the other type's mutations. The proposal now answers `type_already_exists` before anything is registered.
- **A cursor no longer discloses a hidden row's sort value (#325).** Under a row filter a full page could hand back a cursor positioned on a row the caller cannot see. A full page's cursor now ends at the last row the caller was shown.
- **A write-by-filter refusal no longer says whether a hidden row matched (#325).** `filter_too_broad` was decided on the raw match count, before the row filter ran.
- **A delete of a hidden row validates like a delete of a missing one (#325).** An unknown param answered `deleted: false` for a hidden row and `unknown_param` for a missing one.
- **Recall clusters (#324).** A cluster with no membership rows is no longer visible; it was readable and relabelable by any recall reader. A label copied from a member row is emptied when a member's row is gone and when the cluster retires. An agent's label stays.
- **The engine releases every key when it ends a subscription (#324).** A multi-key subscribe ended on one overloaded key left its other keys registered.
- **Operator commands print supplied text as data (#324).** `substrate-admin list`, `check-enums` and `normalise-vocab` printed key names and stored values raw, so a line break forged a row and escape bytes reached the terminal. `federate join` prints no env lines when a value holds a single quote.
- **The `_system` key and invite routes answer a grant refusal with `403` (#327).** A caller whose admin grant is in another namespace got a `500`.

### Internal

- The engine is split into one module per concern (#323), and a table-driven test checks every route against six kinds of caller and fails on a route nobody classified (#322).

## 1.0.0-beta.14 (2026-11-23)

Changes since 1.0.0-beta.13. This release closes the findings of a security audit of the repository. No schema version moves and there is no migration. The `lean` MCP preset is unchanged. Several requests that used to be answered are now refused; they are listed under *Changed* first.

### Changed

- **A writing mutation sent to `/substrate/v1/query` is refused (#307).** It answers `mutation_on_query`; send it to `/substrate/v1/mutate`. `get<T>` still answers on either route. On `/mutate`, a reading entry (a type, or `get<T>`) now needs `read` as well.
- **A write that carries an unknown browser `Origin` is refused (#315).** A request that is not `GET`, `HEAD` or `OPTIONS` and names an `Origin` gets `403 forbidden_origin` unless the origin is in the configured CORS origins or is the server's own host. Clients that send no `Origin` are unaffected.
- **Sentinel coordinator rows are written by the register route or a namespace admin (#309).** A direct `create`, `update` or `delete` of `Coordinator`, `CoordinatorNamespace` or `CoordinatorBridge` from any other caller answers `policy_denied`, with auth off as well.
- **`GET /substrate/v1/config`, `promote-fields` and drops from a `_system_*` namespace need admin in every namespace (#311, #313).** Admin under `*` with no explicit entry narrowing it. Admin in one namespace answers `403` with `required: '*:admin'`.
- **Recall's reindex routes need admin in the namespace they act on (#312).** `embed/reindex` and `lexical/reindex` answered for admin held anywhere. A kernel route can declare `targetNamespace: 'body'` to get the same check.
- **A walk in a bridged query is checked against the caller's grant (#308, #317).** It is forwarded when every namespace it reaches is the entry's own, or one a bridge to the same peer serves here under its own name and the caller reads. Otherwise it answers `bridge_walk_refused`, as does a walk that cannot be resolved from the bridge's cached schema. A caller that reads every namespace is unaffected.

### Fixed

- **A read grant no longer writes (#307).** The per-frame gate took the required capability from the route, so a mutation key sent to `/query` ran under `read`: a read-only key could create, update and delete rows, and in auth mode `attribute` a caller with no token could delete them. Those writes ran outside a transaction and reached no subscriber. The engine now decides from what the entry does.
- **A bridged walk no longer reads past the caller's grant (#308).** The peer answers a forwarded frame under the bridge's credential, so a walk into another namespace returned rows the local caller held no grant for.
- **Recall `crystallise` accretes only into clusters the caller can read (#310).** In `accrete` mode a caller could attach its own row to a cluster of rows it cannot read and get back that cluster's label and member count.
- **A tokenless caller no longer boosts salience (#312).** In auth mode `attribute`, `/recall` and `/embeddings/fetch` with `boost: true` changed stored salience for a caller with no identity. The engine's write probe now refuses one where auth is on.
- **Proposal replay never replaces a mutation with a type (#313).** A proposal record naming a mutation key, such as `createNote` or `propose_type`, was reinstalled over that entry at boot and left it broken for the namespace across restarts. The row is now skipped.
- **A `row()` policy hides its rows from pagination too (#318).** `hasMore` and the cursor came from the unfiltered read, so a `where` on a hidden row's field answered yes or no. A row-filtered page now reads on past hidden rows, up to 5000 a read, and reports `hasMore` from visible rows only.
- **The MCP `run` sandbox (#314, #316, #319).** A script could signal other processes of the server's user, which Node's permission model does not cover; the child's `process` can no longer send one. The child refuses to run a script when the permission model is not active, as under a runtime that ignores the flags. On Linux with bubblewrap, the child also starts in pid, network, ipc and uts namespaces of its own over a read-only filesystem.

### Dependencies

- `semver` 7.8.5 to 7.8.6 (#302).

## 1.0.0-beta.13 (2026-11-23)

Changes since 1.0.0-beta.12. No schema version moves and there is no migration. Sketches, frames and replies keep their meaning, and the `lean` MCP preset is unchanged. On Postgres, a write inside a transaction now takes a shared per-type advisory lock, one extra statement per transactional write.

### Fixed

- **Proposal gates hold their stored-rows check (#303).** The TypeProposal, FieldProposal and NamespaceProposal gates, and `propose_type`'s storage check, let a caller without the drop capability change a type only while it has no stored rows. That check was an unlocked read, so a row committed meanwhile could slip past it, and the type or field was redefined at the next boot on a type that had rows. The check now holds its answer until the transaction ends. `Dataset` gains an optional `hasRowsLocked(type, namespace?)`. On Postgres, `hasRowsLocked` takes the type's lock exclusively, retrying with backoff for up to 2 s, and a type still being written is refused as `policy_denied` (`… is being written; retry`). Memory runs one transaction at a time and needs no lock.
- **Recall hit rows on Postgres carry `id` (#305).** A hit's row was the stored body plus `shortId`, and a body holds `id` only on rows written before the key column held it. So rows written by the current dataset came back without `id`, and a row that both arms found was listed twice, each copy with a one-arm RRF score. The row now takes `id` from the key column, and a body's own `id` still wins, as on read.

### Dependencies

- `postgres` (postgres.js) 4.1.0 to 4.1.1 (#301).

## 1.0.0-beta.12 (2026-11-22)

Changes since 1.0.0-beta.11. No schema version moves, there is no migration, and every sketch that compiled before compiles to the same plan. One kind of query that used to answer now refuses: a walk carrying an extension operator. It matched nothing before. The `lean` MCP preset's fixed cost is 2,051 bytes, up from 2,016.

### Changed

- **`define`, then use it, in one sketch (#298).** A sketch may open with one `define`, and its later steps compile against the word it coins: `define Todo.unblock unblocked status=open blockedBy=null; unblock Todo #6 #9`. The whole sketch compiles before anything runs. A proposal never shares a transaction, so the `define` commits on its own, and then the remaining steps run as one transaction. A run-time failure in those steps keeps the word, and the error ends `(step 1 committed: <ns>/<Type>.<name> is defined)`. That run counts as the word's first use. A `define` that is not first, or a second `define`, is refused (`define comes first`, `one define per sketch`). In a coining bench, every agent's first attempt at coining had this shape and was refused as `define stands alone`.
- **Reference lists (#298).** `close Todo #12,#13` and `close Todo [#12,#13]` now mean `close Todo #12 #13`, for every action. Before, they were refused as `unexpected token`.
- **Help shares a sketch (#299).** `?` steps may sit beside any other steps, as in `? Todo; find Todo #12 fields=status`. The reply carries `help` beside the ack and `found`, and `ActResponse`'s success shape gains an optional `help`. The 10-step cap counts only help steps, and a `define` must come first among the steps that are not help. `substrate act` prints the help, then the ack. Before, any help beside another step was refused with `help stands alone`.

### Fixed

- **Extension operators inside walks are refused (#299).** An extension operator such as `embeddingSimilar` is resolved only in the frame's own `where` (including under `AND`, `OR` and `NOT`). Inside a `_walk`, on a field within one, or in an `_agg`'s `where`, it never ran, and the walk silently matched nothing. The validator now refuses it there with `capability_unsupported`.

## 1.0.0-beta.11 (2026-11-22)

Changes since 1.0.0-beta.10. Existing sketches, frames and replies keep their meaning; `act` replies only gain fields. A server running substrate-proposals publishes a new schema version for each namespace it owns, because `TypeProposal` gains an `actionsJson` field, and for `_system_proposals`, which gains the `ActionProposal` type. On Postgres there is no numbered migration. The new field starts in `extra` and gets its column from the promotion sweep, as any new field does, and the new type's table is created at boot. The `lean` MCP preset's fixed cost is 2,016 bytes, up from 1,848.

### Added

- **Agents coin `act` words (#296).** `define Todo.start status=in_progress owner=$` proposes a new update action on a stored type. [`docs/act.md`](docs/act.md#coining-actions) is the guide.
  - **Grammar.** `field=value` fixes a value. `field=$`, or `$name`, makes a param typed by the field, and a trailing `?` makes it optional. `field=now` stamps a date. An optional bare word after the name is the past tense used in acks. One `define` per call. Version 1 covers update shortcuts only.
  - **Pending, then public.** A word is usable only by its proposer at first. `?`, `? Type` and the proposer's lean index show it marked `start*`. Five committed uses, each at least an hour after the last, publish it to every caller and move `schemaVersion`.
  - **Caps.** At most 10 published coined words per type, and 20 pending per proposer per namespace. A pending word lapses after 30 days without use.
  - **Names.** Proposals only add, so a declared, published or pending name is refused with `action_taken`. Vetoed and retired names stay closed, and a lapsed name stays reserved to its proposer. Code that declares the same name wins at boot.
  - **Opt-in.** `define` compiles to the control-plane mutation `_system_proposals/propose_action`, which needs `mutate` on `_system_proposals` and on the target namespace. A `'*'` grant includes the control plane. A word grants no new power: it runs as `update<Type>` under the caller's grants and type policies.
  - **Veto and retire.** An operator archives the word's `ActionProposal` record, which needs `admin` in the word's target namespace. Every other client write to those records is refused. A namespace drop retires its words.
  - **Coherence.** Words survive restarts and reach peer instances. Uses are counted under a row lock, and a promotion under a per-type lock.
- **Proposed types are born with actions (#296).** `propose_type` takes `actions` beside `fields`. They are published with the type at once and follow the same rules as declared actions, including create actions, `then` chains and defaults. A `then` may target only an action that is declared in code or born with a type. Removing or rewriting a type that another live action chains into is refused with `action_chained`.
- **`act` replies say more (#294).** `find` rows come back in `found` (up to 100 rows), holding `id`, `shortId` and the fields named by `fields=`. A dry run's reply carries `plan`, one line per compiled step with its values. Lists may be written `[a,b]`. `find Todo #12` filters by shortId. Up to 10 `?` steps can share one call.

### Changed

- `?` and the lean MCP index leave out `_system*` namespaces (#296).
- A step error from `act` no longer carries the resolver's shortId hint, which named a `where` shape no sketch writes (#294).
- `act` result records hold `find` rows projected to `fields=` (#294).

## 1.0.0-beta.10 (2026-11-21)

Changes since 1.0.0-beta.9. Nothing existing changes meaning. A server whose types declare no actions publishes the same schema hash and the same `core` MCP instructions as before. On Postgres, boot runs one new migration, `0009t_act_results`, which adds the `act_results` table. `SUBSTRATE_MCP_TOOLS=all` now registers 13 tools, because it includes `act`.

### Added

- **`act`: declared actions and sketches (#291).** An agent sends a short sketch, such as `close Todo #12 resolution=wont_do; log Entry summary="Shipped" closes=#14`, instead of hand-built frames. The reply is a one-line ack plus a short-lived result id. [`docs/act.md`](docs/act.md) is the guide.
  - **Declarations.** `defineNamespace` types take `actions`, as data: a kind (`update` or `create`), params with field types, `set` values (a literal, `{ param }` or `{ now: true }`), and optional `then` follow-ons that run once per element of a list param. Boot refuses a bad declaration with a named error. Actions are published in `TypeSchema.actions` and count toward the schema hash.
  - **Compiler.** A deterministic compiler turns sketch text, or its JSON form, into an explicit plan, or refuses with `sketch_unresolved` naming the step, the token, the choices and the nearest valid sketch. Nothing is guessed. Built-ins on every stored type: `create`, `update`, `find` and `count`. There is no delete. `?` and `? Type` give help. At most 50 write steps.
  - **Execution.** Every step goes through the same per-entry path as `mutate` (namespace grant, type policy, caller identity), and all steps share one transaction. `#N` in a reference field resolves inside that transaction through the caller's read path. A dry run executes, then rolls back. Bridged and virtual namespaces are refused, and `act` needs a signed caller.
  - **Result records**, in memory or Postgres, are readable only by the credential that created them. They expire after 24 hours by default (`SUBSTRATE_ACT_RESULT_TTL_MS`), and a sweep stage reaps them.
  - **Surfaces:** `POST /substrate/v1/act` and `GET /substrate/v1/act/results/:id`, `client.act` and `client.actResult`, `s.act` in `run` scripts, the `substrate act` CLI, and an MCP `act` tool. The schema overview names each type's actions.
- **The `lean` MCP preset (#291).** `SUBSTRATE_MCP_TOOLS=lean` registers `act` and `whoami`, plus `ask` when the server runs substrate-nl. The `act` tool is 701 bytes, and the lean tools plus instructions are 1703 bytes, against about 8.5 KB for `core`. `act` is also in `all`, and `core,act` adds it to core.

## 1.0.0-beta.9 (2026-11-21)

Changes since 1.0.0-beta.8. One behaviour change for Postgres consumers: an int64 field read inside a nested selection, or through a walk `latest`, now comes back as a bigint (a decimal string on the JSON wire), as top-level int64 fields and the memory store already did. Before, it was a JSON number that lost digits past 2^53. `ask` also answers some questions differently: "per month by due date" buckets on the named field, and ordering through a relation skips the rows the default exclusions skip.

### Added

- **Walk aggregates over integer fields (#287).** A walk `_agg` takes `sum`, `avg`, `min` and `max` over `int16`, `int32` and `int64` fields, not only `number` fields. The rules match frame aggregates:
  - `sum` of an integer field is an exact int64: a bigint in memory, a decimal string on the JSON wire. Postgres sums with native `bigint`.
  - `avg` is a number. `min` and `max` keep the field's kind.
  - A sum past the int64 range fails with `value_out_of_range` on both stores.
- **Group a frame aggregate by a field of a related row (#287, #289).** In `groupBy`, `"<crossRef>.<field>"` names a field on the row the out walk through that crossRef reaches, for example `groupBy: { region: "customer.region" }`. It also works inside a group expression, such as `dateTrunc` over a related row's date.
  - One hop, out walks only, and only in `groupBy`. `select`, aggregate arguments and `having` refuse it with `expr_invalid`.
  - A null, missing or deleted related row gives a `null` key, and the row still counts.
  - The walk rules apply unchanged: the read grant on the far namespace is checked first, and `walk_cross_store`, `walks_unsupported_store`, the far type's read policy and its row policy refuse as for any walk.
  - The index advisor counts a key through a related row as that walk's hop.
- **`ask` reads integer fields (#287).** Total, sum, average, min, max and ordering by a field of the type accept integer fields. Ordering through a relation still takes number fields only.

### Changed

- **`ask` "by <date field>" (#287).** "per month by due date" buckets on the named date field instead of the time-field ruling. Words that don't name a date field stay unread, and the answer says so.
- **substrate-tui `/keys` (#280).** One ruled band per machine with its key count, the bootstrap key by name, revoked keys in a struck-through band of their own, and colour from the theme's tones only. Editing is unchanged.

### Fixed

- **int64 precision on Postgres (#289).** An int64 field in a nested selection, or a walk `latest` over an int64 field, returned 9007199254740992 for 9007199254740993, and a number where memory returns a bigint. Both now come back exact. `where` comparisons are unchanged.
- **`ask` ordering through a relation (#289).** "top 2 tests by run duration" ranked tests by their skipped runs too. Ordering now applies the far type's default exclusions, as filters on the same question already did.
- **`ask` integer operands stay exact (#287).** An int64 filter operand past 2^53 is sent as its decimal string instead of a rounded number.
- **substrate-tui key names (#280).** A line break in a key's name, which an invite redeemer chooses, becomes a space, so a name can no longer forge rows in `/keys` or the dash and status panels.

### Docs

- **A landing site with worked examples (#277, #282, #283, #285, #286, #288).** https://mnmal-ai.github.io/substrate/ has a page per worked example. Every sample runs in CI against a composed substrate, and the page renders the recorded transcript.
- **`docs/walks.md` (#287)** covers integer walk aggregates and group keys through a related row.

## 1.0.0-beta.8 (2026-11-20)

Changes since 1.0.0-beta.7. Several behaviour changes. A walk into another namespace now runs, and the error code `walk_cross_namespace` is gone: clients that matched on it must handle `policy_denied` and the new `walk_cross_store`. A key with write but no read access can no longer write references. A reference value must be an id. `ask` answers `unknown` for more questions that hold a bare number or year, and a TypeScript consumer that switches on the aggregate `fn` needs a `count` case.

### Added

- **Walks can cross into another namespace on the same store (#275).** `in: 'ns/Type.field'` and `out` both work across namespaces, with any, none, all, picks, `as` bindings, counts and sums, nested selections and walks inside walks. The caller must be able to read every namespace the walk touches. A walk that stays in one namespace is unchanged.
- **A proposed type or field can reference a code-defined type (#273).** `propose_type` and `propose_field` accept a reference to a type in a namespace the proposals plugin does not own. The proposer must be able to read the target namespace, the target must be a registered, stored type, and `onDelete` must not be `restrict`. Each refusal is `invalid_field_spec` and names the field and the reason. At boot, a stored proposal whose target type is gone is skipped with a warning.
- **`ask` groups by week, month and year, and counts per unit (#271).** Before, only day and hour worked.
  - "total price of sales per month" gives one total per month. "how many sales per week" gives a count per week.
  - The adjectives hourly, daily, weekly, monthly, yearly, annual and annually also set the unit. A field name wins over the adjective, and a stored value wins over it too.
  - Labels are `2026-10-20T09` (hour), `2026-10-20` (day), the Monday of the week (week), `2026-10` (month) and `2026` (year).
  - A count per unit answers `aggregate: { fn: 'count', field: '*', by, groups }`. `NlAggregate.fn` gains `'count'`.
  - `substrate ask` now prints aggregate answers. It used to print "rejected" for every one.
- **`ask` reads years and months as time windows (#272).** "in 2025", "this year" and "last year" are calendar years. "in october" and "in october 2025" are calendar months. Years and months also work after since, after, before, until, between and from, so "between november and february 2026" reads as 2025-11-01 to 2026-03-01. A four-digit year operand is 1900 to 2199. A month or year that is also a stored value answers `unknown`.
- **Recall hits carry `shortId` (#265).** Hits from the Postgres backend now include `shortId` next to `id`, and the default handle projection keeps it. `ask` uses this to answer "which Decision number".

### Changed

- **Walk errors across namespaces (#275).** `walk_cross_namespace` is no longer returned. A crossing walk now runs or is refused with one of these:
  - `policy_denied`, message `this walk is not permitted`, when the caller cannot read a namespace the walk touches. This is checked before anything in that namespace is looked up, and the message is the same whether or not the namespace or type exists.
  - `walk_cross_store` (new), when the far namespace is on another store or is bridged.
  - `walk_unknown_ref`, when the far type is unknown or virtual. Outside the starting namespace, only stored types can be reached.
  - `row_policy_blocks_walk`, when the far type's row policy blocks the walk.
- **Stricter writes of references (#273).**
  - An API key with write but no read access can no longer write references. Writing a non-null reference needs read on the target namespace.
  - A reference value must be an id, a string or a number. An object or array is refused with `invalid_field_type`.
  - Sending `proposedBy` on update is refused with `client_supplied_server_field`. The server sets it from the signed caller.
  - Bulk update and bulk delete on `TypeProposal`, `FieldProposal` and `NamespaceProposal` are refused.
  - Changing or retiring a populated proposed type or field, retargeting a `FieldProposal`, and making a `NamespaceProposal` live or archiving it need the drop capability. A retired namespace stays retired.
  - A proposal spec that is not a string is refused.
  - `propose_index` can return `proposal_changed` when the recommendation changed while the call ran.
- **`ask` ids need a cue, and numbers are never dropped (#272).** A number is a shortId only after `#`, after an id word, or right after a singular type word. A bare number answers `unknown` where it used to run `shortId = 2025` or be ignored: "how many sales 2025", "items 2025", "todo 5 7", "categories 5 and the category". "todo 5 and todo 7" still gives `shortId in [5, 7]`. A judge's pick whose leftover words contain a digit escalates instead of running.
- **`ask` answers `unknown` where an adjective was ambiguous (#271).** "monthly total of subscriptions", where `monthly` could be a unit or a stored value, no longer silently filters. "the last 5 sales" no longer returns one row.
- **`ask` `asOf` must be within years 1000 to 9998 (#272),** otherwise the request fails with `400 invalid_params`.
- **Backfill re-embeds rows made by another model (#269).** After deploy, rows whose vector came from a different model id are re-embedded, at 50 rows per type per minute. Until then they are missing from dense recall.
- **A database migration adds nullable vectors (#270).** `0004_embeddings_nullable_vector` drops `NOT NULL` from `embeddings.embedding`. It changes metadata only and can run twice.

### Fixed

- **A dataset for a runtime-created namespace used the wrong field definitions (#274).** In a namespace made by `propose_namespace`, a field added with `propose_field` was treated by the default namespace's definitions. Sorting a proposed number field gave text order (`10, 9`) and now gives numeric order (`9, 10`). A walk over a proposed reference failed with "is not a crossRef" and now works. A mutate that spans namespaces had the same fault.
- **Auth and invites (#266, #267).**
  - A key created in a mutate that later rolled back could still sign in until the next cache reload. It now takes effect only on commit.
  - A token whose header or payload decodes to `null` gave a 500. It now gives 401.
  - An invite written through `/mutate` skipped the grant checks and the `_system:admin` opt-in, and could redeem into a key that failed every request. It now gets the same checks as `POST /_system/invites`. `updateManyInvite` is refused with `capability_unsupported`. A stored key row with an unparseable grant is skipped with one warning per key.
- **`run` scripts (#266, #267).**
  - The `maxWrites` cap could be bypassed by sending writes at once with `Promise.all`, and dry-run did not apply it. Both now count frames before sending, and a report waits for writes still in flight.
  - BigInt values in `run` output no longer fail. `s.log` prints them as digits.
  - Cancelling an MCP `run` call now stops the script.
  - Without an identity, the MCP `run` tool names the two environment variables to set.
- **Subscriptions reconnect with the right delay (#267).** A quiet subscription that dropped often climbed to the maximum delay. The delay now resets once a connection has stayed open long enough.
- **Concurrent writes (#266, #268).**
  - Creates of one type no longer wait on each other for a lock once its sequence exists. Two transactions creating the same two types in opposite orders no longer deadlock.
  - A `restrict` reference and a delete of its target could both commit, leaving a live reference to a deleted row. One of the two is now refused, with `restrict_violation` or `missing_referent`.
  - In the memory store, a second concurrent transaction shared the first's rollback. Transactions now run one at a time.
  - In the memory store, a purged and re-created row kept its old shortId. It now gets a new one, as on Postgres.
- **`ask` vocabulary failures are not cached (#266).** A cancelled request or a transient refusal (`aborted`, `query_timeout`, `store_busy`) during the vocabulary build left an empty profile that every caller with that principal got for five minutes. The build now fails and is not cached.
- **`ask` counts across archived rows (#265).** "How many SessionLog rows are there in total (archived or not)" answered `unknown`. "including archived" and "archived or not" now lift the default `archived = false` filter. "total rank of categories" is still a sum.
- **One bad row no longer blocks reindexing (#269).** A 4xx or 500 from Ollama's `/api/embed` is now an error for that row only, and reindex and backfill skip it. 401, 403, 404, 408, 429 and other 5xx still count as the embedder being unavailable. When backfill stops on an outage, the rest of the page is retried on the next pass.
- **Rows with no text are no longer retried forever (#270).** A row with null, empty or blank text keeps a marker, and backfill leaves it alone until the row changes. Before, it was re-read every pass, and real failures queued behind it waited hours. Markers never appear in recall results.
- **Recall and background jobs (#269).** Two recalls returning the same rows in opposite order could deadlock while boosting salience. The edge sweep no longer writes a column nothing reads. A formation pass inserts cluster members in one statement instead of up to 20,000.

## 1.0.0-beta.7 (2026-11-18)

Changes since 1.0.0-beta.6. One behaviour change in `ask`: a reading with words it could not read now answers `unknown` instead of running. The query API and error codes are unchanged.

### Changed

- **`ask` no longer runs a reading with words it could not read (#261).** When the parser's reading still has unexplained words and no judge settles them (no judge configured, or the judge timed out or escalated), the outcome is `unknown`, with `dropped` naming those words, and no query runs. Before, the reading ran without them and could return the whole type: one eval question returned all 97 open Todos with full bodies, 585 KB.

### Fixed

- **`ask` reads a number after an id word as a shortId (#261):** "the Todo with shortId 1752", "todo id 1752", "todo number 1752" and "todo with short id 1752" now resolve to `shortId eq 1752`, as `#1752` and `todo 1752` already did.
- **CI installs again (#262):** CI skips `onnxruntime-node`'s optional CUDA download, whose upstream GitHub release now returns 404. Dev-only; the published package does not depend on it.

## 1.0.0-beta.6 (2026-11-17)

Changes since 1.0.0-beta.5. Nothing breaks: error codes are unchanged, and only message text is clearer.

### Fixed

- **Three more errors name the fix (#259):**
  - A refused operator on a field lists the operators that field takes, and for a crossRef adds that `eq: null` tests for no reference.
  - A refused walk lists the walks that would work: for `in`, the crossRefs on other types that point at the current type; for `out`, the current type's own crossRefs.
  - A damaged cursor (`invalid_cursor`) says to pass the previous page's `nextCursor` back unchanged, instead of quoting the JSON parser's position.

## 1.0.0-beta.5 (2026-11-17)

Changes since 1.0.0-beta.4. Nothing breaks: the new call form is additive, and error codes are unchanged.

### Added

- **`run` scripts: `s.query` and `s.mutate` also take `(key, entry)` (#255),** the form `queryAll` and `byShortId` already take. `s.mutate(key, entry[])` is a batch. The whole-frame form is unchanged. Any other call throws naming both forms before anything is sent. The MCP `run` sandbox forwards both.

### Fixed

- **More errors name the fix (#256):**
  - `fields` or `idempotencyKey` sent inside `params` says it sits beside them.
  - An array used as an expression names the accepted forms, and for a one-field array (`["shortId"]`) the field it meant.

## 1.0.0-beta.4 (2026-11-17)

Changes since 1.0.0-beta.3. Nothing breaks: error codes are unchanged, and only message text is clearer.

### Fixed

- **Errors name the fix (#252):**
  - A refused HTTP request's `NetworkError` message carries the server's code and reason (`400 from <url>: <code>: <message>`), so a `run` script that prints only `message` sees what to fix. `status`, `code`, `serverMessage` and `body` are unchanged.
  - The query and mutate routes name the key or batch element of a malformed frame and show the frame shape, including `idempotencyKey`.
  - A list `unknown_param` that is a field of the type says filters go in `where`, with an example. A paging token under another name points at `params.cursor`.
  - `offset` without `aggregate` points at `params.cursor` for paging and `count: true` for a total.
  - A malformed expression object names the accepted forms and the keys it got.

## 1.0.0-beta.3 (2026-11-16)

Changes since 1.0.0-beta.2. One breaking change, announced in beta.2: the MCP server's default tool set.

### Changed

- **The MCP server registers the `core` tool set by default.** With `SUBSTRATE_MCP_TOOLS` unset or blank, `substrate mcp` registers `query`, `mutate`, `schema`, `recall`, `run` and `whoami`, as announced in 1.0.0-beta.2, and no longer logs a deprecation warning. Set `SUBSTRATE_MCP_TOOLS=all` (or `core,<name>`) for `propose_type`, `propose_field`, `propose_index`, `drop_namespace`, `drop_type` and `ask`.

### Fixed

- **A frame key other than `params`, `fields` or `idempotencyKey` is refused with `unknown_frame_key`.** It used to be ignored, so a filter sent as `{ "ns/Type": { "where": … } }` instead of inside `params` was dropped and the read returned every row. The refusal names the key and, for `where`, `limit`, `orderBy`, `cursor`, `count` and `offset`, says it belongs in `params`. This applies to query, mutate (including each element of a batch), subscribe and stream, and to `run` scripts' `s.queryAll`, which now throws. A caller that relied on the ignored key now gets an error for that frame.

## 1.0.0-beta.2 (2026-11-16)

Changes since 1.0.0-beta.1. Nothing breaks; one default is deprecated.

### Deprecated

- **The MCP server's default tool set (#244, #247).** An unset `SUBSTRATE_MCP_TOOLS` still registers every tool, and `substrate mcp` now logs a warning about it. From 1.0.0-beta.3 the default is the `core` preset: `query`, `mutate`, `schema`, `recall`, `run` and `whoami`. Agents that use `propose_type`, `propose_field`, `propose_index`, `drop_namespace`, `drop_type` or `ask` should set `SUBSTRATE_MCP_TOOLS=all` (or `core,<name>`). Set `core` to opt in now.

### Added

- **MCP for small-context models (#244):**
  - `SUBSTRATE_MCP_TOOLS` takes the presets `core` and `all`, mixed with tool names (`core,propose_type`).
  - Shorter tool descriptions. With `core`, what a session receives before its first call (tool definitions plus instructions, type overview included) went from about 31 KB to about 17 KB on our store.
  - A `mutate` refused for its shape (`unknown_field`, `missing_required_field`, `invalid_enum_value`, `invalid_field_type`) returns the refused type's write contract under `contract`.
  - Errors that say the fix: `not_found` and `missing_referent` on an id that isn't a UUID point at resolving a shortId; `unqualified_key` says when `params`, `fields` or `where` was sent as a frame key, and suggests `<ns>/<key>` when exactly one namespace has that name; a malformed MCP payload names the parser's position and shows a valid one.

### Changed

- **Performance (pg):**
  - A projection of column-backed fields no longer has a subquery, so those plans can run in parallel. The window fence is only used under an early-stopping `LIMIT` (#239).
  - A new type table lays its columns out by alignment, so rows are 5–8% smaller. Existing tables are unchanged (#241).

### Fixed

- **NL:** "in project X" resolves to a field filter, and "since last week" to an open range (#238).
- **Server:** builds against fastify 5.12.8, whose `addresses()` can return a pipe path (#245).
- **Dependencies:** fastify 5.12.8 (security), msgpackr 2.1.4.

## 1.0.0-beta.1 (2026-11-14)

The first beta. From here on the frame grammar, the wire format and the HTTP and MCP surfaces change only by addition. A breaking change goes through a deprecation first. See *Stability* in the [README](README.md#stability). Upgrading from an alpha takes the steps in [Upgrading to 1.0.0-beta.1](docs/upgrading-to-beta.md).

Changes since 1.0.0-alpha.21.

### Breaking

- **Date values must be instants (#1781).** A `date` value written through a mutation, and a filter operand on a date field, must carry a time and an offset (`2026-11-14T10:00:00Z`). Bare days and offset-less date-times are refused with `invalid_field_type` on writes and `type_mismatch` on filters. Stored rows are unaffected.
- **`_allowTableScan` is refused (#1955).** It was accepted and ignored. Queries, subscribes and streams that send it now get `unknown_param`.
- **`SUBSTRATE_PARTITION_BUDGET` is renamed `SUBSTRATE_TYPE_TABLE_BUDGET` (#1955).** The old name is still read while the new one is unset, and logs a deprecation warning.
- **The per-type `schema` is compact by default (#1787).** `GET /substrate/v1/schema/<ns>/<Type>`, and the MCP `schema` tool with a type, now name the type in generated CRUD mutations instead of repeating every field. That is about 70% smaller for a typical type. `?shape=full` (MCP `shape: "full"`) returns the old long form.
- **Nested walk rows omit a declared field they lack (#1842),** as top-level rows already do. These fields used to read `null`.
- **Streams take only `where` and `orderBy` (#1952),** the subscribe allowlist. Any other param is refused with `unknown_param` before the resolver runs.
- **Subscribe refuses params named `count`, `aggregate`, `groupBy`, `having` or `offset`** with `unknown_param` (#1951). It used to refuse them as `walks_in_subscription`.

### Added

- **Code mode:** `s.byShortId(key, n | n[], fields?)` on `ScriptContext`, also in the MCP `run` sandbox (#1785), and a typed `RecallHit` for `s.recall` (#1786).
- **Storage and health:** the storage report counts misfits (values kept under `$raw`) per field, and `/health` shows the total. `/health` never scans on its own request; a background count runs at most once every 5 minutes (#1898).
- **TUI:**
  - `/keys` can list revoked keys, read-only (`r`). The keys route takes `?filter=all` (#1914).
  - `/admin mutate` sends a raw mutate frame as the admin identity, after a preview and a typed confirmation (#1915).
- **NL:** a `fieldPhrases` value that doesn't fit its field's kind is dropped with a warning when rulings load (#1830).

### Fixed

- **Security:**
  - Batched `_system` writes now run their interceptors. An array mutate used to skip audit events and the last-admin guards (#1953).
  - A proposal for a type that has rows can be deleted, archived, or edited in any field boot replays only with the drop capability. The same applies to creating an applied proposal for such a type (#1792, #1954, #1956).
- **Walks:** one shared walk-grammar check replaces five separate ones (#1825).
- **Stores:**
  - The memory store enforces declared unique indexes (#1832) and keeps a row's first short id (#1846), as pg does.
  - A missing `short_ids` → `row_ids` foreign key is restored by migration `0008t` (#1845).
  - Statement-timeout cancels in the edges store and in recall answer `query_timeout`; recall's routes return 503 (#1836).
- **Admin:** `migrate-store` refuses a bad serve env before its preflight, with exit 2 (#1868).

### Internal

- A golden-eval set records Postgres's answers to a fixed set of queries and checks every change against them, plus a pre-merge pg CI job behind the `ready-to-merge` label (#1859).
- New tests: the NL-over-pg suite, and late-declared field parity (#1852).
- Flaky-test fixes: #1807, #1900, #1909, and `abort-fan-out`.

## 1.0.0-alpha.21

- The walk grammar's `among` pre-pick filter (#1810), walk fixes (#1822, #1823, #1824, #1827, #1829), and the walk grammar reference (#1826).
- MCP `query` and `mutate` accept a bare frame (#1835).
- Proposals refuse a field named `shortId` (#1927).
- `stop({ grace })` closes the `::1` listener (#1945).
- MCP release smoke script (#1949).
