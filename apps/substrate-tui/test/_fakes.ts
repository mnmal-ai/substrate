import type { QualifiedFrame, SubstrateClient } from '@mnmal-ai/substrate/client';
import type { PackEnvelope, Schema } from '@mnmal-ai/substrate/sdk';
import { type AdminSession, createAdminSession } from '../src/admin/session.js';
import type { TuiDeps } from '../src/deps.js';

/** The dash's sources and record reads, unreachable: for fakes whose tests never use them. */
export const noDash: Pick<TuiDeps, 'metrics' | 'errors' | 'query'> = {
  query: async () => {
    throw new Error('no query');
  },
  metrics: async () => {
    throw new Error('no metrics');
  },
  errors: async () => {
    throw new Error('no errors');
  }
};

/** Admin members for fakes whose tests never unlock. */
export const noAdmin = (): Pick<TuiDeps, 'admin' | 'adminEnv' | 'agentAuthorization' | 'keys'> => ({
  admin: createAdminSession({ endpoint: 'http://h', idleMs: 60_000 }),
  adminEnv: {},
  agentAuthorization: null,
  keys: async () => {
    throw new Error('no keys');
  }
});

/** An unlocked admin session whose client answers from the given functions; `calls` records each use. */
export function fakeAdmin(
  over: {
    query?: (frame: QualifiedFrame) => Promise<PackEnvelope>;
    mutate?: (frame: QualifiedFrame) => Promise<PackEnvelope>;
    federatedSchema?: () => Promise<Record<string, Schema>>;
  },
  kid = 'owner-b@box'
): { admin: AdminSession; calls: { query: QualifiedFrame[]; mutate: QualifiedFrame[] } } {
  const calls = { query: [] as QualifiedFrame[], mutate: [] as QualifiedFrame[] };
  const none = async (): Promise<never> => {
    throw new Error('not faked');
  };
  const admin = createAdminSession({
    endpoint: 'http://h',
    idleMs: 60_000,
    makeClient: () =>
      ({
        query: (frame: QualifiedFrame) => {
          calls.query.push(frame);
          return (over.query ?? none)(frame);
        },
        mutate: (frame: QualifiedFrame) => {
          calls.mutate.push(frame);
          return (over.mutate ?? none)(frame);
        },
        federatedSchema: over.federatedSchema ?? none,
        close: async () => {}
      }) as unknown as SubstrateClient
  });
  admin.unlock(kid, () => 't');
  return { admin, calls };
}
