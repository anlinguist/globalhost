// Preview sharing (ADR-0026 stage 2): the key formats the preview router and access-guard expect, derived from the
// `@pulumi/tls` keys inside the program so no person ever handles them (decision 7).
import { createPrivateKey } from "node:crypto";

/** The router's hourly cleanup (ADR-0026 §9). */
export const SHARE_CRON = "0 * * * *";
/** Host label of the External Evaluation endpoint: `share-eval.<zone>`, served by the preview router. */
export const SHARE_EVAL_LABEL = "share-eval";
export const SHARES_KV_TITLE = "globalhost-preview-shares";

// Built from parts so secret scanners don't read the pattern itself as a committed key.
const PKCS8_LABEL = ["PRIVATE", "KEY"].join(" ");
const PKCS8_PEM = new RegExp(`^-----BEGIN ${PKCS8_LABEL}-----\\r?\\n([A-Za-z0-9+/=\\r\\n]+?)\\r?\\n?-----END ${PKCS8_LABEL}-----\\s*$`);

/**
 * `SHARE_HOP_KEY`: the router imports an Ed25519 private key as base64 PKCS#8 DER (`crypto.subtle.importKey("pkcs8")`),
 * which is the body of `privateKeyPemPkcs8` without its armor lines. Throws unless the PEM is a PKCS#8 Ed25519 key, so
 * a provider change can't silently hand the router a key it would refuse (which would close the guest path).
 */
export function hopKeyForRouter(pkcs8Pem: string): string {
  const m = PKCS8_PEM.exec(pkcs8Pem.trim() + "\n");
  if (!m) throw new Error(`share hop key: expected one PKCS#8 PEM block (${PKCS8_LABEL})`);
  const b64 = m[1]!.replace(/\s+/g, "");
  const key = createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`share hop key: expected Ed25519, got ${String(key.asymmetricKeyType)}`);
  return b64;
}

/**
 * `EVAL_SIGNING_KEY`: the router signs External Evaluation answers with an RS256 private key given as a JWK (JSON with
 * n, e, d, p, q, dp, dq, qi). Accepts any PEM node:crypto reads (`privateKeyPem` is PKCS#1 for RSA).
 */
export function evalKeyForRouter(pem: string): string {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "rsa") throw new Error(`share eval key: expected RSA, got ${String(key.asymmetricKeyType)}`);
  const jwk = key.export({ format: "jwk" });
  for (const f of ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const) {
    if (typeof jwk[f] !== "string") throw new Error(`share eval key: JWK lacks ${f}`);
  }
  return JSON.stringify({ kty: "RSA", n: jwk.n, e: jwk.e, d: jwk.d, p: jwk.p, q: jwk.q, dp: jwk.dp, dq: jwk.dq, qi: jwk.qi });
}
