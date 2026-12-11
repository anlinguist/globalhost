// The public landing page's edge (packages/site, behind `site: on`): an Access bypass for www.<zone>.
//
// The page itself is on the apex, which neither the previews' `*.<zone>` Access application nor the preview router's
// `*.<zone>/*` route matches, so the apex needs nothing here. www.<zone> does match both: without this, a visitor or
// crawler asking for www gets the previews' Access login. The site Worker only redirects www to the apex and serves
// nothing there, so a more specific application bypasses Access for that one host. Bypass skips identity only.
//
// The Worker is deployed by the owner with Wrangler, like the MCP and app Workers: its custom domains and its
// `www.<zone>/*` route are in packages/site/wrangler.jsonc. Apply this first, then deploy the Worker.
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig } from "./config.js";

/** The one extra host the landing page answers on, only to redirect it to the apex. */
export const SITE_WWW_LABEL = "www";

export function createSiteAccess(c: pulumi.Output<CloudflareConfig>): void {
  const bypass = new cloudflare.ZeroTrustAccessPolicy("site-www-bypass", {
    accountId: c.accountId,
    name: "globalhost landing page: bypass (www only redirects to the public apex)",
    decision: "bypass",
    includes: [{ everyone: {} }],
  });
  new cloudflare.ZeroTrustAccessApplication("site-www", {
    accountId: c.accountId,
    name: "globalhost landing page (public, www redirect)",
    type: "self_hosted",
    domain: pulumi.interpolate`${SITE_WWW_LABEL}.${c.zone}`,
    appLauncherVisible: false,
    policies: [{ id: bypass.id, precedence: 1 }],
  });
}
