// The registered passkey's public key as a JWK, for the ship action's `owner-passkeys` input (ADR-0025). Public
// values only. The ship action verifies phone ships against the copy written in its workflow file, never against
// this server, so a compromised Worker can't swap the key it trusts.
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import type { Passkey } from "./state.js";
import { b64url, fromB64url } from "./util.js";

export type PasskeyJwk =
  | { id: string; jwk: { kty: "EC"; crv: "P-256"; x: string; y: string } }
  | { id: string; jwk: { kty: "OKP"; crv: "Ed25519"; x: string } }
  | { id: string; jwk: { kty: "RSA"; n: string; e: string } };

/** ES256 (P-256), EdDSA (Ed25519) or RS256; anything else (or a key that doesn't decode) is undefined. */
export function passkeyJwk(p: Pick<Passkey, "id" | "publicKey">): PasskeyJwk | undefined {
  try {
    const cose = decodeCredentialPublicKey(fromB64url(p.publicKey) as never) as unknown as Map<number, unknown>;
    const bytes = (k: number) => {
      const v = cose.get(k);
      return v instanceof Uint8Array ? b64url(v) : undefined;
    };
    const kty = cose.get(1);
    const crv = cose.get(-1);
    if (kty === 2 && crv === 1) {
      const x = bytes(-2);
      const y = bytes(-3);
      return x && y ? { id: p.id, jwk: { kty: "EC", crv: "P-256", x, y } } : undefined;
    }
    if (kty === 1 && crv === 6) {
      const x = bytes(-2);
      return x ? { id: p.id, jwk: { kty: "OKP", crv: "Ed25519", x } } : undefined;
    }
    if (kty === 3) {
      const n = bytes(-1);
      const e = bytes(-2);
      return n && e ? { id: p.id, jwk: { kty: "RSA", n, e } } : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
