/**
 * Ingress checks (ADR-0024 §3, §6). The service is reachable from the internet (the app Worker can't mint Google ID
 * tokens), so it admits a request only when:
 *   - it carries exactly one Cloudflare Access JWT, signed under the team's certs, for the app's Access application
 *     (AUD), from the team issuer, for an owner's email (the same check packages/access-guard makes for previews);
 *   - and, for every state-changing request, its Origin is the app's origin and Sec-Fetch-Site (when sent) is
 *     same-origin, so another site can't drive the owner's browser into a chat or a write.
 * The OAuth callback (a top-level GET from the MCP server's redirect) needs no Origin; state, the browser cookie,
 * PKCE and `iss` bind it instead.
 */
import { claimAudiences, verifyAccessJwt, type KeySource } from "@globalhost/access-guard";

export const ACCESS_HEADER = "cf-access-jwt-assertion";

export interface AccessOptions {
  team: string;
  aud: string;
  owners: ReadonlySet<string>;
  keys: KeySource;
  /** Seconds. */
  now: () => number;
}

export type Verdict = { ok: true; email: string } | { ok: false; reason: string };

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

export async function checkAccess(tokens: readonly string[] | undefined, o: AccessOptions): Promise<Verdict> {
  if (tokens && tokens.length > 1) return { ok: false, reason: "multiple_tokens" };
  const r = await verifyAccessJwt(tokens?.[0], { issuer: `https://${o.team}`, audiences: [o.aud], keys: o.keys, now: o.now });
  if (!r.ok) return { ok: false, reason: r.reason };
  if (!claimAudiences(r.claims).includes(o.aud)) return { ok: false, reason: "audience" };
  const email = typeof r.claims.email === "string" ? asciiLower(r.claims.email) : "";
  if (!email || !o.owners.has(email)) return { ok: false, reason: "not_owner" };
  return { ok: true, email };
}

/** Origin and Fetch Metadata for a state-changing request. */
export function checkOrigin(origin: string | undefined, secFetchSite: string | undefined, appOrigin: string): boolean {
  if (origin !== appOrigin) return false;
  return secFetchSite === undefined || secFetchSite === "same-origin";
}
