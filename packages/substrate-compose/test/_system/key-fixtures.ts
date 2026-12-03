import { generateKeyPairSync } from 'node:crypto';

/** A fresh Ed25519 public key PEM, for a Key row declared `EdDSA`. */
export function edPublicPem(): string {
  return generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'pem' })
    .toString();
}
