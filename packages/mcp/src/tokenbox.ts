// The owner's GitHub tokens at rest: AES-256-GCM under TOKEN_ENC_KEY (a Worker secret). Each kind of token has its own
// fixed associated-data label, so a ciphertext can't be swapped for another value encrypted under the same key: an
// access-token ciphertext doesn't open as a refresh token, nor the other way round (ADR-0021 §3, amended 2026-12-03).
import type { EncryptedToken, SealedBox } from "./state.js";
import { b64url, fromB64url } from "./util.js";

export type TokenKind = "access" | "refresh";

const AAD: Record<TokenKind, Uint8Array> = {
  access: new TextEncoder().encode("globalhost-mcp:github-user-token:v1"),
  refresh: new TextEncoder().encode("globalhost-mcp:github-refresh-token:v1"),
};

async function key(raw: Uint8Array) {
  return crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function seal(raw: Uint8Array, kind: TokenKind, token: string): Promise<SealedBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD[kind] as Uint8Array<ArrayBuffer> }, await key(raw), new TextEncoder().encode(token));
  return { iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

/** The token, or undefined if it doesn't decrypt as this kind (wrong key, wrong kind, tampered). */
export async function open(raw: Uint8Array, kind: TokenKind, box: SealedBox): Promise<string | undefined> {
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(box.iv) as Uint8Array<ArrayBuffer>, additionalData: AAD[kind] as Uint8Array<ArrayBuffer> },
      await key(raw),
      fromB64url(box.ct) as Uint8Array<ArrayBuffer>,
    );
    return new TextDecoder().decode(pt);
  } catch {
    return undefined;
  }
}

/** Seals an access token and, when GitHub issued one, its refresh token: the record the Durable Object keeps. */
export async function sealTokens(
  raw: Uint8Array,
  t: { token: string; exp: number; login: string; refresh?: { token: string; exp: number } | undefined },
): Promise<EncryptedToken> {
  const access = await seal(raw, "access", t.token);
  return {
    ...access,
    exp: t.exp,
    login: t.login,
    ...(t.refresh ? { refresh: { ...(await seal(raw, "refresh", t.refresh.token)), exp: t.refresh.exp } } : {}),
  };
}

export function openToken(raw: Uint8Array, sealed: EncryptedToken): Promise<string | undefined> {
  return open(raw, "access", sealed);
}
