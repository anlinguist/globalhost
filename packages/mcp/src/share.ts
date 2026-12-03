// Sharing one factory PR's preview with a guest (ADR-0026 §3): `share_preview`, `/share/confirm`, `revoke_share`, and
// the owner-facing list of a PR's shares that `item` shows.
//
// `share_preview` never shares. It checks the repo (a product whose hosted preview parts are listed in SHARE_PREVIEWS,
// the same product → repo and parts the router serves) and the PR (open, a factory PR; drafts are fine: a draft's
// preview is as much agent-written code as any other), records a pending link in the Durable Object (single use, 10
// minutes, bound to every field) and returns a link to the static share page, https://ship.globalhost.ai/share/. That
// page shows the email (domain set apart), the guest hosts and the expiry, computes the WebAuthn challenge itself (core
// shareChallengeMessage) and asks for the owner's ship passkey. It posts the assertion here, cross-origin.
//
// `/share/confirm` takes it only from the ship page's origin, verifies it exactly as the router will (core
// verifyShareRecord, against SHIP_PASSKEYS and the configured epoch), requires it to match the pending link, re-checks the
// PR, uses the link up, and then, in this order:
//   a. comments on the PR as the owner: fixed text and a `<!-- globalhost:share {…} -->` marker with the share ID (the
//      link's nonce, which is also in the record), the hosts, `exp` and an HMAC of the email: never the email itself;
//   b. writes one `v1:<guest host>:<email>` record per host to KV, expiring at `exp`;
//   c. merges the hosts into `e1:<email>` (read, union, sort, cap 64; never an overwrite).
// If (b) or (c) fails it removes what it wrote, comments that the share didn't go live, and answers with a fixed
// partial-failure text. So no share exists without its comment.
//
// A compromised Worker could write a record without the passkey, but the router verifies the signature in every record
// (ADR-0026 §4), so such a record opens nothing. `revoke_share` needs no passkey: it only removes access. It deletes the
// records first and comments after (best-effort), so neither GitHub, the write budget nor the pause mirror can stop it.
//
// The email is never logged, never put in an error, and never written to GitHub. The audit HMAC key is derived with
// HKDF-SHA256 from TOKEN_ENC_KEY (info "globalhost-share-audit:v1"), so the owner sets no new secret; rotating
// TOKEN_ENC_KEY changes the hashes of later comments (earlier ones keep the old key's hashes).
import {
  buildShareLinkFragment,
  guestHostFor,
  isShareEmail,
  parseGuestHost,
  SHARE_DEFAULT_DAYS,
  SHARE_MAX_DAYS,
  SHARE_MAX_FUTURE_IAT_S,
  SHARE_MAX_LIFETIME_S,
  SHARE_MIN_DAYS,
  shareIndexKey,
  shareRecordKey,
  verifyShareRecord,
  type ShareFailure,
  type ShareRecord,
} from "@globalhost/core";
import { z } from "zod";
import type { SharePreview, SharesKv } from "./config.js";
import { FACTORY_BRANCH } from "./factory.js";
import { GitHubError, GitHubReader, PullSchema, TokenExpiredError } from "./github.js";
import { AssertionSchema, ownerToken, rateLimited, type Ctx } from "./oauth.js";
import { shipCors } from "./ship.js";
import { SHARE_CONFIRM_TTL_S, type PendingShare } from "./state.js";
import { b64url, json, NO_FACTORY_FOOTER, randomToken, readBody } from "./util.js";
import { assertNotPaused, assertProduct, numberArg, REPO, repoArg, spendWrite, WriteRefused } from "./writes.js";

const MAX_JSON = 32 * 1024;
const CLOCK_SKEW_S = 60;
/** At most this many hosts in one `e1:<email>` index (the router reads no more). */
export const MAX_INDEX_HOSTS = 64;
const MAX_LIST_PAGES = 20;
const enc = new TextEncoder();

const emailArg = z.string().min(3).max(254);
export const SHARE_ARGS = z.strictObject({ repo: repoArg, number: numberArg, email: emailArg, days: z.number().int().min(SHARE_MIN_DAYS).max(SHARE_MAX_DAYS).optional() });
export const REVOKE_ARGS = z.strictObject({ repo: repoArg, number: numberArg, email: emailArg.optional() });

const REPO_SCHEMA = { type: "string", pattern: REPO.source, description: "owner/name of a product repo" };
export const SHARE_TOOLS = [
  {
    name: "share_preview",
    title: "Share a PR's preview with a guest",
    description:
      "Share a factory PR's hosted preview with one guest, by email. This only returns a link to the share page: nothing is shared until the owner opens it, checks the email, hosts and expiry it shows, and confirms with their ship passkey (Face ID). Without `days` the share lasts until the PR closes (at most 30 days); `days` (1-30) sets an earlier expiry. The guest sees each new push to the PR while the share lasts. Call only when the owner asked to share this PR with this person.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_SCHEMA,
        number: { type: "integer", minimum: 1, description: "the factory PR's number" },
        email: { type: "string", maxLength: 254, description: "the guest's plain email address (ASCII, no name)" },
        days: { type: "integer", minimum: SHARE_MIN_DAYS, maximum: SHARE_MAX_DAYS, description: "optional: end the share after this many days instead of when the PR closes" },
      },
      required: ["repo", "number", "email"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "revoke_share",
    title: "Revoke a preview share",
    description:
      "End shares of a PR's preview: one guest's (with email) or every guest's. Needs no passkey (it only removes access), takes effect within about 2 minutes, and is recorded on the PR without naming anyone.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO_SCHEMA, number: { type: "integer", minimum: 1 }, email: { type: "string", maxLength: 254, description: "optional: only this guest" } },
      required: ["repo", "number"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
] as const;

const refuse = (reason: string, text: string): never => {
  throw new WriteRefused(reason, `${text} Nothing was changed.`);
};

// ---- shared checks ---------------------------------------------------------------------------------------------------

interface Sharing {
  kv: SharesKv;
  epoch: number;
}

/** Sharing is on only with the KV binding, an epoch and at least one shareable product. */
function sharing(ctx: Ctx): Sharing {
  if (!ctx.shares || ctx.cfg.shareEpoch === null || ctx.cfg.sharePreviews.size === 0) {
    refuse("share_off", "Sharing isn't set up on this server (SHARES, SHARE_EPOCH and SHARE_PREVIEWS in wrangler.jsonc).");
  }
  return { kv: ctx.shares!, epoch: ctx.cfg.shareEpoch! };
}

const BAD_EMAIL = "The guest email must be one plain ASCII address (no name, spaces, brackets or quotes), at most 254 characters.";

/** The guest's email: printable ASCII only (no display name, no Unicode look-alikes), lowercased, a plain address. */
export function normalizeEmail(raw: string): string {
  if (!/^[\x21-\x7e]{3,254}$/.test(raw)) refuse("bad_email", BAD_EMAIL);
  const email = raw.toLowerCase();
  if (!isShareEmail(email)) refuse("bad_email", BAD_EMAIL);
  return email;
}

/** Product → repo, as the router's PREVIEW_REPOS holds it: what verifyShareRecord checks every host against. */
function productRepos(ctx: Ctx): Map<string, string> {
  return new Map([...ctx.cfg.sharePreviews.values()].map((p) => [p.product, p.repo]));
}

/** The repo is a product (installation + factory.yaml) whose hosted preview parts are listed in SHARE_PREVIEWS. */
async function shareablePreview(ctx: Ctx, gh: GitHubReader, repo: string): Promise<SharePreview> {
  const preview = ctx.cfg.sharePreviews.get(repo.toLowerCase());
  if (!preview) refuse("not_shareable", "That repo has no shareable hosted preview on this server (SHARE_PREVIEWS).");
  const info = await assertProduct(gh, repo);
  if (info.product !== preview!.product) refuse("product_mismatch", "That repo's factory.yaml names another product than SHARE_PREVIEWS does.");
  return preview!;
}

/** The PR's guest hosts, sorted. Refuses when any label would be over 63 characters (the router wouldn't serve it). */
export function guestHosts(preview: SharePreview, pr: number): string[] {
  const hosts: string[] = [];
  for (const part of preview.parts) {
    const h = guestHostFor(preview.product, part, pr);
    if (h === null) refuse("label_too_long", "A guest host name for this PR would be longer than 63 characters, so the preview router couldn't serve it.");
    hosts.push(h!);
  }
  return hosts.sort();
}

/** An open factory PR: a same-repo `factory/issue-<n>` branch opened by the factory bot (as `ship` checks). Drafts pass. */
async function assertOpenFactoryPr(ctx: Ctx, gh: GitHubReader, repo: string, pr: number): Promise<void> {
  const pull = await gh.get(`/repos/${repo}/pulls/${pr}`, PullSchema);
  if (pull.merged || pull.state !== "open") refuse("not_open", `${repo}#${pr} isn't an open PR.`);
  const u = pull.user;
  if (!FACTORY_BRANCH.test(pull.head.ref) || pull.head.repo?.full_name.toLowerCase() !== repo.toLowerCase() || !u || u.type !== "Bot" || u.login !== ctx.cfg.botLogin) {
    refuse("not_factory", `${repo}#${pr} isn't a factory PR (a same-repo factory/issue-N branch opened by the factory).`);
  }
}

/** The audit hash of an email: HMAC-SHA256 under a key derived from TOKEN_ENC_KEY (HKDF-SHA256, info below). */
// HKDF-separated from TOKEN_ENC_KEY's own use (AES-GCM sealing of the GitHub token, tokenbox.ts), which stays as is.
export async function emailHmac(tokenKey: Uint8Array, email: string): Promise<string> {
  const ikm = await crypto.subtle.importKey("raw", tokenKey as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode("globalhost-share-audit:v1") },
    ikm,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(email))));
}

/** The audit marker: `<!-- globalhost:share {json} -->`. Only fixed keys, numbers, hosts, IDs and hashes go in. */
export function shareMarker(m: Record<string, unknown>): string {
  return `<!-- globalhost:share ${JSON.stringify(m)} -->`;
}

const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.000Z$/, "Z");
const hostList = (hosts: readonly string[]) => hosts.map((h) => `\`${h}\``).join(", ");

// ---- the tool --------------------------------------------------------------------------------------------------------

/** The share page link: every signed field, in the fragment (a browser never sends it to a server). */
export function shareLinkUrl(ctx: Ctx, p: PendingShare): string {
  const cred = ctx.cfg.shipPasskeys.length === 1 ? ctx.cfg.shipPasskeys[0]!.id : null;
  return `${ctx.cfg.shipOrigin}/share/#${buildShareLinkFragment(p, cred)}`;
}

/** Checks, counts one write, records the pending link and returns it. No GitHub write, no KV write. */
export async function runSharePreview(ctx: Ctx, gh: GitHubReader, args: z.infer<typeof SHARE_ARGS>): Promise<string> {
  const { epoch } = sharing(ctx);
  if (!ctx.cfg.shipPasskeys.some((p) => p.jwk.kty === "EC")) {
    refuse("no_ship_passkey", `No EC P-256 ship passkey is configured on this server (SHIP_PASSKEYS); register one at ${ctx.cfg.shipOrigin}/register first.`);
  }
  const email = normalizeEmail(args.email);
  const preview = await shareablePreview(ctx, gh, args.repo);
  const hosts = guestHosts(preview, args.number);
  await assertOpenFactoryPr(ctx, gh, args.repo, args.number);
  await spendWrite(ctx);
  const iat = Math.floor(ctx.deps.now() / 1000);
  const days = args.days ?? SHARE_DEFAULT_DAYS;
  const pending: PendingShare = { epoch, repo: preview.repo, pr: args.number, hosts, email, iat, exp: iat + days * 86400, nonce: randomToken(24) };
  await ctx.state.createShareLink(pending);
  const until = args.days === undefined ? `until PR #${args.number} closes, at most 30 days (by ${iso(pending.exp)})` : `until ${iso(pending.exp)} (${days} day${days === 1 ? "" : "s"}), or sooner if PR #${args.number} closes`;
  return [
    `Ready to share ${preview.repo}#${args.number}'s preview, but nothing is shared yet.`,
    `The owner must open ${shareLinkUrl(ctx, pending)} within ${SHARE_CONFIRM_TTL_S / 60} minutes, check the guest's email, the host(s) and the expiry it shows, and confirm with the ship passkey (Face ID).`,
    `Guest URL(s), which work only after that confirmation: ${hosts.map((h) => `https://${h}/`).join(", ")}. The guest signs in with a one-time code sent to their email.`,
    `The share lasts ${until}, or until revoke_share. It follows the PR: the guest sees each new push while it lasts.`,
  ].join(" ");
}

// ---- KV helpers ------------------------------------------------------------------------------------------------------

async function listAll(kv: SharesKv, prefix: string): Promise<Array<{ name: string; expiration?: number }>> {
  const out: Array<{ name: string; expiration?: number }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const r = await kv.list({ prefix, ...(cursor ? { cursor } : {}), limit: 1000 });
    out.push(...r.keys);
    if (r.list_complete || !r.cursor) return out;
    cursor = r.cursor;
  }
  throw new Error("kv listing too long");
}

/** The index's guest hosts; anything that isn't a list of guest hosts reads as empty. */
function indexHosts(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((h): h is string => typeof h === "string" && parseGuestHost(h) !== null) : [];
  } catch {
    return [];
  }
}

/** The index key's own KV expiry, if KV reports one. */
async function indexExpiration(kv: SharesKv, key: string): Promise<number | undefined> {
  const r = await kv.list({ prefix: key, limit: 1000 });
  return r.keys.find((k) => k.name === key)?.expiration;
}

/** The index would hold more than MAX_INDEX_HOSTS hosts that still have records. */
export class IndexFull extends Error {
  override name = "IndexFull";
}

/**
 * `e1:<email>` with `hosts` merged in: the union, sorted. Over MAX_INDEX_HOSTS, hosts whose record is gone are dropped
 * first; if it's still over, null (a live host is never dropped silently: the share is refused instead).
 */
export async function plannedIndex(kv: SharesKv, email: string, hosts: readonly string[]): Promise<{ raw: string | null; merged: string[] } | null> {
  const raw = await kv.get(shareIndexKey(email));
  let prev = [...new Set(indexHosts(raw))].filter((h) => !hosts.includes(h));
  if (hosts.length + prev.length > MAX_INDEX_HOSTS) {
    const live: string[] = [];
    for (const h of prev) if ((await kv.get(shareRecordKey(h, email))) !== null) live.push(h);
    prev = live;
  }
  if (hosts.length + prev.length > MAX_INDEX_HOSTS) return null;
  return { raw, merged: [...hosts, ...prev].sort() };
}

/**
 * Merges `hosts` into `e1:<email>` (plannedIndex). Never an overwrite of other live hosts; throws IndexFull rather than
 * drop one. Its expiry is the later of `exp` and the index's own; an index with no readable expiry gets the longest any
 * valid record could live. The router's hourly cron re-reads the index, and re-reads each dropped host's record just
 * before its write, so a host merged here (record first, then the index) survives a concurrent cron run.
 */
export async function mergeIndex(kv: SharesKv, email: string, hosts: readonly string[], exp: number, now: number): Promise<void> {
  const key = shareIndexKey(email);
  const plan = await plannedIndex(kv, email, hosts);
  if (plan === null) throw new IndexFull();
  const { raw, merged } = plan;
  let expiration = exp;
  if (raw !== null) expiration = Math.max(exp, (await indexExpiration(kv, key)) ?? now + SHARE_MAX_LIFETIME_S + SHARE_MAX_FUTURE_IAT_S);
  await kv.put(key, JSON.stringify(merged), { expiration });
}

/** Takes `hosts` out of `e1:<email>`, keeping every other host and the index's expiry; deletes it when empty. */
export async function removeFromIndex(kv: SharesKv, email: string, hosts: readonly string[], now: number): Promise<void> {
  const key = shareIndexKey(email);
  const raw = await kv.get(key);
  if (raw === null) return;
  const left = indexHosts(raw).filter((h) => !hosts.includes(h));
  if (left.length === 0) {
    await kv.delete(key);
    return;
  }
  const expiration = await indexExpiration(kv, key);
  await kv.put(key, JSON.stringify(left.sort()), expiration !== undefined && expiration > now + 60 ? { expiration } : undefined);
}

// ---- the confirmation POST from the share page -----------------------------------------------------------------------

const ConfirmBody = z.strictObject({
  v: z.literal(1),
  epoch: z.number().int().min(0).max(1_000_000_000),
  repo: z.string().regex(/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/),
  pr: z.number().int().min(1).max(9_999_999),
  hosts: z.array(z.string().max(253)).min(1).max(16),
  email: z.string().max(254),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,128}$/),
  response: AssertionSchema,
});

const sameFields = (a: PendingShare, b: PendingShare): boolean =>
  a.epoch === b.epoch &&
  a.repo === b.repo &&
  a.pr === b.pr &&
  a.email === b.email &&
  a.iat === b.iat &&
  a.exp === b.exp &&
  a.nonce === b.nonce &&
  a.hosts.length === b.hosts.length &&
  a.hosts.every((h, i) => h === b.hosts[i]);

/** Fixed text and status for each verifier failure. */
function verdictRefusal(reason: ShareFailure): { message: string; status: number } {
  switch (reason) {
    case "stale-epoch":
      return { message: "This share link is for another share epoch. Ask for the share again.", status: 409 };
    case "unknown-credential":
    case "unsupported-key-type":
      return { message: "That isn't the configured ship passkey (EC P-256).", status: 403 };
    case "bad-client-data":
    case "wrong-type":
    case "wrong-challenge":
      return { message: "The passkey response doesn't answer this share's challenge.", status: 400 };
    case "wrong-origin":
      return { message: "The passkey response wasn't made on the share page.", status: 403 };
    case "bad-authenticator-data":
    case "wrong-rp":
    case "no-user-presence":
    case "no-user-verification":
    case "bad-signature":
      return { message: "The passkey check failed.", status: 403 };
    default:
      return { message: "This share link's fields aren't valid. Ask for the share again.", status: 400 };
  }
}

/** After the audit comment, the share didn't go live. Fixed text; a follow-up comment says so on the PR. */
export const SHARE_PARTIAL =
  "The share was recorded on the PR, but it didn't go live: writing its access records failed and was rolled back. A follow-up comment on the PR says so. This share gave the guest no access (an earlier share of theirs, if any, is unchanged); ask for the share again.";

/** A stored record's `exp`, to restore it with its own KV expiry. */
function recordExp(raw: string): number | undefined {
  try {
    const v = (JSON.parse(raw) as { exp?: unknown }).exp;
    return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
const SHARE_PARTIAL_UNCLEAN =
  "The share was recorded on the PR, but going live failed part-way, and removing what was written failed too, so it may work for some hosts. Run revoke_share on this PR, then ask for the share again.";

interface Failure {
  reason: string;
  message: string;
  status: number;
}

export async function shareConfirm(ctx: Ctx, req: Request): Promise<Response> {
  const where: { repo?: string; number?: number } = {};
  const refusedPlain = (reason: string, message: string, status: number) => {
    ctx.deps.log({ event: "share", step: "confirm", ...where, outcome: "refused", reason });
    return json({ message }, status);
  };
  // Only the ship page's exact origin; anything else gets no CORS headers, so a page elsewhere can't read a reply.
  if (req.headers.get("origin") !== ctx.cfg.shipOrigin) return refusedPlain("cross_origin", "Refused.", 403);
  const refused = (reason: string, message: string, status = 400) => shipCors(ctx, refusedPlain(reason, message, status));
  if (await rateLimited(ctx, req, "share")) return shipCors(ctx, new Response("Too many requests", { status: 429, headers: { "retry-after": "600" } }));
  let raw: unknown;
  try {
    raw = JSON.parse((await readBody(req, MAX_JSON)) ?? "");
  } catch {
    return refused("bad_body", "Refused.");
  }
  const body = ConfirmBody.safeParse(raw);
  if (!body.success) return refused("bad_body", "A share link's fields and a passkey response are required.");
  const { response, epoch, repo, pr, hosts, email, iat, exp, nonce } = body.data;
  const fields: PendingShare = { epoch, repo, pr, hosts, email, iat, exp, nonce };
  if (!ctx.shares || ctx.cfg.shareEpoch === null || ctx.cfg.sharePreviews.size === 0) return refused("share_off", "Sharing isn't set up on this server.", 409);
  if (ctx.cfg.shipPasskeys.length === 0) return refused("no_ship_passkey", "No ship passkey is configured on this server.", 409);
  const kv = ctx.shares;

  // The pending link: its fields must be exactly what the page signed over. Read here; taken (single use) only right
  // before the writes, so a failed re-check can be retried within the 10 minutes.
  const link = await ctx.state.getShareLink(fields.nonce);
  if (!link) return refused("unknown_link", "This share link is unknown, already used or expired. Ask for the share again.");
  where.repo = link.repo;
  where.number = link.pr;
  if (!sameFields(link, fields)) return refused("link_mismatch", "This confirmation doesn't match the pending share. Ask for the share again.");
  const nowS = Math.floor(ctx.deps.now() / 1000);
  if (nowS - link.iat > SHARE_CONFIRM_TTL_S || link.iat > nowS + CLOCK_SKEW_S) return refused("expired", "This share link has expired. Ask for the share again.");

  // Exactly the router's check (ADR-0026 §4), so a share this server writes is one the router accepts.
  const record: ShareRecord = {
    v: 1,
    ...link,
    assertion: {
      credentialId: response.id,
      authenticatorData: response.response.authenticatorData,
      clientDataJSON: response.response.clientDataJSON,
      signature: response.response.signature,
    },
  };
  const verdict = await verifyShareRecord(record, { passkeys: ctx.cfg.shipPasskeys, epoch: ctx.cfg.shareEpoch, now: nowS, repos: productRepos(ctx) });
  if (!verdict.ok) {
    const r = verdictRefusal(verdict.reason);
    return refused(verdict.reason === "stale-epoch" ? "stale_epoch" : "passkey_failed", r.message, r.status);
  }

  try {
    await assertNotPaused(ctx);
  } catch (err) {
    return refused(err instanceof WriteRefused ? err.reason : "pause", err instanceof WriteRefused ? err.userText : "The factory is paused.", 409);
  }

  const tok = await ownerToken(ctx);
  if (!tok.ok) return refused("signed_out", `The server's GitHub sign-in ${tok.reason === "expired" ? "has expired" : "is missing"}. Open ${ctx.cfg.origin}/signin, then confirm again.`, 401);
  const gh = new GitHubReader(tok.token, ctx.deps.fetch);
  const progress = { commented: false };
  let failure: Failure | undefined;
  try {
    // Everything again, at confirmation time.
    const preview = await shareablePreview(ctx, gh, link.repo);
    const hosts = guestHosts(preview, link.pr);
    if (hosts.join(",") !== link.hosts.join(",")) refuse("hosts_changed", "This PR's guest hosts changed since the link was made. Ask for the share again.");
    await assertOpenFactoryPr(ctx, gh, link.repo, link.pr);
    if ((await plannedIndex(kv, link.email, link.hosts)) === null) {
      refuse("index_full", `This guest already holds shares on ${MAX_INDEX_HOSTS} guest hosts, the most the router tracks. Revoke some of their shares first.`);
    }
    if (!(await ctx.state.takeShareLink(link.nonce))) refuse("unknown_link", "This share link was already used.");

    // (a) The audit comment first: no share can exist without it.
    const hmac = await emailHmac(ctx.cfg.tokenKey, link.email);
    await gh.send(
      "POST",
      `/repos/${link.repo}/issues/${link.pr}/comments`,
      {
        body:
          `globalhost: the owner shared this PR's preview with one guest, confirmed with their ship passkey. Guest host(s): ${hostList(link.hosts)}. ` +
          `The share follows the PR (the guest sees each new push) until the PR closes, a revoke, or ${iso(link.exp)} at the latest.\n\n` +
          shareMarker({ v: 1, op: "share", id: link.nonce, hosts: link.hosts, exp: link.exp, emailHmac: hmac }) +
          NO_FACTORY_FOOTER,
      },
      z.object({}).loose(),
    );
    progress.commented = true;
  } catch (err) {
    failure = githubFailure(ctx, err);
    if (err instanceof TokenExpiredError) await ctx.state.deleteGitHubToken();
  }
  if (failure) return refused(failure.reason, failure.message, failure.status);

  // (b) the records, then (c) the index. Each key's earlier value (an earlier share for the same guest and host) is
  // kept, so a rollback restores it rather than ending that share.
  const written: string[] = [];
  const before = new Map<string, string | null>();
  try {
    const value = JSON.stringify(verdict.record);
    for (const h of link.hosts) {
      const key = shareRecordKey(h, link.email);
      before.set(key, await kv.get(key));
    }
    for (const h of link.hosts) {
      const key = shareRecordKey(h, link.email);
      await kv.put(key, value, { expiration: link.exp });
      written.push(key);
    }
    await mergeIndex(kv, link.email, link.hosts, link.exp, nowS);
  } catch {
    // Roll back what was written (restoring earlier records), so the follow-up comment is true, then say so on the PR.
    let clean = true;
    for (const key of written) {
      try {
        const prev = before.get(key) ?? null;
        const prevExp = prev === null ? undefined : recordExp(prev);
        if (prev !== null && prevExp !== undefined && prevExp > nowS + 60) await kv.put(key, prev, { expiration: prevExp });
        else await kv.delete(key);
      } catch {
        clean = false;
      }
    }
    try {
      await gh.send(
        "POST",
        `/repos/${link.repo}/issues/${link.pr}/comments`,
        {
          body: clean
            ? `globalhost: the share recorded above (\`${link.nonce}\`) didn't go live: writing its access records failed and was rolled back. This share gave nobody access; any earlier share for the same guest is unchanged.\n\n${shareMarker({ v: 1, op: "failed", id: link.nonce })}${NO_FACTORY_FOOTER}`
            : `globalhost: the share recorded above (\`${link.nonce}\`) failed part-way and may work for some of its hosts until it's revoked.\n\n${shareMarker({ v: 1, op: "failed", id: link.nonce, partial: true })}${NO_FACTORY_FOOTER}`,
        },
        z.object({}).loose(),
      );
    } catch {
      // The partial-failure answer below still tells the owner.
    }
    return refused(clean ? "kv_failed" : "kv_failed_unclean", clean ? SHARE_PARTIAL : SHARE_PARTIAL_UNCLEAN, 502);
  }
  ctx.deps.log({ event: "share", step: "confirm", ...where, outcome: "ok" });
  return shipCors(
    ctx,
    json({
      message: `Shared ${link.repo}#${link.pr}'s preview until the PR closes, a revoke, or ${iso(link.exp)} at the latest. The guest can sign in within about 2 minutes.`,
      done: true,
    }),
  );
}

function githubFailure(ctx: Ctx, err: unknown): Failure {
  if (err instanceof WriteRefused) return { reason: err.reason, message: err.userText, status: 409 };
  if (err instanceof TokenExpiredError) return { reason: "github_401", message: `GitHub no longer accepts the server's sign-in. Open ${ctx.cfg.origin}/signin, then confirm again.`, status: 401 };
  if (err instanceof GitHubError) return { reason: "github", message: `GitHub returned HTTP ${err.status}. Nothing was changed.`, status: 502 };
  return { reason: "internal", message: "The PR couldn't be read. Nothing was changed.", status: 502 };
}

// ---- revoke ----------------------------------------------------------------------------------------------------------

/**
 * Deletes the PR's records (one guest's or all) and takes those hosts out of each affected `e1:` index, then comments on
 * the PR (HMACs only) as a best effort. It needs nothing from GitHub to remove access: the PR's guest hosts come from
 * SHARE_PREVIEWS alone, so a missing or expired GitHub sign-in, a GitHub outage, the pause mirror or a used-up write
 * budget can't stop a revoke (the MCP grant that authenticates the tool call still does). No write budget: a revoke
 * only removes access, and it comments only when it deleted something, which an earlier budgeted share created.
 *
 * A repo no longer in SHARE_PREVIEWS can't be revoked here (its product and parts aren't known). Revoke a product's
 * shares before removing it; if that was missed, its records expire within 30 days, the router refuses them once the
 * product leaves Pulumi `previews`, and raising the share epoch ends every share at once.
 */
export async function runRevokeShare(ctx: Ctx, gh: GitHubReader | null, args: z.infer<typeof REVOKE_ARGS>): Promise<string> {
  const { kv } = sharing(ctx);
  const email = args.email === undefined ? undefined : normalizeEmail(args.email);
  const preview = ctx.cfg.sharePreviews.get(args.repo.toLowerCase());
  if (!preview) refuse("not_shareable", "That repo has no shareable hosted preview on this server (SHARE_PREVIEWS); revoke shares before removing a product, or raise the share epoch to end them all.");
  const hosts = guestHosts(preview!, args.number);
  const now = Math.floor(ctx.deps.now() / 1000);

  const keys: Array<{ key: string; email: string }> = [];
  for (const h of hosts) {
    const prefix = `v1:${h}:`;
    if (email !== undefined) {
      if ((await kv.get(shareRecordKey(h, email))) !== null) keys.push({ key: shareRecordKey(h, email), email });
    } else {
      for (const k of await listAll(kv, prefix)) keys.push({ key: k.name, email: k.name.slice(prefix.length) });
    }
  }
  if (keys.length === 0) return `No active share records on ${preview!.repo}#${args.number}. Nothing was changed.`;
  for (const k of keys) await kv.delete(k.key);
  const emails = [...new Set(keys.map((k) => k.email).filter((e) => isShareEmail(e)))];
  for (const e of emails) await removeFromIndex(kv, e, hosts, now);
  const done = `Revoked ${keys.length} share record(s) for ${emails.length} guest(s) on ${preview!.repo}#${args.number}. Access ends within about 2 minutes (the router's cache and KV propagation).`;

  if (gh === null) return `${done} The revoke isn't recorded on the PR: the server isn't signed in to GitHub (${ctx.cfg.origin}/signin).`;
  const hmacs = await Promise.all(emails.map((e) => emailHmac(ctx.cfg.tokenKey, e)));
  try {
    await gh.send(
      "POST",
      `/repos/${preview!.repo}/issues/${args.number}/comments`,
      {
        body:
          `globalhost: the owner revoked ${keys.length} share record(s) on this PR's preview (${emails.length} guest(s); host(s): ${hostList(hosts)}). Access ends within about 2 minutes.\n\n` +
          shareMarker({ v: 1, op: "revoke", hosts, records: keys.length, emailHmacs: hmacs.sort() }) +
          NO_FACTORY_FOOTER,
      },
      z.object({}).loose(),
    );
  } catch (err) {
    if (err instanceof TokenExpiredError) await ctx.state.deleteGitHubToken();
    return `${done} The audit comment on the PR couldn't be posted; the records are deleted anyway.`;
  }
  return `${done} The revoke is recorded on the PR.`;
}

// ---- item: the owner-facing list -----------------------------------------------------------------------------------------

/**
 * The PR's share records, for the owner only (`item`; never written to GitHub): each guest's email, hosts, expiry, and
 * whether the router would accept the record now. Empty when the repo isn't shareable or sharing is off.
 */
export async function shareLines(ctx: Ctx, repo: string, pr: number): Promise<string[]> {
  const preview = ctx.cfg.sharePreviews.get(repo.toLowerCase());
  if (!ctx.shares || ctx.cfg.shareEpoch === null || !preview) return [];
  let hosts: string[];
  try {
    hosts = guestHosts(preview, pr);
  } catch {
    return [];
  }
  const now = Math.floor(ctx.deps.now() / 1000);
  const byEmail = new Map<string, { hosts: string[]; exp: number; status: string }>();
  let unreadable = 0;
  try {
    for (const h of hosts) {
      for (const k of (await listAll(ctx.shares, `v1:${h}:`)).slice(0, 50)) {
        const raw = await ctx.shares.get(k.name);
        if (raw === null) continue;
        let rec: unknown;
        try {
          rec = JSON.parse(raw);
        } catch {
          unreadable++;
          continue;
        }
        const v = await verifyShareRecord(rec, { passkeys: ctx.cfg.shipPasskeys, epoch: ctx.cfg.shareEpoch, now, repos: productRepos(ctx), host: h });
        const r = v.ok ? v.record : (rec as Partial<ShareRecord>);
        if (typeof r.email !== "string" || !isShareEmail(r.email) || k.name !== shareRecordKey(h, r.email)) {
          unreadable++;
          continue;
        }
        const e = byEmail.get(r.email) ?? { hosts: [], exp: typeof r.exp === "number" ? r.exp : 0, status: v.ok ? "live" : `won't open (${v.reason})` };
        e.hosts.push(h);
        byEmail.set(r.email, e);
      }
    }
  } catch {
    return ["Shares: couldn't be read from KV."];
  }
  if (byEmail.size === 0 && unreadable === 0) return ["Shares: none."];
  const lines = [`Shares (owner-only; never posted to GitHub): ${byEmail.size} guest(s)`];
  for (const [email, e] of [...byEmail].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`- ${email}: ${e.hosts.sort().join(", ")}; until ${e.exp > 0 ? iso(e.exp) : "unknown"}; ${e.status}`);
  }
  if (unreadable > 0) lines.push(`- ${unreadable} malformed record(s) (the router ignores them)`);
  return lines;
}
