// The ship passkey's public key (ADR-0025 §4), from `SHIP_PASSKEYS`: the same `{ id, jwk }` JSON the ship action's
// `owner-passkeys` holds, as the ship page's /register prints it. SimpleWebAuthn verifies against a COSE key, so the
// JWK is encoded as one here. Public values only.
import type { OwnerPasskey } from "@globalhost/core";
import { fromB64url } from "./util.js";

type CoseValue = number | Uint8Array;

/** Canonical CBOR for a map of small integer keys to integers or byte strings: all a COSE public key needs. */
function cborMap(entries: ReadonlyArray<readonly [number, CoseValue]>): Uint8Array {
  const out: number[] = [];
  const head = (major: number, n: number) => {
    if (n < 24) out.push((major << 5) | n);
    else if (n < 0x100) out.push((major << 5) | 24, n);
    else if (n < 0x10000) out.push((major << 5) | 25, n >> 8, n & 0xff);
    else throw new Error("cose: value too large");
  };
  const int = (n: number) => (n >= 0 ? head(0, n) : head(1, -1 - n));
  head(5, entries.length);
  for (const [k, v] of entries) {
    int(k);
    if (typeof v === "number") int(v);
    else {
      head(2, v.length);
      out.push(...v);
    }
  }
  return new Uint8Array(out);
}

/** COSE_Key for ES256 (P-256), EdDSA (Ed25519) or RS256, the three kinds OwnerPasskeySchema allows. */
export function jwkToCose(jwk: OwnerPasskey["jwk"]): Uint8Array {
  if (jwk.kty === "EC") return cborMap([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(jwk.x)], [-3, fromB64url(jwk.y)]]);
  if (jwk.kty === "OKP") return cborMap([[1, 1], [3, -8], [-1, 6], [-2, fromB64url(jwk.x)]]);
  return cborMap([[1, 3], [3, -257], [-1, fromB64url(jwk.n)], [-2, fromB64url(jwk.e)]]);
}
