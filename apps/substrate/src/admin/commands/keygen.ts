/**
 * `keygen` — generate a keypair on this host, for a holder to hand its public half to an
 * admin. It touches no server. Every file is written with `wx`, so it never overwrites.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_MINT_ALGORITHM,
  keyFingerprint,
  type MintableAlgorithm
} from '@mnmal-ai/substrate-policy';
import { validateArgv } from '../argv.js';
import type { AdminCliEnv } from '../env.js';
import { AdminCliError } from '../errors.js';
import { algorithmFlag, generateAdminKeypair } from '../keys.js';
import { argvError } from '../usage.js';

interface KeygenArgs {
  outDir: string;
  name: string;
  algorithm: MintableAlgorithm;
}

function parseKeygenArgs(argv: ReadonlyArray<string>): KeygenArgs {
  try {
    const rest = argv.slice(1);
    validateArgv('keygen', rest);
    const seen = new Map<string, string | undefined>();
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i];
      if (flag === undefined) continue;
      if (seen.has(flag)) throw new AdminCliError(`keygen: ${flag} specified more than once`, 1);
      seen.set(flag, rest[i + 1]);
      i += 1;
    }
    const outDir = seen.get('--out');
    if (outDir === undefined || outDir.length === 0 || outDir.startsWith('--')) {
      throw new AdminCliError('keygen requires --out <dir>', 1);
    }
    const name = seen.get('--name') ?? randomUUID();
    if (!/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(name)) {
      throw new AdminCliError(
        `keygen: --name '${name}' cannot name a file: use letters, digits, '.', '_', '@' or '-'`,
        1
      );
    }
    return {
      outDir,
      name,
      algorithm: seen.has('--algorithm')
        ? algorithmFlag('keygen', seen.get('--algorithm'))
        : DEFAULT_MINT_ALGORITHM
    };
  } catch (err) {
    if (err instanceof AdminCliError) throw argvError('keygen', err.message, err.exitCode);
    throw err;
  }
}

export function keygenCommand(
  argv: ReadonlyArray<string>,
  env: AdminCliEnv,
  out: (s: string) => void
): number {
  const { outDir, name, algorithm } = parseKeygenArgs(argv);
  const { privateKeyPem, publicKeyPem } = generateAdminKeypair(env, false, algorithm);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const files: Array<[path: string, content: string, mode: number]> = [
    [join(outDir, `${name}.key`), privateKeyPem, 0o600],
    [join(outDir, `${name}.pub`), publicKeyPem, 0o644],
    [join(outDir, `${name}.kid`), `${name}\n`, 0o600]
  ];
  const written: string[] = [];
  for (const [path, content, mode] of files) {
    try {
      writeFileSync(path, content, { mode, flag: 'wx' });
      written.push(path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AdminCliError(
        `keygen: could not write '${path}': ${msg}. ` +
          (written.length > 0
            ? `These files were written and are still there: ${written.join(', ')}.`
            : 'Nothing was written.'),
        5
      );
    }
  }
  out(
    [
      'substrate-admin keygen complete.',
      `algorithm:    ${algorithm}`,
      `private key:  ${files[0]?.[0]}   (mode 0600; it never leaves this host)`,
      `public key:   ${files[1]?.[0]}`,
      `kid file:     ${files[2]?.[0]}`,
      `fingerprint:  ${keyFingerprint(publicKeyPem)}`,
      '',
      'Send the public key to the admin; they run `substrate-admin rekey <kid> --pubkey <file>`.',
      ''
    ].join('\n')
  );
  return 0;
}
