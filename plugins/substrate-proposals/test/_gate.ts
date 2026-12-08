/** Shared boot and identities for the approval-gate tests. */

import { Engine, loadPlugins, MemoryEdgesStore } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext } from '@mnmal-ai/substrate-types';
import { vi } from 'vitest';
import type { ProposalActionLayer } from '../src/action-layer.js';
import type { ProposalsPluginConfig, PubSub } from '../src/config.js';
import { createNoopPubSub, createProposalsPlugin } from '../src/index.js';

const T0 = new Date('2026-05-06T00:00:00Z');

/** Boots the plugin on memory datasets with `app` owned; `config` is spread into createProposalsPlugin. */
export async function bootGated(
  config: Partial<ProposalsPluginConfig> = {},
  datasets: MemoryDataset[] = [
    new MemoryDataset({ namespace: 'app' }),
    new MemoryDataset({ namespace: '_system_proposals' })
  ]
): Promise<{
  engine: Engine;
  app: MemoryDataset;
  control: MemoryDataset;
  reboot(override?: Partial<ProposalsPluginConfig>): Promise<Engine>;
}> {
  const registry = new MemoryDatasetRegistry();
  for (const ds of datasets) registry.set(ds.namespace, ds);
  const app = registry.get('app') as MemoryDataset;
  const control = registry.get('_system_proposals') as MemoryDataset;
  const start = async (cfg: Partial<ProposalsPluginConfig>): Promise<Engine> => {
    const plugin = createProposalsPlugin({
      ownedNamespaces: ['app'],
      pubsub: createNoopPubSub(),
      datasetFor: (ns) => registry.get(ns),
      ...cfg
    });
    const edges = new MemoryEdgesStore({ now: () => T0 });
    const loaded = await loadPlugins({
      plugins: [plugin],
      datasetFor: (ns) => registry.get(ns),
      edges
    });
    const engine = new Engine({ namespaces: loaded.namespaces, datasets: registry, edges });
    await loaded.runOnStart(engine);
    return engine;
  };
  const engine = await start(config);
  return { engine, app, control, reboot: (override = config) => start(override) };
}

/** A request context for identity `id` holding `capabilities` in every namespace. */
export function as(id: string, capabilities: string[]): Partial<RequestContext> {
  return {
    identity: { id, tokenId: id, grants: { '*': capabilities } },
    now: T0,
    headers: {},
    meta: {}
  };
}

export const PROPOSER = as('agent', ['read', 'mutate', 'substrate.propose']);
export const APPROVER = as('owner', ['read', 'mutate', 'substrate.approve']);
export const ADMIN = as('root', ['read', 'mutate', 'substrate.propose', 'admin']);

/** In-process PubSub: every listener of a channel is called in turn by notify. */
export class Loopback implements PubSub {
  readonly #handlers = new Map<string, Array<(payload: string) => void | Promise<void>>>();

  async listen(channel: string, handler: (payload: string) => void | Promise<void>): Promise<void> {
    this.#handlers.set(channel, [...(this.#handlers.get(channel) ?? []), handler]);
  }

  async notify(channel: string, payload: string): Promise<void> {
    for (const handler of this.#handlers.get(channel) ?? []) await handler(payload);
  }
}

// Captures each engine's action layer as onStart installs it, to wait for its uses.
const installs = vi.spyOn(Engine.prototype, 'setActionLayer');

/** The coined-word layer onStart installed on `engine`. */
export function layerOf(engine: Engine): ProposalActionLayer {
  const layer = installs.mock.calls[installs.mock.contexts.lastIndexOf(engine)]?.[0];
  if (layer === undefined) throw new Error('no action layer');
  return layer as ProposalActionLayer;
}
