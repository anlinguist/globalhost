// The static ship page's own module (ship-page/ship-core.js), loaded as-is (no bundler, no copy), typed for the tests.
// The page is plain JavaScript served by GitHub Pages; these tests run the same file in Node, which has Web Crypto.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ShipBinding } from "@globalhost/core";

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const SHIP_PAGE_DIR = `${ROOT}ship-page/`;
export const readShipPage = (rel: string): string => readFileSync(`${SHIP_PAGE_DIR}${rel}`, "utf8");

export interface ShipParams extends ShipBinding {
  credentialId: string | null;
  endpoint: string;
}

interface Credentials {
  get(o: { publicKey: { challenge: Uint8Array; rpId: string; userVerification: string; allowCredentials: Array<{ type: string; id: Uint8Array }>; timeout: number } }): Promise<unknown>;
}

export interface ShipCore {
  SHIP_ORIGIN: string;
  SHIP_RP_ID: string;
  CONFIRM_ENDPOINTS: readonly string[];
  LINK_MAX_AGE_S: number;
  CLOCK_SKEW_S: number;
  linkParams(hash: string, search: string): string;
  parseShipParams(raw: string): { ok: true; value: ShipParams } | { ok: false; error: string };
  freshness(iat: number, nowS: number): "ok" | "expired" | "future";
  shipChallengeMessage(b: ShipBinding): string;
  shipChallengeBytes(b: ShipBinding): Promise<Uint8Array>;
  shipChallenge(b: ShipBinding): Promise<string>;
  b64url(b: ArrayBuffer | Uint8Array): string;
  fromB64url(s: string): Uint8Array;
  plainText(s: string, max?: number): string;
  confirmShip(deps: { params: ShipParams; nowS: number; credentials: Credentials; fetch: (url: string, init: RequestInit) => Promise<Response> }): Promise<{ status: number; done: boolean; message: string }>;
  registrationOptions(random: (a: Uint8Array) => Uint8Array): { publicKey: Record<string, unknown> & { rp: { id: string }; authenticatorSelection: Record<string, unknown>; attestation: string; pubKeyCredParams: Array<{ alg: number }> } };
  cborDecode(b: Uint8Array, offset?: number): { value: unknown; end: number };
  coseToJwk(cose: unknown): Record<string, string>;
  passkeyFromRegistration(attestationObject: Uint8Array, rawId: Uint8Array): Promise<{ id: string; jwk: Record<string, string> }>;
}

export const shipCore = (await import(pathToFileURL(`${SHIP_PAGE_DIR}ship-core.js`).href)) as ShipCore;

/** A WebAuthn assertion as SoftPasskey.assert returns it (base64url JSON), shaped like the browser's PublicKeyCredential. */
export function asCredential(a: { id: string; rawId: string; type: string; response: { clientDataJSON: string; authenticatorData: string; signature: string } }) {
  const d = shipCore.fromB64url;
  return {
    id: a.id,
    rawId: d(a.rawId).buffer,
    type: a.type,
    authenticatorAttachment: "platform",
    response: { clientDataJSON: d(a.response.clientDataJSON).buffer, authenticatorData: d(a.response.authenticatorData).buffer, signature: d(a.response.signature).buffer, userHandle: null },
  };
}
