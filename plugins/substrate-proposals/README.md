# substrate-proposals

Built-in coordinator plugin for adding namespaces, types and fields to a running Substrate.

An authorised agent extends the live schema without a code deploy:

- `_system_proposals/propose_namespace` creates a namespace, immediately queryable and mutatable through autoCRUD;
- `<ns>/propose_type` adds a type, with the standard create/update/delete/list surface, to an owned namespace;
- `<ns>/propose_field` adds a field to an existing type;
- `_system_proposals/propose_action` coins an `act` word for an existing type, usually through `define` in a sketch.

Each applies at once, unless the operator has put the namespace under the [approval gate](#approval-gate), where it waits until a second key approves it.

Each proposal is stored as a record (`NamespaceProposal`, `TypeProposal`, `FieldProposal`), so the change history is auditable and proposals are replayed on boot. The proposer is recorded from the caller's signed identity, never from a param.

A proposed `crossRef` may target a type in the namespace it is proposed into, or one in another namespace the proposer can read: a type in a namespace the plugin owns, or any stored type the engine has registered, code-defined types included. `onDelete` on a target the plugin does not own is `set_null` (the default), `cascade` or `orphan`, never `restrict`. A proposal is refused when the target has no type, when the proposer cannot read its namespace (the same refusal whether or not the type exists), when the type is not stored (a virtual type such as `recall/Hit`), when it sits in the `_system_proposals` control plane, or when `restrict` is asked of a type the plugin does not own. A walk may follow the reference across namespaces when the caller can read both, so a reference to another namespace serves joins and aggregates as well as reads.

`TypeProposal` and `FieldProposal` rows written directly through the engine meet the same reference rules, checked against the writer under a row lock; an update that can make a row live is checked on the merged row. A write that drops or redefines a field or type with stored rows through a `FieldProposal` or `TypeProposal` needs the drop capability, as `drop_type` does. Deleting, archiving or unapplying a live `NamespaceProposal`, or renaming its `ns`, takes the namespace off at the next boot, so it needs the drop capability in that namespace when the namespace holds stored rows, as `drop_namespace` does. Making one live (un-archiving, applying or un-superseding it, renaming its `ns`, or creating it applied) needs the drop capability in the namespace it names whatever its rows, so a dropped namespace stays retired. So do archiving a proposal, which retires its name once it was applied (an archived awaiting, rejected or withdrawn one does not), any change to or delete of an archived one, whose `ns` never changes, and a second proposal for a name that already has one not archived. `propose_namespace` needs only the propose capability (the drop capability is `admin`, and the plugin config does not set it; a plugin created in code with `proposeCapability: ''` turns this drop gate off along with the propose gate), and `createFieldProposal` is gated. `updateMany` and `deleteMany` on proposal types are refused. On all three proposal types `proposedBy` is the signed caller; setting it on update is refused with `client_supplied_server_field`.

On Postgres a proposed field gets no column on the request path. It is `pending`: its values live in the row's jsonb, reads, filters and sorts answer as they will once it has a column, and an index over it serves no read until the promotion sweep gives it one (every `SUBSTRATE_PROMOTE_INTERVAL_MS`, default 6 hours, or now with `substrate-admin promote-fields`). See [Operator decisions](../../docs/operator-decisions.md#fields).

Changes are additive, with one exception: `propose_field` with a `valueMap` narrows an existing enum and first rewrites every stored value the map names. That path changes data as well as schema and cannot be undone by the plugin, so grant `substrate.propose` only to callers you would trust with a bulk update of the owned namespaces.

## Names and text

What a proposal may be called and may say is checked when it is proposed. Stored proposals are not re-checked on boot, so a record written before a rule still replays.

- **Names.** A type or field name matches `[A-Za-z_][A-Za-z0-9_]*`. A new field name is at most 60 characters and may not be lower case ending in an underscore and eight hex characters.
- **Look-alikes.** A new type name may not read as another type of the namespace, a new field name as another field of the type, or a newly coined word as another action or built-in verb of the type. Two names read alike when they differ only by case, or only in `I`, `l`, `1` (one group) and `O`, `0` (another): `AgentRuIe` beside `AgentRule`, `c0unt` beside `count`. The refusal is `invalid_params` and names the existing name. Proposing a name that already exists is answered as it always was. A type that waited for approval is checked again when approved.
- **Reasons.** `proposedReason`, the `reason` of `approve_proposal` and `reject_proposal`, and the `reason` of `propose_index` are at most 2000 characters. Line breaks and tabs are allowed; other control characters, bidi controls and zero-width characters are refused with `invalid_params`.
- **Enum values.** A proposed enum value or alias is a non-empty string of at most 200 characters with no control, bidi or zero-width characters (`invalid_field_spec`). The keys and targets of a `valueMap` meet the same rule (`invalid_params`).

## Actions

`propose_type` takes an optional `actions` map beside `fields`, declared as code declares actions (`past`, `params`, `set`, `kind: 'create'`, `then`). They are published for every caller with the type, with no evidence period. A `then` target must be declared in code or born with a type, never a coined word. Archiving or rewriting a type that another type chains into is refused with `action_chained`.

Words for an existing type are coined with `define Type.name field=value …` in an `act` sketch (see [`docs/act.md`](../../docs/act.md#coining-actions)). A coined word is usable only by its proposer until 5 committed uses, at least an hour apart, promote it; in a gated namespace it then waits for approval (see [Approval gate](#approval-gate)). Each is stored as an `ActionProposal` record in `_system_proposals`.

- **Opting an agent in.** Add `_system_proposals` with `mutate` to the agent's key, by invite or key patch. It also needs `mutate` on the namespace of the target type. A `'*'` grant covers `_system_proposals`, so a key with `'*'` and `mutate` can coin with no opt-in, and one with `'*'` and `read` can read every `ActionProposal`. Grant `read` on `_system_proposals` to operators only, because it shows every `ActionProposal` (target type, sketch and proposer) across namespaces.
- **Veto and retire.** Archive the `ActionProposal` record. This needs `admin` in the word's target namespace. Archiving a pending or earned word vetoes it, and archiving a published one retires it. The name stays closed on that type. Other client writes to the record are refused.
- **Withdraw.** The coiner takes back its own pending or earned word with `_system_proposals/withdraw_proposal` and the record's `id`, which needs what coining needs. The record ends `withdrawn` and the name is free again. A published word is not withdrawn; it is retired.
- **Caps.** 10 published coined words per type, 20 pending per proposer per namespace, and a pending word lapses after 30 days unused.

## Approval gate

By default a proposal applies the moment it is made. The approval gate is opt-in. In a gated namespace a proposal is stored and waits, and nothing changes until a second key approves it.

The server verifies keys, not people: "a second key" means a different key, which could still be held by the same person or agent, so give the approve capability only to keys you chose to decide and keep it off the keys that propose.

### What waits

- **Types and fields.** In a gated namespace, `propose_type` and `propose_field` store the proposal with `status: "awaiting"` and `applied: false` and change nothing else: no type or field is added, no stored value is rewritten, no other instance is told. Actions born with a type wait with it.
- **Namespaces.** With `gateNewNamespaces` on, `propose_namespace` stores the `NamespaceProposal` as `awaiting` and installs nothing. Approving it installs the namespace gated from birth, so its own types and fields wait too.
- **Coined words.** A word coined on a type in a gated namespace counts its uses as usual, but at 5 counted uses it becomes `earned` instead of published. It stays usable by its coiner alone, further uses are not counted, and it does not lapse. See [Coined words under the gate](#coined-words-under-the-gate).
- `propose_index` does not wait. It has its own capability, `substrate.index`.

A waiting proposal holds its name, as an applied one does: proposing the same type again is refused `type_already_proposed`, the same field `field_already_proposed`, the same namespace `namespace_already_proposed`. A rejected or withdrawn proposal frees its name.

### Configuration

Three keys in `<SUBSTRATE_PLUGIN_DIR>/substrate-proposals.config.json`, read at boot:

| Key | Default | What it does |
|---|---|---|
| `gatedNamespaces` | `[]` | Namespaces whose proposals wait. `"*"` gates every namespace except `_system_proposals`. |
| `gateNewNamespaces` | `false` | Whether `propose_namespace` waits for approval. A namespace approved this way is gated from birth, whatever this switch says later. |
| `approveCapability` | `"substrate.approve"` | The capability that approves and rejects. It cannot be empty. |

With the defaults nothing waits. To gate the owned namespace `app` and every new namespace:

```json
{ "ownedNamespaces": ["app"], "gatedNamespaces": ["app"], "gateNewNamespaces": true }
```

A plugin created in code with `createProposalsPlugin` takes the same three keys. It refuses an empty `approveCapability` always, and an empty `proposeCapability` when `gatedNamespaces` or `gateNewNamespaces` is set.

A gated namespace in which no key holds the approve capability is frozen: its proposals wait until a key does.

### Deciding

| Mutation | Where | Who | Params |
|---|---|---|---|
| `approve_proposal` | `<ns>/approve_proposal` for a `TypeProposal` or `FieldProposal` in `<ns>`. `_system_proposals/approve_proposal` for a `NamespaceProposal` or an earned word (`ActionProposal`). | A key holding the approve capability where the change lands: in `<ns>`; in `_system_proposals` for a namespace, which does not exist yet; in the word's namespace for a word. Never the key that proposed it. | `id`; `reason`, optional, refused for a word |
| `reject_proposal` | `<ns>/reject_proposal`, or `_system_proposals/reject_proposal` for a `NamespaceProposal`. | A key holding the approve capability in `<ns>`, or in `_system_proposals` for a namespace. | `id`; `reason`, required |
| `withdraw_proposal` | `<ns>/withdraw_proposal`, or `_system_proposals/withdraw_proposal` for a `NamespaceProposal` or a word. | Only the key that proposed it, holding the propose capability in `<ns>` (in `_system_proposals` for a namespace). For a word, what coining it needs: `mutate` in the word's namespace. | `id` |

Each takes the proposal row's `id`, which is a UUID. A `shortId` is refused with `invalid_params`, because short ids are numbered per type and could name either kind of record. Each answers with the proposal row as stored. `substrate-tui` has a view for this: `/approvals` lists what is waiting and, with admin unlocked, approves and rejects as the admin key, which needs the approve capability like any other approver.

- **Only an awaiting proposal is decided.** One already decided, archived or superseded by code is refused `not_awaiting`.
- **The proposer cannot approve.** The key that proposed a proposal is refused `self_approval`, whatever capabilities it holds. Withdrawing is the proposer's alone (`not_proposer`).
- **Approval re-checks the world, then applies.** It re-runs the checks that do not depend on the caller (the name still free, crossRef targets and the target type still there, the field not already added, a namespace's name not retired and its dataset provisioned), then applies the proposal as an ungated propose would have. If a check fails, the refusal names it and the proposal stays `awaiting`. For a field that narrows an enum with a `valueMap`, the map is checked against the vocabulary as it is now and the stored values are rewritten inside the approver's transaction.
- **Rejecting needs a reason** (`reason_required`). A rejected or withdrawn proposal stays as a record, and frees its name.
- **The decision is recorded on the row:** `status`, `decidedBy` (the deciding key), `decidedAt` and `decisionReason`. Approve, reject and withdraw each stamp `decidedBy` and `decidedAt` from the plugin's clock, for every kind; only a withdrawn word is also archived. These fields, and `gated` on a `NamespaceProposal`, are set only by the server; a client write naming one is refused `client_supplied_server_field`, or `gated_direct_write` in a gated namespace.

**An admin keeps delete and archive only.** In a gated namespace a client cannot create a proposal record, and may update one only to archive it. Every other write is refused `gated_direct_write`, for every key, `proposedReason`, `proposedAt` and `resultingSchemaVersion` included, so no key approves anything by editing the row and the record keeps who proposed, when and why. (An ungated namespace still lets a key that can propose change those three.) Archiving or deleting a proposal that is awaiting, rejected or withdrawn needs the drop capability (`admin` unless configured); its proposer removes an awaiting one with `withdraw_proposal` instead. Archiving an applied one is governed by the rules above, as in an ungated namespace. On the control plane, `NamespaceProposal` records are held the same way while `gateNewNamespaces` is on, and the record of a gated namespace always, which no client may delete. The refusal there says either that new namespaces wait for approval (`gateNewNamespaces`) or that the namespace is gated, so its record is held.

### Statuses

- `TypeProposal`, `FieldProposal` and `NamespaceProposal`: `awaiting`, `applied`, `rejected`, `withdrawn`. A proposal applied without the gate is stored `applied` with no decision fields. Rows written before the gate existed have no status.
- `ActionProposal` (coined words): `pending`, `earned`, `promoted`, `vetoed`, `retired`, `superseded`, `withdrawn`.

### Coined words under the gate

- **Approve.** A key holding the approve capability in the word's namespace, other than the coiner, sends `_system_proposals/approve_proposal` with `{ id }` only. A word's approval takes no `reason` (`invalid_params`), because its record keeps none. The type's limit of 10 published words still holds: approval is refused `pending_cap` while the type is full. Approval re-runs the checks the word passed when coined, against its type as it is now: a type dropped since, made again without a field the word sets, or declaring an action of the word's name, refuses it with the code `propose_action` would give (`unknown_type`, `invalid_params` or `action_taken`), and the word stays `earned` for its coiner to withdraw or an admin to veto.
- **Review the definition, not the sketch.** Find earned words by reading `_system_proposals/ActionProposal` where `status` is `earned` (this needs `read` on `_system_proposals`). `declJson` is the definition that will be published. `sketch` is the coiner's free text and is not checked against it.
- **Frozen until decided.** An earned word cannot change: a `define` of its name with a different definition, or by another key, is refused `action_taken`, and it never lapses. The coiner's identical `define` changes nothing.
- **Withdraw.** The coiner takes a pending or earned word back with `_system_proposals/withdraw_proposal` `{ id }`. This needs what coining needs, `mutate` in the word's namespace (and `mutate` on `_system_proposals`, as every call there does), not the propose capability; a key holding the propose capability but not that is refused. The record ends `withdrawn` and archived, and the name is free for anyone to coin again as a new record. A promoted word is refused `not_awaiting`: once shared, only a veto removes it.
- **Veto.** A word is not rejected (`reject_proposal` refuses it with `invalid_params`). Saying no is the veto: archive its `ActionProposal` record with the drop capability in the word's namespace. A veto closes the name on that type for good. So the only ways to change an earned word are for its coiner to withdraw it and coin again, or a veto, which costs the name.

### Worked example

The operator gates the owned namespace `app`:

```json
{ "ownedNamespaces": ["app"], "gatedNamespaces": ["app"] }
```

Two keys, with grants in `app`:

- `agent-a`, which proposes: `{ "app": ["read", "mutate", "substrate.propose"] }`
- `owner-b`, which decides: `{ "app": ["read", "mutate", "substrate.approve"] }`

Each step below is one `mutate` frame (`POST /substrate/v1/mutate`, or the MCP `mutate` tool), sent by the key named.

**1. `agent-a` proposes a type.**

```json
{ "app/propose_type": {
    "params": {
      "typeName": "Shipment",
      "fields": { "carrier": { "kind": "scalar", "type": "string" } },
      "proposedReason": "Track outgoing shipments."
    },
    "fields": { "id": true, "typeName": true, "status": true, "applied": true } } }
```

The row comes back with `status: "awaiting"` and `applied: false`. `app/createShipment` does not exist yet: a call to it is refused `unknown_name`.

**2. `owner-b` reviews what is waiting.** Nothing notifies approvers, so they poll. Types and fields wait in the namespace:

```json
{ "app/TypeProposal": {
    "params": { "where": { "status": { "eq": "awaiting" } } },
    "fields": { "id": true, "typeName": true, "fieldsJson": true, "proposedBy": true, "proposedReason": true } },
  "app/FieldProposal": {
    "params": { "where": { "status": { "eq": "awaiting" } } },
    "fields": { "id": true, "targetType": true, "fieldName": true, "fieldSpecJson": true, "proposedBy": true, "proposedReason": true } } }
```

New namespaces and earned words wait on the control plane, which needs `read` on `_system_proposals`:

```json
{ "_system_proposals/NamespaceProposal": {
    "params": { "where": { "status": { "eq": "awaiting" } } },
    "fields": { "id": true, "ns": true, "proposedBy": true, "proposedReason": true } },
  "_system_proposals/ActionProposal": {
    "params": { "where": { "status": { "eq": "earned" } } },
    "fields": { "id": true, "targetNamespace": true, "targetType": true, "name": true, "declJson": true } } }
```

**3. `owner-b` approves it,** with the `id` from step 1 or 2.

```json
{ "app/approve_proposal": {
    "params": { "id": "<the TypeProposal id>", "reason": "Fields reviewed." },
    "fields": { "status": true, "applied": true, "decidedBy": true, "decidedAt": true, "decisionReason": true } } }
```

The row now reads `status: "applied"`, `applied: true`, `decidedBy: "owner-b"`. `app/Shipment` is in the schema, and `app/createShipment` works for any key the namespace admits. Had `agent-a` sent this frame, it would have been refused: `policy_denied` without the approve capability, and `self_approval` even with it.

**4. A rejection.** `agent-a` proposes `Invoice` the same way, and `owner-b` rejects it:

```json
{ "app/reject_proposal": {
    "params": { "id": "<the Invoice proposal id>", "reason": "Invoices belong in the billing namespace." },
    "fields": { "status": true, "decisionReason": true } } }
```

The row reads `status: "rejected"` and stays for the record. The name `Invoice` is free: proposing it again stores a new proposal.

**5. A withdrawal.** `agent-a` proposes `Parcel`, then takes it back before anyone decides:

```json
{ "app/withdraw_proposal": {
    "params": { "id": "<the Parcel proposal id>" },
    "fields": { "status": true } } }
```

The row reads `status: "withdrawn"` and the name is free. `owner-b` could not have sent this: it lacks the propose capability (`policy_denied`), and any key other than the proposer's is refused `not_proposer`.

### Limits and sharp edges

- **Keys, not people.** The gate proves that a second key approved, never that a second person did. Whoever holds both a proposing key and an approving key can approve their own work.
- **Every host sharing a store must be configured alike.** Set `gatedNamespaces`, `gateNewNamespaces` and the capabilities the same way on every instance. An instance without the gate, whether by a config split or because it still runs an older plugin during a rolling deploy, applies proposals at once and promotes coined words by use; the gated instances then install what it applied.
- **Nothing un-gates a namespace born gated.** Turning `gateNewNamespaces` off does not, and no client write to its record can. `drop_namespace` is the only way to remove its record. The one exception is the operator's config: listing such a namespace in `ownedNamespaces` makes it a configured namespace, gated only if `gatedNamespaces` lists it too.
- **A key holding admin everywhere can drop the records themselves.** `drop_type` on the control plane's `NamespaceProposal` deletes every namespace record; after a restart, a re-proposal brings a namespace that was born gated back ungated.
- **A namespace taken off `gatedNamespaces`** applies new proposals at once. Its awaiting proposals stay awaiting, and can still be approved, rejected or withdrawn; boot never applies them while they wait. Its earned words stay frozen until approved, vetoed or withdrawn, and keep counting against their coiner's limit of 20 pending words.
- **Words in namespaces the plugin does not own.** `gatedNamespaces` may name a namespace defined in code, and words coined on its types are then gated. At boot the plugin still logs that `gatedNamespaces` names a namespace that is not owned or hot-added; that warning is true of types and fields only. `"*"` gates words in every namespace.
- **The `define` reply** still says a new word goes public after 5 uses an hour apart. In a gated namespace it waits as `earned` instead.
- **A word's approval reason is not stored**, so `approve_proposal` refuses one for a word.
- **A veto racing a withdrawal.** If the coiner's withdrawal commits first, the veto still answers success, the record stays `withdrawn`, and the name stays free.
- **Rolling upgrades and withdrawn words.** An instance still on a plugin from before the gate sees a withdrawn word as an archived one, and treats its name as closed until it is upgraded.
- **An empty drop capability.** The config file refuses an empty `dropCapability`, but a plugin created in code with `dropCapability: ''` turns the drop checks off. In a gated namespace, any key that can write proposal records (the propose capability) can then archive or delete another key's awaiting, rejected or withdrawn proposals. That removes proposals and never makes one live, and does not retire a namespace name: only an archived applied `NamespaceProposal` does.
- **Store-admin routes.** `POST /substrate/v1/_system/backfill-field` and `normalise-vocab` write only `proposedReason` on proposal records, for every caller, admin included. Any other field is refused 403 `forbidden_field`, and the `substrate backfill-field` CLI exits 2 on that refusal. They can still rewrite the `proposedReason` of an awaiting proposal, which changes neither what it applies nor who proposed it.
- **An approver who cannot read the namespace.** Approving a `valueMap` narrowing returns the applied row without its `migration` counts, and a rewrite that refuses (such as `unmapped_source_values`) answers with its code only, since the details quote stored values. The proposal stays `awaiting`.
- **A peer that cannot read the control plane fails closed.** An instance told of a new namespace that it cannot check against `_system_proposals` installs nothing (the next boot picks it up). On an instance with the gate configured, a hot-added namespace it holds ungated becomes gated until restart; if that instance applies a proposal for the namespace while it is in that state, the record stores `gated: true` and the namespace stays gated for good. An instance with no gate config does not guess: the next proposal, direct write of a proposal record, or use that would promote a word in that namespace reads the control plane again first, and is refused `store_busy` (retry) while it still cannot.
- **Control-plane refusals are counted as rolled-back frames.** `_system_proposals/approve_proposal`, `reject_proposal` and `withdraw_proposal` check their rights inside the resolver, not through a registry policy. A refusal still answers `policy_denied`, but the engine counts it under `engine_frame_rolled_back`, not `engine_policy_denied`.
- **Withdrawing needs the right to propose.** For types, fields and namespaces, a proposer whose propose capability has been removed cannot withdraw (`policy_denied` comes before `not_proposer`); an approver can still reject. For a word the right is what coining needs, as above.
- **`propose_index`** refuses `add` and `orderedBy` on the proposal record types themselves (`index_on_code_defined_type`), gated or not.

## Where it fits

Proposals is built into `@mnmal-ai/substrate`: it loads whenever the binary sits in `SUBSTRATE_PLUGIN_DIR`, and there is nothing to install. Its exports are available from `@mnmal-ai/substrate/proposals`. `propose_namespace`, `propose_type` and `propose_field` require the `substrate.propose` capability on the caller's identity, and `propose_index` requires `substrate.index` in the namespace it indexes; without it the policy answers `policy_denied`. `propose_action` needs no capability, only the namespace grants under [Actions](#actions).

## Usage

Configure it in `<SUBSTRATE_PLUGIN_DIR>/substrate-proposals.config.json`. The defaults are `ownedNamespaces: []` and `proposeCapability: "substrate.propose"`. List the namespaces the plugin owns:

```json
{ "ownedNamespaces": ["sandbox"], "proposeCapability": "substrate.propose" }
```

The capability check cannot be switched off through the plugin config, so proposing needs auth on and a key granted the capability. To make proposals wait for approval, see [Approval gate](#approval-gate).

## More

- The plugin's onboard document, with the full field grammar, collision codes and worked examples: `GET /substrate/v1/plugins/substrate-proposals/onboard` on a running instance
- Spec: §5.15, [`docs/substrate-from-first-principles.md`](../../docs/substrate-from-first-principles.md)
- Source: `plugins/substrate-proposals/src/`
