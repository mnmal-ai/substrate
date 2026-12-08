/**
 * Onboard contribution for substrate-proposals. Returned verbatim by the
 * binary's `GET /substrate/v1/onboard` under
 * `instructions.plugins["substrate-proposals"]`, and served directly at
 * `GET /plugins/substrate-proposals/onboard` by `registerOnboardRoute`.
 *
 * Target reader: a cold-start agent that can see `propose_namespace`,
 * `propose_type`, and `propose_field` in the federated schema but doesn't
 * know when or how to reach for them. This body explains the workflow, the
 * wire shape, and the guardrails — enough for an LLM to compose a correct
 * call without reading plugin source.
 */

import { JSON_HEADERS } from '@mnmal-ai/substrate-compose';
import type {
  PluginRouteContext,
  PluginRouter,
  SubstrateResponse
} from '@mnmal-ai/substrate-types';
import { CONTROL_NAMESPACE } from './control-plane.js';
import { DEFAULT_APPROVE_CAPABILITY, type GateConfig } from './gate.js';

export interface OnboardBody {
  plugin: string;
  description: string;
  capability: string;
  whenToUse: string[];
  mutations: {
    propose_namespace: MutationDoc;
    propose_type: MutationDoc;
    propose_field: MutationDoc;
  };
  fieldSpecJson: {
    description: string;
    variants: Record<string, unknown>;
  };
  constraints: string[];
  collisions: Record<string, string>;
  approvalGate: {
    summary: string;
    gatedNamespaces: readonly string[] | 'every namespace';
    newNamespacesWait: boolean;
    approveCapability: string;
    mutations: {
      approve_proposal: MutationDoc;
      reject_proposal: MutationDoc;
      withdraw_proposal: MutationDoc;
    };
    refusals: Record<string, string>;
  };
  examples: {
    addNewNamespace: Record<string, unknown>;
    addNewType: Record<string, unknown>;
    addFieldToExistingType: Record<string, unknown>;
    addCrossNamespaceEdge: Record<string, unknown>;
  };
}

interface MutationDoc {
  summary: string;
  frameKey: string;
  params: Record<string, string>;
  returns: Record<string, string>;
}

export function buildOnboardBody(
  ownedNamespaces: ReadonlyArray<string>,
  gate: GateConfig = {}
): OnboardBody {
  return {
    plugin: 'substrate-proposals',
    description:
      'Lets authorised agents add new namespaces, new types, and new fields at runtime. ' +
      'Proposed namespaces and types become immediately queryable/mutatable via autoCRUD — ' +
      'no restart, no code change — except where the approval gate holds them until a key ' +
      'with the approve capability approves them (see approvalGate). The reserved control-plane namespace ' +
      `\`${CONTROL_NAMESPACE}\` is always installed; it houses the NamespaceProposal autoCRUD ` +
      'type that records every runtime namespace addition for audit + restart recovery. ' +
      'Statically-owned namespaces in this deployment: ' +
      (ownedNamespaces.length > 0
        ? ownedNamespaces.join(', ')
        : '(none — runtime-only via propose_namespace)'),
    capability:
      'Every propose_* call is gated by the `substrate.propose` capability on the caller identity ' +
      "(or the name set by the plugin's `proposeCapability` config). Without the capability, " +
      'the policy denies with code `policy_denied`.',
    whenToUse: [
      'Reach for propose_namespace when you need a brand-new namespace (e.g. per-user / per-tenant ' +
        'partition) that no current ownedNamespace covers. Hot-added namespaces support the same ' +
        'propose_type / propose_field surface as static ownedNamespaces.',
      "Reach for propose_type when the user describes a concept you don't see in the schema and an " +
        "owned namespace covers that domain (e.g. user asks you to 'track the books they lend out' " +
        'and `home` is an owned namespace).',
      'Reach for propose_field when an existing type needs a new attribute (additive) or a new edge ' +
        '(via a `crossRef` fieldSpec).',
      "DON'T propose for a one-off container — ask yourself if the concept is durable. A proposal " +
        'shipped into the typed store is a commitment.',
      "DON'T propose_type if the namespace is code-declared and outside ownedNamespaces. Propose " +
        'will reject with `unowned_namespace` — propose_namespace it first if appropriate.'
    ],
    mutations: {
      propose_namespace: {
        summary:
          'Hot-add a new namespace to the live engine without a restart. The new ns becomes ' +
          'immediately addressable by propose_type / propose_field. Recorded as a NamespaceProposal ' +
          `row in the \`${CONTROL_NAMESPACE}\` control-plane ns for audit + restart recovery.`,
        frameKey: `${CONTROL_NAMESPACE}/propose_namespace`,
        params: {
          ns: 'string — the new namespace name. Cannot be the reserved control-plane name.',
          proposedReason: 'string — short human-readable rationale'
        },
        returns: {
          id: 'uuid — the NamespaceProposal record id',
          ns: 'string',
          applied: 'boolean — true once the namespace is live in the engine',
          status: "'awaiting' when new namespaces wait for approval, else 'applied'",
          appliedAt: 'ISO-8601 datetime',
          proposedBy: 'string — the signed caller id; never taken from params',
          'proposedAt / proposedReason': 'when, and the echoed rationale',
          supersededByCode:
            'boolean — true when a later code deploy adds the same ns to static ownedNamespaces'
        }
      },
      propose_type: {
        summary: 'Create a new type + its autoCRUD surface in one atomic write.',
        frameKey: '<ns>/propose_type  where <ns> must be in ownedNamespaces',
        params: {
          typeName: 'string — PascalCase, unique within the namespace',
          fields:
            'object — FieldSpecJson map keyed by camelCase field name (see fieldSpecJson below)',
          proposedReason: 'string — short human-readable rationale',
          orderedBy:
            'optional { "<field>": "asc"|"desc" } — ask yourself what order this is usually read in. ' +
            'A date or number field, or createdAt / updatedAt. Defaults to createdAt desc.',
          indexes:
            'optional [{ fields: [...] }] — indexes the usual reads need. Never unique or named. ' +
            'Needs no extra capability on a new type; changing them later needs substrate.index.',
          expectedSize: 'optional "small"|"large" — "large" gets index advice sooner',
          actions:
            'optional { <name>: ActionDecl } — act words published with the type, as code declares them: ' +
            '{ archive: { past: "archived", set: { status: "archived" } } }. A then target must be declared ' +
            'in code or born with a type, never a coined word. Later words go through define.'
        },
        returns: {
          id: 'uuid — the TypeProposal record id',
          typeName: 'string',
          applied: 'boolean — true once the type is live in the registry',
          status: "'awaiting' in a gated namespace, else 'applied'",
          appliedAt: 'ISO-8601 datetime',
          resultingSchemaVersion:
            'string — schemaVersion hash of the registry AFTER this proposal applied; null until applied',
          proposedBy: 'string — the signed caller id; never taken from params',
          'proposedAt / proposedReason': 'when, and the echoed rationale',
          supersededByCode: 'boolean — true when a later code deploy declared the same name'
        }
      },
      propose_field: {
        summary: 'Add one field to an existing type (code-declared or previously proposed).',
        frameKey: '<ns>/propose_field  where <ns> is the namespace containing targetType',
        params: {
          targetType: 'string — name of the type to extend',
          fieldName: 'string — new field, camelCase, unique on this type',
          fieldSpec: 'FieldSpecJson — single field; see variants below',
          proposedReason: 'string',
          valueMap:
            'optional — stranded source value → target value (null to knowingly strand). ' +
            'Only for enum narrowing: runs migrate-first-then-narrow. ' +
            'Without it, re-proposing an existing field with a different spec is refused.'
        },
        returns: {
          id: 'uuid — the FieldProposal record id',
          targetType: 'string',
          fieldName: 'string',
          applied: 'boolean',
          status: "'awaiting' in a gated namespace, else 'applied'",
          appliedAt: 'ISO-8601 datetime',
          resultingSchemaVersion:
            'string — schemaVersion hash of the registry AFTER this proposal applied; null until applied',
          valueMapJson: 'the supplied map as JSON, null when none',
          migration:
            'present only when the destructive path ran — { migrated, stranded, rowsScanned, truncated }'
        }
      }
    },
    fieldSpecJson: {
      description:
        'Narrow wire format mirroring the autoCRUD-expressible subset of FieldDef. Only these ' +
        'four shapes are accepted. Anything more expressive needs code + PR.',
      variants: {
        scalar: {
          shape:
            '{ kind: "scalar", type: "string"|"number"|"int16"|"int32"|"int64"|"boolean"|"date"|"json", indexed?: bool, nullable?: bool }',
          notes:
            'indexed is unset by default (no index; crossRef defaults to indexed: true). No field needs an index to filter, and non-json scalars sort without one, so set indexed: true only where a read needs the speed. indexed: false also marks a field as not a search handle (long-form prose). json filters by path only and never sorts. readonly is reserved for engine-managed fields. ' +
            "Integers: pick the narrowest of int16 (-32768..32767), int32 (about ±2.1e9) or int64 (about ±9.2e18; a decimal string on the wire past 2^53) that holds every value the field will ever take, since a field's type cannot change once it has rows; when unsure, go one wider. Use number for fractional values. " +
            'Use type:"json" for arbitrary nested blobs you do not need to filter on (audit details, free-form metadata). ' +
            'Use kind:"struct" instead when you have a known nested shape and want per-field where-clause support.'
        },
        crossRef: {
          shape:
            '{ kind: "crossRef", ns: string, type: string, onDelete?: "set_null"|"cascade"|"restrict"|"orphan", indexed?: bool, nullable?: bool }',
          notes:
            'Use crossRef to declare an edge. The target may be a type in the namespace you propose into, ' +
            'or, in another namespace you can read, a type in an ownedNamespaces namespace or any stored ' +
            'type (code-defined included). onDelete defaults to ' +
            '"set_null"; on a target the plugin does not own it is set_null, cascade or orphan, never restrict. ' +
            'Virtual types (such as recall/Hit) are refused. A walk may cross it when the caller can read both namespaces. ' +
            'For N:M, propose a join type with two crossRef fields — v2 does not model N:M natively.'
        },
        struct: {
          shape: '{ kind: "struct", fields: Record<string, FieldSpecJson>, nullable?: bool }',
          notes: 'Nested struct; each inner field is itself a FieldSpecJson.'
        },
        list: {
          shape: '{ kind: "list", of: FieldSpecJson, nullable?: bool }',
          notes:
            'Homogeneous list. For list-of-struct: { kind: "list", of: { kind: "struct", ... } }.'
        }
      }
    },
    constraints: [
      'AutoCRUD-only: every proposed type gets the standard create/get/update/delete/list surface. ' +
        'No custom resolvers — those require code.',
      'Additive, with one exception: propose_type rejects if the name exists; propose_field ' +
        'rejects with `destructive_change_required` if the field exists with a different spec, ' +
        'unless the change narrows an enum and a valueMap is supplied. That path rewrites every ' +
        'stored value the map names before narrowing, so it changes data, not just schema.',
      'First-past-the-post: concurrent proposes of the same name (namespace, type, or field) are ' +
        'serialised by a lock on that name — a schema-scoped advisory lock on a pg backend, a ' +
        'process-local lock otherwise. The first to take it wins; the next reads its row and gets ' +
        '`namespace_already_proposed` / `type_already_proposed` with the prior proposedBy/at in ' +
        'details, or, for a field with an identical spec, the prior FieldProposal row.',
      'Engine-injected fields: every proposed type gets a readonly+indexed `shortId: number` ' +
        'field auto-added by the plugin — callers must NOT declare shortId themselves.',
      'Proposals are first-class data: every NamespaceProposal / TypeProposal / FieldProposal is ' +
        `queryable as a normal type. NamespaceProposal lives in \`${CONTROL_NAMESPACE}\`; ` +
        'TypeProposal / FieldProposal live in their target namespace.',
      'Hot-added namespaces are first-class: a namespace created via propose_namespace supports ' +
        'the same propose_type / propose_field surface as a static ownedNamespace, and survives ' +
        'restarts via NamespaceProposal replay on cold boot.'
    ],
    collisions: {
      namespace_already_proposed:
        'A NamespaceProposal with this ns name already exists (not archived, rejected or withdrawn). First-past-the-post — ' +
        'the prior proposer wins. Error details include `{ by, at }` from the prior proposal so the ' +
        'caller can decide whether to retry under a different name or proceed against the existing ns. ' +
        'Exception: if your own earlier propose_namespace for this ns failed part-way (its row is ' +
        'still applied=false), re-sending it under the same identity completes it instead.',
      namespace_retired:
        'This ns was proposed and later dropped. Its name stays reserved, because keys and invites ' +
        'grant namespaces by name and would otherwise reach a new namespace under the old one. Pick a different name.',
      invalid_namespace:
        `Reserved or malformed ns. The control-plane name (\`${CONTROL_NAMESPACE}\`) cannot be proposed; ` +
        'a name must match [A-Za-z0-9_-]+, and a namespace the host already installed is rejected. Pick a different name.',
      dataset_not_provisioned:
        'The host has not registered a dataset for the requested ns. propose_namespace will not ' +
        "auto-provision storage — backend selection is the host's responsibility. Ensure the " +
        'binary or embedding host wires `datasetFor(ns)` before calling.',
      type_already_proposed:
        'A TypeProposal with this typeName already holds the name in the namespace: applied, or ' +
        'awaiting a decision (a rejected or withdrawn one does not). Use propose_field to extend an ' +
        'applied type; do not re-propose.',
      field_already_proposed:
        'A FieldProposal for this targetType.fieldName is awaiting a decision. Wait until it is ' +
        'approved, rejected or withdrawn.',
      type_already_exists:
        'A code-declared type (or a previously-applied proposal) already owns this name. Same ' +
        'resolution path as above.',
      destructive_change_required:
        'A field of the same name exists on targetType with a different spec. This is a destructive ' +
        'change. Pick a different fieldName, or accept that evolving the shape ' +
        'needs code.',
      unknown_type: 'targetType is not registered. propose_type it first.',
      unowned_namespace:
        "Namespace isn't in this plugin instance's ownedNamespaces and has not been hot-added via " +
        'propose_namespace. Either propose_namespace it first, or accept that proposals are scoped ' +
        'per-deployment.',
      invalid_field_spec:
        'fieldSpec did not match one of the four allowed shapes (scalar / crossRef / struct / list), ' +
        'or a crossRef target was refused: no such type, a namespace other than the one you propose ' +
        'into that you cannot read (the same answer whether or not the type exists), a type with no ' +
        'storage, the control plane, or restrict on a type this plugin does not own. ' +
        'Or an enum value or alias is not a non-empty string of at most 200 characters, or ' +
        'holds a control, bidi or zero-width character. ' +
        'Check kind, nesting, type spellings, onDelete, crossRef targets and enum values.',
      invalid_params:
        'A required param is missing or malformed: typeName / targetType / fieldName must match ' +
        '[A-Za-z_][A-Za-z0-9_]*, fields must be a non-empty object, proposedReason a string. ' +
        'A new field name is at most 60 characters, may not be lower case ending in an ' +
        'underscore and eight hex characters, and may not differ from another field of the ' +
        'type only by case. A new type name, field name or coined word may not read as an ' +
        'existing one: differing only by case, or only in I, l, 1, O or 0. The message names ' +
        'the existing name; pick a distinct one. proposedReason and a decision reason are at ' +
        'most 2000 characters, with no control characters other than line breaks and tabs and ' +
        'no bidi or zero-width characters. A valueMap key or target is a non-empty string of ' +
        'at most 200 characters with none of those characters.',
      proposal_changed:
        "propose_index found the type's proposal changed while it ran: an add or orderedBy, or a " +
        'remove that retracts a declaration from a proposed type. Nothing was stored; retry.'
    },
    approvalGate: approvalGateOf(gate),
    examples: {
      addNewNamespace: {
        mutate: {
          [`${CONTROL_NAMESPACE}/propose_namespace`]: {
            params: {
              ns: 'home_user_42',
              proposedReason:
                'Provision per-user home namespace on demand — host has dataset wired.'
            },
            fields: { id: true, ns: true, applied: true, appliedAt: true }
          }
        }
      },
      addNewType: {
        mutate: {
          [`${ownedNamespaces[0] ?? '<ns>'}/propose_type`]: {
            params: {
              typeName: 'Dress',
              fields: {
                name: { kind: 'scalar', type: 'string' },
                size: { kind: 'scalar', type: 'string', nullable: true },
                color: { kind: 'scalar', type: 'string', nullable: true }
              },
              proposedReason: 'User asked to track dresses in their closet.'
            },
            fields: { id: true, typeName: true, applied: true }
          }
        }
      },
      addFieldToExistingType: {
        mutate: {
          [`${ownedNamespaces[0] ?? '<ns>'}/propose_field`]: {
            params: {
              targetType: 'Dress',
              fieldName: 'brand',
              fieldSpec: { kind: 'scalar', type: 'string', nullable: true },
              proposedReason: 'Extend Dress with brand — user mentioned Reformation.'
            },
            fields: { id: true, fieldName: true, applied: true }
          }
        }
      },
      addCrossNamespaceEdge: {
        mutate: {
          [`${ownedNamespaces[0] ?? '<ns>'}/propose_field`]: {
            params: {
              targetType: 'Dress',
              fieldName: 'owner',
              fieldSpec: {
                kind: 'crossRef',
                ns: 'household',
                type: 'Person',
                onDelete: 'set_null'
              },
              proposedReason: 'Link each Dress to its household owner.'
            },
            fields: { id: true, applied: true }
          }
        }
      }
    }
  };
}

/** The onboard section for the approval gate `gate` configures. */
const BORN_GATED =
  'A namespace approved while new namespaces were gated stays gated, whatever the config ' +
  'says now, and gatedNamespaces does not list it.';

function approvalGateOf(gate: GateConfig): OnboardBody['approvalGate'] {
  const listed = gate.gatedNamespaces ?? [];
  const newNamespacesWait = gate.gateNewNamespaces ?? false;
  const approveCapability = gate.approveCapability ?? DEFAULT_APPROVE_CAPABILITY;
  const on = listed.length > 0 || newNamespacesWait;
  return {
    summary: on
      ? 'On. In a gated namespace propose_type and propose_field store the proposal with status ' +
        '`awaiting` and change nothing else. It applies only when a key holding ' +
        `\`${approveCapability}\`, other than the key that proposed it, calls approve_proposal. ` +
        'When newNamespacesWait, propose_namespace waits the same way, and a namespace it adds ' +
        'is gated from birth. A coined word in a gated namespace that earns promotion waits as ' +
        '`earned`, still yours alone, until it is approved. A waiting proposal holds its name: ' +
        'read its row by id to see its status, and do not propose the name again. ' +
        BORN_GATED
      : 'Off: proposals apply at once, with status `applied`. The mutations below still decide ' +
        'any proposal an earlier gated run left `awaiting`. ' +
        BORN_GATED,
    gatedNamespaces: listed.includes('*') ? 'every namespace' : listed,
    newNamespacesWait,
    approveCapability,
    mutations: {
      approve_proposal: {
        summary:
          'Apply an awaiting proposal, or publish an earned word. Needs the approve capability ' +
          'where the change lands. The key that proposed it is refused, whatever it holds. ' +
          'Nothing notifies approvers, so poll: rows with status `awaiting` in <ns>/TypeProposal ' +
          `and <ns>/FieldProposal, and in ${CONTROL_NAMESPACE}/NamespaceProposal (needs read in ${CONTROL_NAMESPACE}); ` +
          `words with status \`earned\` in ${CONTROL_NAMESPACE}/ActionProposal.`,
        frameKey:
          '<ns>/approve_proposal for a TypeProposal or FieldProposal in <ns>; ' +
          `${CONTROL_NAMESPACE}/approve_proposal for a NamespaceProposal (capability checked in ` +
          `${CONTROL_NAMESPACE}) or an ActionProposal (checked in the word's namespace)`,
        params: {
          id: "uuid — the proposal row's id, never its shortId",
          reason: 'optional string, stored as decisionReason; refused for a coined word'
        },
        returns: {
          row: "the proposal row: status 'applied' (a word: 'promoted'), decidedBy, decidedAt"
        }
      },
      reject_proposal: {
        summary:
          'Close an awaiting proposal as rejected. It stays for the record and frees its name. ' +
          'Needs the approve capability. A coined word is not rejected: an archive vetoes it.',
        frameKey: `<ns>/reject_proposal, or ${CONTROL_NAMESPACE}/reject_proposal for a NamespaceProposal`,
        params: {
          id: "uuid — the proposal row's id",
          reason: 'string, required; stored as decisionReason'
        },
        returns: {
          row: "the proposal row: status 'rejected', decidedBy, decidedAt, decisionReason"
        }
      },
      withdraw_proposal: {
        summary:
          'Take back your own awaiting proposal, or your pending or earned word, freeing its name. ' +
          'Only the key that proposed it. Needs the propose capability; for a word, what coining ' +
          "it needs (mutate in the word's namespace).",
        frameKey:
          '<ns>/withdraw_proposal, or ' +
          `${CONTROL_NAMESPACE}/withdraw_proposal for a NamespaceProposal or an ActionProposal`,
        params: { id: "uuid — the proposal row's id" },
        returns: { row: "the proposal row: status 'withdrawn'" }
      }
    },
    refusals: {
      not_awaiting:
        'Nothing to decide: the proposal was already decided, archived or superseded, or the ' +
        'word has not earned promotion (approve) or is already shared (withdraw).',
      self_approval: 'The key that proposed it cannot approve it.',
      not_proposer: 'Only the key that proposed it can withdraw it.',
      reason_required: 'reject_proposal needs a non-empty reason.',
      gated_direct_write:
        "In a gated namespace a proposal record changes only through the plugin's mutations; " +
        'archiving or deleting one that is not applied needs the drop capability.'
    }
  };
}

export function registerOnboardRoute(
  router: PluginRouter,
  _ctx: PluginRouteContext,
  ownedNamespaces: ReadonlyArray<string>,
  gate: GateConfig = {}
): void {
  const body = buildOnboardBody(ownedNamespaces, gate);
  const encoded = JSON.stringify(body);
  router.get(
    '/onboard',
    (): SubstrateResponse => ({
      status: 200,
      headers: JSON_HEADERS,
      body: encoded
    })
  );
}
