// The owner's GitHub user token at rest: AES-256-GCM under TOKEN_ENC_KEY (a Worker secret), with a fixed
// associated-data label so the ciphertext can't be swapped for another value encrypted under the same key.
import type { EncryptedToken } from "./state.js";
import { b64url, fromB64url } from "./util.js";

const AAD = new TextEncoder().encode("globalhost-mcp:github-user-token:v1");

async function key(raw: Uint8Array) {
  return crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function sealToken(raw: Uint8Array, token: string, exp: number, login: string): Promise<EncryptedToken> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, await key(raw), new TextEncoder().encode(token));
  return { iv: b64url(iv), ct: b64url(new Uint8Array(ct)), exp, login };
}

/** The token, or undefined if it doesn't decrypt (wrong key, tampered). */
export async function openToken(raw: Uint8Array, sealed: EncryptedToken): Promise<string | undefined> {
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(sealed.iv) as Uint8Array<ArrayBuffer>, additionalData: AAD },
      await key(raw),
      fromB64url(sealed.ct) as Uint8Array<ArrayBuffer>,
    );
    return new TextDecoder().decode(pt);
  } catch {
    return undefined;
  }
}
