// Worker previews at the edge (ADR-0035 decision 5; packages/preview-router, "Worker previews"). Per `workerPreviews`
// entry:
//   - the preview-only Worker `<worker>-preview`: no code, no routes, no custom domain, none of production's secrets
//     or bindings. Its own `workers.dev` address is off and its preview addresses are on, which is the Worker's own
//     setting, not something a preview upload can change (checked live, 2026-12-11);
//   - an Access application over that Worker's previews, whose only policy admits one service token made for it. So a
//     preview's `workers.dev` address answers nobody but the preview router, which holds the token as a secret and
//     checks the visitor first. One application and one token per Worker: a preview's code can see the session Access
//     issues for it, and that session opens nothing but this Worker's other previews.
// The identity and token that upload previews come with the preview workflow (stage 3's second half).
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig, WorkerPreview } from "./config.js";

export const previewWorkerName = (w: WorkerPreview) => `${w.worker}-preview`;
/** `<product>-<part>`: the prefix of the part's preview hosts, and the router's key for it. */
export const workerPreviewKey = (w: WorkerPreview) => `${w.product}-${w.part}`;

export interface WorkerPreviewOrigin {
  key: string;
  /** `<worker>-preview.<account subdomain>.workers.dev`; a preview is at `pr-<n>-` + this. */
  host: pulumi.Output<string>;
  clientId: pulumi.Output<string>;
  clientSecret: pulumi.Output<string>;
}

export function createWorkerPreview(c: pulumi.Output<CloudflareConfig>, w: WorkerPreview): WorkerPreviewOrigin {
  const key = workerPreviewKey(w);
  const n = (s: string) => `${key}-${s}`;
  const worker = new cloudflare.Worker(n("preview-worker"), {
    accountId: c.accountId,
    name: previewWorkerName(w),
    subdomain: { enabled: false, previewsEnabled: true },
    tags: ["globalhost", "preview-only"],
  });
  const token = new cloudflare.ZeroTrustAccessServiceToken(n("preview-origin"), {
    accountId: c.accountId,
    name: `globalhost preview router -> ${previewWorkerName(w)}`,
    duration: "8760h",
  });
  const policy = new cloudflare.ZeroTrustAccessPolicy(n("preview-origin"), {
    accountId: c.accountId,
    name: `globalhost ${previewWorkerName(w)}: the preview router only`,
    decision: "non_identity",
    includes: [{ serviceToken: { tokenId: token.id } }],
  });
  new cloudflare.ZeroTrustAccessApplication(n("preview-origin"), {
    accountId: c.accountId,
    name: `globalhost ${previewWorkerName(w)} previews`,
    type: "self_hosted",
    // The Worker's ID, not its name: Access accepts a name here and then matches nothing (checked live).
    destinations: [{ type: "preview_worker", workerId: worker.id }],
    // The router sends the token on every request, so a session only matters to a preview that copies its own.
    sessionDuration: "30m",
    appLauncherVisible: false,
    policies: [{ id: policy.id, precedence: 1 }],
  });
  return {
    key,
    // Cloudflare gives the suffix as `-<worker>.<subdomain>.workers.dev`.
    host: worker.subdomain.apply((s) => String(s.previewUrlSuffix ?? "").replace(/^-/, "")),
    clientId: token.clientId,
    clientSecret: pulumi.secret(token.clientSecret),
  };
}

/** The router's bindings for Worker previews. `teamDomain` only when the guest bindings don't already carry it. */
export function routerWorkerBindings(a: { origins: WorkerPreviewOrigin[]; ownerAud: pulumi.Input<string>; teamDomain?: pulumi.Input<string> }) {
  const map = pulumi.all(a.origins.map((o) => pulumi.all([o.host, o.clientId]).apply(([host, clientId]) => [o.key, { host, clientId }] as const)));
  const secrets = pulumi.all(a.origins.map((o) => o.clientSecret.apply((s) => [o.key, s] as const)));
  return [
    { type: "plain_text", name: "PREVIEW_WORKERS", text: map.apply((e) => JSON.stringify(Object.fromEntries(e))) },
    { type: "secret_text", name: "PREVIEW_WORKER_SECRETS", text: pulumi.secret(secrets.apply((e) => JSON.stringify(Object.fromEntries(e)))) },
    { type: "plain_text", name: "OWNER_ACCESS_AUD", text: a.ownerAud },
    ...(a.teamDomain !== undefined ? [{ type: "plain_text", name: "ACCESS_TEAM_DOMAIN", text: a.teamDomain }] : []),
  ];
}
