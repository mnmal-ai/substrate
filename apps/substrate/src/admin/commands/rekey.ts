/**
 * `rekey` — replace a live kid's public key through the admin route. The kid and grant
 * stay; the old key stops verifying at once. The key pair is the holder's, generated on
 * its own host (`keygen`), so only a public key crosses to the admin.
 */

import {
  AuthError,
  type FetchLike,
  NetworkError,
  noRedirectFetch,
  SubstrateClient,
  substrateFetch
} from '@mnmal-ai/substrate-client';
import { validateArgv } from '../argv.js';
import type { AdminCliEnv } from '../env.js';
import { AdminCliError } from '../errors.js';
import { describeAdminTarget, resolveAdminAuth, resolveAdminTarget } from '../identity.js';
import { readPublicKey } from '../keys.js';
import { REKEY_EXIT_CODES, REKEY_NETWORK_EXIT } from '../route.js';
import { argvError } from '../usage.js';

export async function rekeyCommand(
  argv: ReadonlyArray<string>,
  env: AdminCliEnv,
  out: (s: string) => void,
  fetchImpl: FetchLike = substrateFetch,
  errOut: (s: string) => void = () => {}
): Promise<number> {
  const rest = argv.slice(1);
  let kid: string | undefined;
  let pubkeyPath: string | undefined;
  let url: string | undefined;
  try {
    validateArgv('rekey', rest);
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      if (tok === undefined) continue;
      if (tok === '--pubkey' || tok === '--url') {
        const val = rest[i + 1];
        if (val === undefined || val.length === 0 || val.startsWith('--')) {
          throw new AdminCliError(`rekey: ${tok} requires a value`, 1);
        }
        if ((tok === '--pubkey' ? pubkeyPath : url) !== undefined) {
          throw new AdminCliError(`rekey: ${tok} specified more than once`, 1);
        }
        if (tok === '--pubkey') pubkeyPath = val;
        else url = val;
        i += 1;
      } else {
        kid = tok;
      }
    }
    if (kid === undefined || kid.length === 0) {
      throw new AdminCliError('rekey requires a <kid> positional arg', 1);
    }
    if (pubkeyPath === undefined) throw new AdminCliError('rekey requires --pubkey <path>', 1);
  } catch (err) {
    if (err instanceof AdminCliError) throw argvError('rekey', err.message, err.exitCode);
    throw err;
  }

  const { pem } = readPublicKey(pubkeyPath);
  const target = resolveAdminTarget(url ?? null, env);
  if (target.kind !== 'route') {
    throw new AdminCliError(
      'rekey goes through a running server: pass --url <base> or set SUBSTRATE_URL',
      1
    );
  }
  errOut(`${describeAdminTarget('rekey', target)}\n`);
  const auth = resolveAdminAuth(env, target.baseUrl);
  if ('error' in auth) throw new AdminCliError(`rekey: ${auth.error}`, 1);

  const client = new SubstrateClient({
    endpoint: target.baseUrl,
    getToken: () => auth.ok.replace(/^Bearer /, ''),
    fetch: noRedirectFetch(fetchImpl)
  });
  try {
    const result = await client.admin.rekey(kid, pem);
    out(
      [
        'substrate-admin rekey complete.',
        `kid:          ${result.kid}`,
        `algorithm:    ${result.algorithm}`,
        `fingerprint:  ${result.fingerprint}`,
        '',
        "tokens signed with the old key stop working now: point the holder's SUBSTRATE_AGENT_KEY_PATH at the new key and restart its sessions",
        ''
      ].join('\n')
    );
    return 0;
  } catch (err) {
    if ((err instanceof NetworkError || err instanceof AuthError) && err.status !== undefined) {
      const code = err.code ?? '';
      throw new AdminCliError(
        `rekey: refused (HTTP ${err.status}${code.length > 0 ? ` ${code}` : ''})${err.serverMessage !== undefined ? `: ${err.serverMessage}` : ''}`,
        REKEY_EXIT_CODES[code] ?? 1
      );
    }
    throw new AdminCliError(
      `rekey: could not reach ${target.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      REKEY_NETWORK_EXIT
    );
  }
}
