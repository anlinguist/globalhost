// Verifying the owner's passkey attestation for a ship made through the MCP server (ADR-0021 §6, ADR-0025).
//
// The owner confirms a ship on the static ship page (`ship.globalhost.ai`, published from this repo's main by GitHub
// Pages). The page computes the challenge from the repo, PR and head SHA it displays, and the MCP server posts the
// WebAuthn assertion in a comment on the PR (core: renderShipAttestationMarker), then applies `factory:ship` as the
// owner. A label made through a GitHub App counts only if this verifies: the assertion was signed by a passkey whose
// public key is written in the workflow file (never read from the MCP server), for the ship page's relying party and
// origin, with user verification, over a challenge that commits to this repo, PR and head SHA. A stolen owner token, a
// compromised factory bot or a compromised MCP Worker can comment and label, but can't get this signature for a head
// the owner wasn't shown: the Worker doesn't serve the page and its own RP ID can't claim the ship page's (ADR-0025 §4).
//
// Node's crypto only; no new dependency. ES256 (P-256), EdDSA (Ed25519) and RS256 keys, as JWKs.
import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { shipChallenge, type OwnerPasskey, type ShipAttestation } from "@globalhost/core";

// The schema lives in core so the MCP Worker (which can't load node:crypto) parses SHIP_PASSKEYS the same way.
export { OwnerPasskeySchema, parseOwnerPasskeys, type OwnerPasskey } from "@globalhost/core";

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
  /** The relying party ID the passkey is registered for (`ship.globalhost.ai`); the origin is `https://` + it. */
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
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown; topOrigin?: unknown };
  try {
    clientData = JSON.parse(clientDataRaw.toString("utf8")) as typeof clientData;
  } catch {
    return no("bad-client-data");
  }
  if (typeof clientData !== "object" || clientData === null) return no("bad-client-data");
  if (clientData.type !== "webauthn.get") return no("wrong-type");
  if (clientData.challenge !== (await shipChallenge(a))) return no("wrong-challenge");
  // Made on the ship page itself, never inside another site's frame.
  if (clientData.origin !== `https://${opts.rpId}` || clientData.crossOrigin === true || clientData.topOrigin !== undefined) return no("wrong-origin");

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
