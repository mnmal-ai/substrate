import {
  type Dataset,
  type EdgesStore,
  type EngineHandle,
  type Registry,
  ResolverFrameError,
  STORE_BUSY
} from '@mnmal-ai/substrate-types';
import { CONTROL_NAMESPACE } from './control-plane.js';
import type { StorageScope } from './engine-write.js';
import { Gate, hasGatedRow } from './gate.js';

export interface NamespaceBinding {
  registry: Registry;
  dataset: Dataset;
  edges: EdgesStore;
  /**
   * Callback that drops the engine's cached schema views for this namespace
   * after a `register` / `replace` lands via applyTypeProposal /
   * applyFieldProposal. Wired by the plugin's `onStart`, before the initial
   * reconcile; undefined until then, as the engine does not exist at install.
   */
  invalidateSchemaCaches?: () => void;
  /**
   * Engine handle wired by `onStart` so propose_type / propose_field can route
   * TypeProposal / FieldProposal writes through autoCRUD instead of bypassing
   * it via raw `dataset.write`. Routing through the engine populates
   * `_metadata`, allocates `shortId`, and fires `postWrite` hooks.
   * Undefined during install / pre-onStart — resolver-direct tests that don't
   * boot an engine fall back to `dataset.write`.
   */
  engine?: EngineHandle;
  /** True when the binding was created at runtime by `installHotAddedNamespace`. */
  hotAdded?: boolean;
  /** True when approving a proposal for this namespace is required before it applies. */
  gated?: boolean;
  /**
   * Set when the cluster listener could not read whether this namespace is
   * gated, to a fresh object on every failed read so one failure is never
   * mistaken for another; {@link RegistryStore.isGatedNow} reads it again
   * before answering.
   */
  gateUnread?: object | undefined;
  /** The propose_namespace attempt that may still undo this binding on rollback. */
  claim?: object;
}

/**
 * Holds a namespace → NamespaceBinding map, bridging compose-time type
 * registration (install()) and runtime apply-proposal + multi-instance
 * reconcile code paths.
 *
 * The plugin stashes each namespace's binding (registry + dataset + edges) at
 * install so mutation resolvers, onStart and reconcile can reach it later.
 */
export class RegistryStore {
  private readonly bindings = new Map<string, NamespaceBinding>();
  /** Set once by `createProposalsPlugin`; ungated until then. */
  gate: Gate = new Gate({}, () => false);
  readonly #storageAbort = new AbortController();
  /** This plugin instance's background storage work. */
  readonly storage: StorageScope = { signal: this.#storageAbort.signal, pending: new Set() };

  /** Aborts the background storage work (an interrupted build is left INVALID for the next reconcile) and awaits it. */
  async stopStorage(): Promise<void> {
    this.#storageAbort.abort();
    await Promise.all([...this.storage.pending]);
  }

  /**
   * Whether `ns` is gated, as `gate.isGated` answers once a binding marked
   * `gateUnread` is settled: its NamespaceProposal rows are read again, the
   * binding is gated when one of them is, and the mark is cleared unless a
   * newer failed read raised it meanwhile. A binding already gated is not read.
   *
   * @throws ResolverFrameError `store_busy` when the rows still cannot be read; the mark stays
   */
  async isGatedNow(ns: string): Promise<boolean> {
    const binding = this.bindings.get(ns);
    // A read that began before a newer failed one proves nothing about it, so read again.
    for (let mark = binding?.gateUnread; binding && mark && binding.gated !== true; ) {
      let gated: boolean;
      try {
        gated = await hasGatedRow(this.getBinding(CONTROL_NAMESPACE).dataset, ns);
      } catch {
        throw new ResolverFrameError(
          STORE_BUSY,
          `whether namespace '${ns}' is gated cannot be read now, so nothing was done; retry`,
          { namespace: ns }
        );
      }
      if (gated) binding.gated = true;
      if (binding.gateUnread === mark) binding.gateUnread = undefined;
      mark = binding.gateUnread;
    }
    return this.gate.isGated(ns);
  }

  /**
   * Register a full NamespaceBinding for the given namespace.
   *
   * @throws Error if the namespace already has a binding (duplicate is a bug)
   */
  set(namespace: string, binding: NamespaceBinding): void {
    if (this.bindings.has(namespace)) {
      throw new Error(`RegistryStore: duplicate binding for namespace '${namespace}'`);
    }
    this.bindings.set(namespace, binding);
  }

  /**
   * Retrieve the full NamespaceBinding for the given namespace.
   *
   * @throws Error if the namespace has no binding (lookup is a contract violation)
   */
  getBinding(namespace: string): NamespaceBinding {
    const b = this.bindings.get(namespace);
    if (!b) throw new Error(`RegistryStore: no binding for namespace '${namespace}'`);
    return b;
  }

  /**
   * Back-compat: returns just the registry handle.
   */
  get(namespace: string): Registry {
    return this.getBinding(namespace).registry;
  }

  /** Forget a namespace's binding (its runtime install was taken back). */
  delete(namespace: string): void {
    this.bindings.delete(namespace);
  }

  /**
   * Safe presence check for a namespace in the store.
   */
  has(namespace: string): boolean {
    return this.bindings.has(namespace);
  }

  /**
   * True when `type` is a type registered in a namespace this plugin owns. The
   * control plane is the plugin's own, not a user namespace.
   */
  ownsType(namespace: string, type: string): boolean {
    return (
      this.ownsNamespace(namespace) &&
      this.getBinding(namespace).registry.get(type)?.kind === 'type'
    );
  }

  /** True when `namespace` is a user namespace this plugin owns or hot-added. */
  ownsNamespace(namespace: string): boolean {
    return namespace !== CONTROL_NAMESPACE && this.bindings.has(namespace);
  }

  /**
   * Wire the post-replace schema-cache invalidator for a namespace. Called
   * from the plugin's `onStart` once the engine handle is available. No-op if the namespace has no binding — the binding is
   * registered at install time and onStart runs strictly after install.
   */
  setInvalidator(namespace: string, fn: () => void): void {
    const b = this.bindings.get(namespace);
    if (b !== undefined) b.invalidateSchemaCaches = fn;
  }

  /**
   * Wire the engine handle so propose_type / propose_field resolvers can route
   * TypeProposal / FieldProposal writes through autoCRUD. Called from
   * the plugin's `onStart` alongside `setInvalidator`. Same lifecycle: no-op
   * for unregistered namespaces; binding always pre-exists after install.
   */
  setEngine(namespace: string, engine: EngineHandle): void {
    const b = this.bindings.get(namespace);
    if (b !== undefined) b.engine = engine;
  }
}
