// The G.Host app's edge (ADR-0030 §4, behind `ghostApp: on`): its own Cloudflare Access application for
// app.<zone>, admitting the owner only. More specific than the previews' `*.<zone>` application, so it takes over that
// host, and it has its own AUD: a preview host's JWT carries the previews' AUD and the app Worker refuses it.
//
// The Worker itself (packages/app) is deployed by the owner with Wrangler, like the MCP Worker: its Durable Object
// migrations and static assets are Wrangler's to manage, and its routes are in packages/app/wrangler.jsonc. Apply this
// first, then put the `ghostAppAccessAud` output into that file's ACCESS_AUD and deploy the Worker.
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig } from "./config.js";

/** The app's host label under the zone. */
export const GHOST_APP_LABEL = "app";

/** Owner sessions on the app last 24 hours, as on the previews; the app's own MCP grant ends after 8 (ADR-0024 §4). */
export const GHOST_APP_SESSION = "24h";

export function createGhostAppAccess(c: pulumi.Output<CloudflareConfig>): { aud: pulumi.Output<string> } {
  const owner = new cloudflare.ZeroTrustAccessPolicy("ghost-app-owner", {
    accountId: c.accountId,
    name: "G.Host app: owner",
    decision: "allow",
    includes: c.ownerEmails.apply((emails) => emails.map((email) => ({ email: { email } }))),
    sessionDuration: GHOST_APP_SESSION,
  });
  const app = new cloudflare.ZeroTrustAccessApplication("ghost-app", {
    accountId: c.accountId,
    name: "G.Host app (ADR-0030)",
    type: "self_hosted",
    domain: pulumi.interpolate`${GHOST_APP_LABEL}.${c.zone}`,
    sessionDuration: GHOST_APP_SESSION,
    appLauncherVisible: false,
    // No service token or other non-identity policy: nothing but the owner's own sign-in opens the app.
    policies: [{ id: owner.id, precedence: 1 }],
  });
  return { aud: app.aud };
}
