// A temporary probe for ADR-0026 §2: does an Access External Evaluation call say which host is being signed in to?
// While `shareEvalProbe` is true, the guests' policy also requires this evaluator. It answers yes to any request Access
// signed, so the policy still admits the owner alone (its include rule), and it logs only claim *names*, plus the
// values of claims that look like a host, URL or application. Never identities or emails. Remove it (set the flag
// false) once the owner's one sign-in has been read from the logs.
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig } from "./config.js";

export const PROBE_HOST_LABEL = "share-eval";
const SCRIPT = "globalhost-share-eval-probe";

/** The evaluator, after Cloudflare's reference (github.com/cloudflare/workers-access-external-auth-example). */
export const PROBE_SCRIPT = String.raw`
const KEY = "probe_signing_keys";
const b64u = {
  enc: (a) => btoa(String.fromCharCode(...a)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
};
const ascii = (s) => new TextEncoder().encode(s);
const ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const HOSTISH = /host|domain|url|app|aud|path|redirect|resource|dest/i;

async function keys(env) {
  let k = await env.KV.get(KEY, "json");
  if (!k) {
    const pair = await crypto.subtle.generateKey({ ...ALG, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
    const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const priv = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const kid = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", ascii(JSON.stringify(pub))))).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
    k = { pub, priv, kid };
    await env.KV.put(KEY, JSON.stringify(k));
  }
  return k;
}

async function verifyAccess(env, token) {
  const [h, p, s] = String(token).split(".");
  const header = JSON.parse(new TextDecoder().decode(b64u.dec(h)));
  const certs = await (await fetch("https://" + env.TEAM_DOMAIN + "/cdn-cgi/access/certs")).json();
  const jwk = certs.keys.find((x) => x.kid === header.kid);
  if (!jwk || header.alg !== "RS256") throw new Error("unknown key");
  const key = await crypto.subtle.importKey("jwk", jwk, ALG, false, ["verify"]);
  if (!(await crypto.subtle.verify(ALG, key, b64u.dec(s), ascii(h + "." + p)))) throw new Error("bad signature");
  const claims = JSON.parse(new TextDecoder().decode(b64u.dec(p)));
  if (typeof claims.exp !== "number" || claims.exp < Date.now() / 1000) throw new Error("expired");
  return claims;
}

// A URL is reduced to its host (query strings and paths can carry an email, encoded or not); anything else that could
// hold one is dropped.
function hostOnly(v) {
  try {
    const u = new URL(v);
    if (/@|%40/i.test(u.host)) return "redacted";
    return "url:" + u.host;
  } catch {
    return /@|%40/i.test(v) ? "redacted" : v.slice(0, 200);
  }
}

function shape(obj, depth = 0) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && depth < 1) out[k] = shape(v, depth + 1);
    else if (HOSTISH.test(k) && typeof v === "string") out[k] = hostOnly(v);
    else out[k] = Array.isArray(v) ? "array" : typeof v;
  }
  return out;
}

async function sign(env, payload) {
  const k = await keys(env);
  const priv = await crypto.subtle.importKey("jwk", k.priv, ALG, false, ["sign"]);
  const enc = b64u.enc(ascii(JSON.stringify({ alg: "RS256", kid: k.kid }))) + "." + b64u.enc(ascii(JSON.stringify(payload)));
  return enc + "." + b64u.enc(new Uint8Array(await crypto.subtle.sign(ALG, priv, ascii(enc))));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/keys") {
      const k = await keys(env);
      return Response.json({ keys: [{ ...k.pub, kid: k.kid, alg: "RS256", use: "sig" }] });
    }
    if (request.method !== "POST" || url.pathname !== "/") return new Response("not found\n", { status: 404 });
    const now = Math.floor(Date.now() / 1000);
    try {
      const body = await request.json();
      const claims = await verifyAccess(env, body.token);
      console.log(JSON.stringify({ event: "probe.claims", shape: shape(claims) }));
      return Response.json({ token: await sign(env, { success: true, nonce: claims.nonce, iat: now, exp: now + 60 }) });
    } catch (e) {
      console.log(JSON.stringify({ event: "probe.refused", error: String(e).slice(0, 100) }));
      return Response.json({ success: false }, { status: 403 });
    }
  },
};
`;

export interface ShareEvalProbe {
  evaluateUrl: pulumi.Output<string>;
  keysUrl: pulumi.Output<string>;
}

export function createShareEvalProbe(c: pulumi.Output<CloudflareConfig>): ShareEvalProbe {
  const kv = new cloudflare.WorkersKvNamespace("share-eval-probe", {
    accountId: c.accountId,
    title: "globalhost-share-eval-probe",
  });
  const script = new cloudflare.WorkersScript("share-eval-probe", {
    accountId: c.accountId,
    scriptName: SCRIPT,
    content: PROBE_SCRIPT,
    mainModule: "index.js",
    compatibilityDate: "2026-10-01",
    bindings: [
      { type: "kv_namespace", name: "KV", namespaceId: kv.id },
      { type: "plain_text", name: "TEAM_DOMAIN", text: c.teamDomain },
    ],
    observability: { enabled: true },
  });
  // More specific than the preview router's `*.<zone>/*`, so Cloudflare picks it for this host.
  const route = new cloudflare.WorkersRoute("share-eval-probe", {
    zoneId: c.zoneId,
    pattern: pulumi.interpolate`${PROBE_HOST_LABEL}.${c.zone}/*`,
    script: script.scriptName,
  });
  // Access calls the evaluator from outside: the previews' wildcard application must not put a login in front of it.
  const bypass = new cloudflare.ZeroTrustAccessPolicy("share-eval-probe-bypass", {
    accountId: c.accountId,
    name: "globalhost share-eval probe: bypass (Access verifies the evaluator's signed answers)",
    decision: "bypass",
    includes: [{ everyone: {} }],
  });
  const app = new cloudflare.ZeroTrustAccessApplication("share-eval-probe", {
    accountId: c.accountId,
    name: "globalhost share-eval probe (ADR-0026, temporary)",
    type: "self_hosted",
    domain: pulumi.interpolate`${PROBE_HOST_LABEL}.${c.zone}`,
    appLauncherVisible: false,
    policies: [{ id: bypass.id, precedence: 1 }],
  });
  // Derived from the route and the bypass application, so the guests' policy only names the evaluator once both exist.
  const host = pulumi.all([route.id, app.id, c.zone]).apply(([, , zone]) => `${PROBE_HOST_LABEL}.${zone}`);
  return {
    evaluateUrl: pulumi.interpolate`https://${host}/`,
    keysUrl: pulumi.interpolate`https://${host}/keys`,
  };
}
