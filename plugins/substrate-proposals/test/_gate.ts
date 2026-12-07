/** Shared boot and identities for the approval-gate tests. */

import { Engine, loadPlugins, MemoryEdgesStore } from '@mnmal-ai/substrate-core';
import { MemoryDataset, MemoryDatasetRegistry } from '@mnmal-ai/substrate-dataset-memory';
import type { RequestContext } from '@mnmal-ai/substrate-types';
import type { ProposalsPluginConfig } from '../src/config.js';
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
