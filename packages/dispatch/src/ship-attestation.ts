// Verifying the owner's passkey attestation for a ship made through the MCP server (ADR-0021 §6, ADR-0025).
//
// When the owner confirms a ship on the MCP server's page, the server posts the WebAuthn assertion in a comment on
// the PR (core: renderShipAttestationMarker) and then applies `factory:ship` as the owner. A label made through a
// GitHub App counts only if this verifies: the assertion was signed by a passkey whose public key is written in the
// workflow file (never read from the MCP server), for the expected relying party and origin, with user verification,
// over a challenge that commits to this repo, PR and head SHA. A stolen owner token or a compromised factory bot can
// comment and label, but can't produce this signature. A compromised MCP Worker can get one: it serves the page and
// chooses the challenge the owner's passkey signs (ADR-0025 §4 and its open option).
//
// Node's crypto only; no new dependency. ES256 (P-256), EdDSA (Ed25519) and RS256 keys, as JWKs.
import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { shipChallenge, type ShipAttestation } from "@globalhost/core";
import { z } from "zod";

const B64URL = /^[A-Za-z0-9_-]+$/;

const EcJwk = z.strictObject({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().regex(B64URL).max(64), y: z.string().regex(B64URL).max(64) });
const OkpJwk = z.strictObject({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string().regex(B64URL).max(64) });
const RsaJwk = z.strictObject({ kty: z.literal("RSA"), n: z.string().regex(B64URL).min(340).max(1400), e: z.string().regex(B64URL).max(16) });

export const OwnerPasskeySchema = z.strictObject({
  /** The credential ID, base64url, as WebAuthn reports it. */
  id: z.string().regex(B64URL).min(16).max(1500),
  jwk: z.union([EcJwk, OkpJwk, RsaJwk]),
});
export type OwnerPasskey = z.infer<typeof OwnerPasskeySchema>;

/** `GLOBALHOST_OWNER_PASSKEYS`: a JSON array, written in the workflow file. Empty or unset means none. */
export function parseOwnerPasskeys(raw: string | undefined): OwnerPasskey[] {
  if (raw === undefined || raw.trim() === "") return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("owner-passkeys is not JSON");
  }
  const parsed = z.array(OwnerPasskeySchema).max(5).safeParse(json);
  if (!parsed.success) throw new Error("owner-passkeys must be a JSON array of { id, jwk } (EC P-256, Ed25519 or RSA public keys)");
  return parsed.data;
}

export type AttestationFailure =
  | "unknown-credential"
  | "bad-client-data"
  | "wrong-type"
  | "wrong-challenge"
  | "wrong-origin"
  | "bad-authenticator-data"
  | "wrong-rp"
  | "no-user-presence"
  | "no-user-verification"
  | "bad-signature";

export interface VerifyOptions {
  /** `owner/name`. */
  repo: string;
  pr: number;
  sha: string;
  /** The relying party ID the passkey is registered for (`mcp.globalhost.ai`). */
  rpId: string;
  passkeys: readonly OwnerPasskey[];
}

const decode = (s: string): Buffer => Buffer.from(s, "base64url");

function keyOf(p: OwnerPasskey): KeyObject {
  return createPublicKey({ key: p.jwk as JsonWebKey, format: "jwk" });
}

/** Checks the WebAuthn assertion inside `a` against its own binding; `ok` says whether it's for this repo, PR and SHA. */
export async function verifyAttestationSignature(a: ShipAttestation, opts: Omit<VerifyOptions, "repo" | "pr" | "sha">): Promise<{ ok: true } | { ok: false; reason: AttestationFailure }> {
  const no = (reason: AttestationFailure) => ({ ok: false as const, reason });
  const passkey = opts.passkeys.find((p) => p.id === a.credentialId);
  if (!passkey) return no("unknown-credential");

  const clientDataRaw = decode(a.clientDataJSON);
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientData = JSON.parse(clientDataRaw.toString("utf8")) as typeof clientData;
  } catch {
    return no("bad-client-data");
  }
  if (typeof clientData !== "object" || clientData === null) return no("bad-client-data");
  if (clientData.type !== "webauthn.get") return no("wrong-type");
  if (clientData.challenge !== (await shipChallenge(a))) return no("wrong-challenge");
  if (clientData.origin !== `https://${opts.rpId}` || clientData.crossOrigin === true) return no("wrong-origin");

  const authData = decode(a.authenticatorData);
  if (authData.length < 37) return no("bad-authenticator-data");
  const rpIdHash = createHash("sha256").update(opts.rpId).digest();
  if (!authData.subarray(0, 32).equals(rpIdHash)) return no("wrong-rp");
  const flags = authData[32]!;
  if ((flags & 0x01) === 0) return no("no-user-presence");
  if ((flags & 0x04) === 0) return no("no-user-verification");

  const signed = Buffer.concat([authData, createHash("sha256").update(clientDataRaw).digest()]);
  const sig = decode(a.signature);
  let good: boolean;
  try {
    const key = keyOf(passkey);
    if (passkey.jwk.kty === "OKP") good = verify(null, signed, key, sig);
    else if (passkey.jwk.kty === "EC") good = verify("sha256", signed, { key, dsaEncoding: "der" }, sig);
    else good = verify("sha256", signed, key, sig);
  } catch {
    good = false;
  }
  return good ? { ok: true } : no("bad-signature");
}

/** Every verified attestation for this head (their issue times), else whether one exists for another head, else none. */
export async function attestationStatus(
  attestations: readonly ShipAttestation[],
  opts: VerifyOptions,
): Promise<{ status: "verified"; iats: number[] } | { status: "other-sha" } | { status: "none" }> {
  const iats: number[] = [];
  let other = false;
  for (const a of attestations) {
    if (a.repo !== opts.repo.toLowerCase() || a.pr !== opts.pr) continue;
    const v = await verifyAttestationSignature(a, opts);
    if (!v.ok) continue;
    if (a.sha === opts.sha) iats.push(a.iat);
    else other = true;
  }
  if (iats.length > 0) return { status: "verified", iats: [...new Set(iats)].sort((x, y) => x - y) };
  return other ? { status: "other-sha" } : { status: "none" };
}
