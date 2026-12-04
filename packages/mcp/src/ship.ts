// `ship` (P25-04, ADR-0021 §6, ADR-0025 §4): the owner ships a factory PR from the phone, confirmed outside the chat.
//
// The tool never ships. It checks the ADR-0021 §6 conditions and returns a link to the static ship page
// (https://ship.globalhost.ai, published from the factory repo's main by GitHub Pages, never served by this Worker).
// The link's fragment carries the repo, PR, head SHA, an issue time and a nonce. The page shows the repo, PR and full
// head SHA, computes the WebAuthn challenge itself from exactly those (core shipChallengeMessage), and asks for the
// owner's ship passkey, whose RP ID is the page's host. It then posts the assertion here, cross-origin. Only a
// verified assertion from that origin, for that RP ID, against the configured ship public key, matching a pending
// link (single-use, 10 minutes) whose head hasn't moved, after every condition is checked again, makes the server
// act, as the owner:
//   1. a comment carrying the assertion (core: renderShipAttestationMarker), which the ship action verifies against
//      the same public key, written in its workflow file;
//   2. the `factory:ship` label. The ship action (P2-04, the globalhost-merge App) does the merge.
// A prompt-injected model can at most produce a URL. A stolen owner token can label, but can't sign. A compromised
// Worker can't choose what the passkey signs either: it doesn't serve the page, and its own RP ID
// (mcp.globalhost.ai) can't claim ship.globalhost.ai. It can only send the owner a link for a head the page displays.
// That's still an attack: with the owner token it can `steer` the factory into pushing a new reviewed head on the same
// PR and send a link for that. The owner can't really read a SHA; the page's new-commit warning (public repos) and
// GitHub's notifications are what's left (ADR-0025 §4, residual risks).
// This server's own /setup passkey approves OAuth consent only and is never accepted here.
import {
  issueOrigin,
  renderShipAttestationMarker,
  SHIP_LABEL,
  shipChallenge,
  summarizeChecks,
  type ShipAttestation,
} from "@globalhost/core";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { z } from "zod";
import { FACTORY_BRANCH, latestReview, previewLinks, type ProductInfo } from "./factory.js";
import { CheckRunsSchema, CombinedStatusSchema, GitHubError, GitHubReader, PullSchema, ReviewSchema, TokenExpiredError } from "./github.js";
import { afterSignedOut, ownerReader, signInText } from "./ghsession.js";
import { AssertionSchema, rateLimited, type Ctx } from "./oauth.js";
import { jwkToCose } from "./ship-passkey.js";
import { SHIP_CONFIRM_TTL_S, type ShipLink } from "./state.js";
import { fromB64url, json, NO_FACTORY_FOOTER, randomToken, readBody } from "./util.js";
import { assertNotPaused, assertProduct, numberArg, REPO, repoArg, spendWrite, WriteRefused } from "./writes.js";

/** ADR-0021 §8: `ship` is limited to 5 an hour, owner-wide. */
export const SHIPS_PER_HOUR = 5;
const SHA = /^[0-9a-f]{40}$/;
const NONCE = /^[A-Za-z0-9_-]{22,64}$/;
const LINK_REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const CLOCK_SKEW_S = 60;
const MAX_JSON = 32 * 1024;

export const SHIP_ARGS = z.strictObject({ repo: repoArg, pr: numberArg });

export const SHIP_TOOL = {
  name: "ship",
  title: "Ship a factory PR",
  description:
    "Ask to merge a factory PR. This only checks the PR and returns a link to the ship page: nothing merges until the owner opens it, checks the repo, PR and head commit it shows, and confirms with their ship passkey. Then the ship action merges it once its checks pass.",
  inputSchema: {
    type: "object",
    properties: { repo: { type: "string", pattern: REPO.source, description: "owner/name of a product repo" }, pr: { type: "integer", minimum: 1 } },
    required: ["repo", "pr"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
} as const;

/** What `ship` validated. Only `title` is free text, and it's untrusted (the factory bot wrote it); it's never echoed. */
export interface ShipView {
  repo: string;
  pr: number;
  sha: string;
  title: string;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  verdict: "pass" | "changes";
  checksPassed: number;
  previews: string[];
  /** Still a draft: only with `allowDraft`, when `ship` marks it ready itself (ADR-0025, 2026-12-04 amendment). */
  draft: boolean;
  /** The PR's GraphQL node ID, for marking it ready. */
  nodeId: string | null;
}

const RepoInfo = z.object({ default_branch: z.string().min(1) });
const Rules = z.array(z.object({ type: z.string(), parameters: z.unknown().optional() }));
const RequiredChecks = z.object({ required_status_checks: z.array(z.object({ context: z.string(), integration_id: z.number().int().nullable().optional() })) });
const IssueAuthor = z.object({ user: z.object({ id: z.number().int(), login: z.string(), type: z.string() }).nullable(), pull_request: z.unknown().optional() });
const IssueEvents = z.array(
  z.object({
    event: z.string(),
    actor: z.object({ id: z.number().int(), type: z.string() }).nullable(),
    label: z.object({ name: z.string() }).optional(),
    performed_via_github_app: z.object({}).loose().nullable().optional(),
  }),
);

const refuse = (reason: string, text: string): never => {
  throw new WriteRefused(reason, `${text} Nothing was changed.`);
};

/**
 * The ADR-0021 §6 conditions, read fresh: an open, non-draft factory PR into the default branch, opened by the factory
 * bot from a same-repo `factory/issue-<n>` branch, for an issue the owner opened or started; no conflict; every check
 * on the head passed; a factory review verdict on the head with no escalations. Throws WriteRefused with fixed text.
 * `allowDraft` (the `ship` tool only, never the confirmation): a draft passes every other condition and comes back with
 * `draft: true`, so the tool can mark it ready before handing out the link.
 */
export async function shipChecks(ctx: Ctx, gh: GitHubReader, repo: string, pr: number, info: ProductInfo, expectSha?: string, opts: { allowDraft?: boolean } = {}): Promise<ShipView> {
  const defaultBranch = (await gh.get(`/repos/${repo}`, RepoInfo)).default_branch;
  const pull = await gh.get(`/repos/${repo}/pulls/${pr}`, PullSchema);
  const sha = pull.head.sha;
  if (!SHA.test(sha)) throw new z.ZodError([]);
  if (pull.merged || pull.state !== "open") refuse("not_open", `${repo}#${pr} isn't an open PR.`);
  if (expectSha !== undefined && sha !== expectSha) refuse("head_moved", `${repo}#${pr} has a new head since ship was asked for. Ask for ship again to review the new head.`);
  const branch = FACTORY_BRANCH.exec(pull.head.ref);
  const u = pull.user;
  if (!branch || pull.head.repo?.full_name.toLowerCase() !== repo.toLowerCase() || !u || u.type !== "Bot" || u.login !== ctx.cfg.botLogin) {
    refuse("not_factory", `${repo}#${pr} isn't a factory PR (a same-repo factory/issue-N branch opened by the factory).`);
  }
  if (pull.base.ref !== defaultBranch) refuse("wrong_base", `${repo}#${pr} doesn't target the default branch.`);
  if (pull.draft && !opts.allowDraft) refuse("draft", `${repo}#${pr} is a draft.`);
  if (pull.mergeable === false || pull.mergeable_state === "dirty") refuse("conflict", `${repo}#${pr} has a merge conflict.`);

  // Origin: the factory issue was opened by the owner or the bot, or an owner started it directly (not via an App).
  const n = Number(branch![1]);
  const issue = await gh.get(`/repos/${repo}/issues/${n}`, IssueAuthor);
  let events: z.infer<typeof IssueEvents> = [];
  let complete = true;
  if (!(issue.user && ((issue.user.type === "User" && issue.user.id === ctx.cfg.ownerId) || (issue.user.type === "Bot" && issue.user.login === ctx.cfg.botLogin)))) {
    events = await gh.get(`/repos/${repo}/issues/${n}/events?per_page=100`, IssueEvents);
    complete = events.length < 100;
  }
  const origin = issue.pull_request
    ? "untrusted"
    : issueOrigin(
        {
          issueAuthor: issue.user,
          labelEvents: events
            .filter((e) => e.event === "labeled" && e.label)
            .map((e) => ({ label: e.label!.name, actor: e.actor, viaApp: e.performed_via_github_app === undefined ? null : e.performed_via_github_app !== null })),
          eventsComplete: complete,
        },
        [ctx.cfg.ownerId],
        ctx.cfg.botLogin,
        // No start label is proof an owner started a stranger's issue until performed_via_github_app is verified live
        // on label events (ADR-0025): only the issue's author counts here.
        false,
      );
  if (origin === "untrusted" || origin === "unknown") refuse("untrusted_origin", `${repo}#${pr}'s issue wasn't opened by the owner or the factory, and no owner started it directly.`);

  // Every check on the head passed (the merge App's own check excluded), the ruleset's required contexts are there
  // (from the App a rule names), and each of the repo's factory CI checks (SHIP_CI_CHECKS) succeeded.
  const ciChecks = ctx.cfg.shipCiChecks.get(repo.toLowerCase());
  if (!ciChecks) refuse("ci_checks_unset", `${repo} has no factory CI checks configured for ship on this server (SHIP_CI_CHECKS).`);
  const runs = await gh.get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, CheckRunsSchema);
  if (runs.check_runs.length >= 100) refuse("too_many_checks", `${repo}#${pr} has more check runs than this tool reads.`);
  const statuses = await gh.get(`/repos/${repo}/commits/${sha}/status?per_page=100`, CombinedStatusSchema);
  const rules = await gh.get(`/repos/${repo}/rules/branches/${encodeURIComponent(defaultBranch)}`, Rules);
  const required = rules
    .filter((r) => r.type === "required_status_checks")
    .flatMap((r) => RequiredChecks.safeParse(r.parameters).data?.required_status_checks ?? [])
    .map((c) => (typeof c.integration_id === "number" ? { context: c.context, appId: c.integration_id } : { context: c.context }));
  const checks = summarizeChecks({
    checkRuns: runs.check_runs.map((r, i) => ({ id: r.id ?? i, name: r.name, status: r.status, conclusion: r.conclusion, appSlug: r.app?.slug ?? null, appId: r.app?.id ?? null })),
    statuses: statuses.statuses,
    required,
    ciChecks: ciChecks!,
    mergeAppSlug: ctx.cfg.mergeAppSlug,
  });
  if (checks.state === "pending") refuse("checks_pending", `Checks on ${repo}#${pr} are still running. Try again once they pass.`);
  if (checks.state === "failure") refuse("checks_failed", `A check on ${repo}#${pr} didn't pass.`);
  if (checks.state === "none") refuse("no_checks", `No checks ran on ${repo}#${pr}'s head.`);

  // A factory review verdict on this head, with no escalations (ADR-0021 §6).
  const review = latestReview(await gh.get(`/repos/${repo}/pulls/${pr}/reviews?per_page=100`, z.array(ReviewSchema)), ctx.cfg.botLogin);
  if (!review || review.sha !== sha) refuse("verdict_missing", `${repo}#${pr} has no factory review on its current head.`);
  if (review!.verdict === "escalate" || review!.escalations) refuse("verdict_escalated", `The factory review of ${repo}#${pr} escalated to the owner: review it on GitHub.`);

  const passed = runs.check_runs.filter((r) => r.status === "completed").length + statuses.statuses.filter((s) => s.state === "success").length;
  return {
    repo,
    pr,
    sha,
    title: pull.title,
    additions: pull.additions ?? null,
    deletions: pull.deletions ?? null,
    changedFiles: pull.changed_files ?? null,
    verdict: review!.verdict as "pass" | "changes",
    checksPassed: passed,
    previews: previewLinks(info, pr),
    draft: pull.draft === true,
    nodeId: pull.node_id ?? null,
  };
}

const READY_MUTATION = "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft headRefOid } } }";
const ReadyAnswer = z.object({ markPullRequestReadyForReview: z.object({ pullRequest: z.object({ isDraft: z.boolean(), headRefOid: z.string() }) }) });

/**
 * Marks a draft factory PR ready for review, as the owner (ADR-0025, 2026-12-04 amendment). The publisher opens every
 * factory PR as a draft and the ship conditions refuse drafts, so `ship` does this one write before it hands out the
 * link: only after every other condition passed (a same-repo factory/issue-N PR by the factory bot, reviewed on this
 * head with no escalation), counted against the write budget and refused while the factory is paused. It changes no
 * commit, so the head (and the review and ship binding to it) stays the same; the answer's head is checked anyway.
 */
async function markReady(ctx: Ctx, gh: GitHubReader, view: ShipView): Promise<void> {
  if (!view.nodeId) refuse("draft", `${view.repo}#${view.pr} is a draft, and its ID to mark it ready couldn't be read.`);
  await assertNotPaused(ctx);
  await spendWrite(ctx);
  let answer: z.infer<typeof ReadyAnswer>;
  try {
    answer = await gh.graphql(READY_MUTATION, { id: view.nodeId }, ReadyAnswer);
  } catch (err) {
    if (err instanceof GitHubError) refuse("ready_failed", `${view.repo}#${view.pr} is a draft, and GitHub didn't mark it ready for review (HTTP ${err.status}).`);
    throw err;
  }
  const after = answer.markPullRequestReadyForReview.pullRequest;
  if (after.isDraft) refuse("ready_failed", `${view.repo}#${view.pr} is still a draft after asking GitHub to mark it ready.`);
  if (after.headRefOid !== view.sha) {
    throw new WriteRefused("head_moved", `${view.repo}#${view.pr} was marked ready for review, but it has a new head since ship was asked for. Ask for ship again to review the new head.`);
  }
}

/** The ship page link: the challenge inputs, in the fragment (a browser never sends it to a server). */
export function shipLinkUrl(ctx: Ctx, link: ShipLink): string {
  const q = new URLSearchParams({ v: "1", repo: link.repo.toLowerCase(), pr: String(link.pr), sha: link.sha, iat: String(link.iat), nonce: link.nonce });
  // With one ship passkey the page can name it; with several it lets the authenticator offer a discoverable one.
  if (ctx.cfg.shipPasskeys.length === 1) q.set("cred", ctx.cfg.shipPasskeys[0]!.id);
  return `${ctx.cfg.shipOrigin}/#${q.toString()}`;
}

/** The tool: check, count against the ship limit, and hand back a link to the ship page. No GitHub write. */
export async function runShip(ctx: Ctx, gh: GitHubReader, args: z.infer<typeof SHIP_ARGS>): Promise<string> {
  if (ctx.cfg.shipPasskeys.length === 0) {
    throw new WriteRefused("no_ship_passkey", `No ship passkey is configured on this server (SHIP_PASSKEYS). Register one at ${ctx.cfg.shipOrigin}/register first. Nothing was changed.`);
  }
  const info = await assertProduct(gh, args.repo);
  const view = await shipChecks(ctx, gh, args.repo, args.pr, info, undefined, { allowDraft: true });
  if (!(await ctx.state.rateLimit("ship:all", SHIPS_PER_HOUR, 3600))) {
    throw new WriteRefused("rate_limited", `The ship limit (${SHIPS_PER_HOUR} an hour) is used up. Nothing was changed; try again later.`);
  }
  if (view.draft) await markReady(ctx, gh, view);
  const link: ShipLink = { repo: args.repo, pr: args.pr, sha: view.sha, iat: Math.floor(ctx.deps.now() / 1000), nonce: randomToken(24) };
  await ctx.state.createShipLink(link);
  return [
    view.draft
      ? `${args.repo}#${args.pr} was a draft: it's now marked ready for review, as you (its head didn't change). Ready to ship it at \`${view.sha.slice(0, 12)}\`, but nothing else has happened yet.`
      : `Ready to ship ${args.repo}#${args.pr} at \`${view.sha.slice(0, 12)}\`, but nothing has happened yet.`,
    `The owner must open ${shipLinkUrl(ctx, link)} within ${SHIP_CONFIRM_TTL_S / 60} minutes, check that it shows ${args.repo.toLowerCase()} #${args.pr} at ${view.sha}, and confirm with the ship passkey.`,
    "This server checks everything again before labelling the PR. After that, the ship action merges it once its checks pass. A push in the meantime cancels the ship.",
  ].join(" ");
}

// ---- the confirmation POST from the ship page --------------------------------------------------------------------------

/** Why the confirmation can't go ahead: fixed text, returned as a message. */
interface Failure {
  failed: true;
  reason: string;
  detail: string;
  status: number;
}
const isFailure = (x: unknown): x is Failure => typeof x === "object" && x !== null && (x as { failed?: unknown }).failed === true;

/** Set by the confirmation once the attestation comment is posted, so a later failure doesn't claim nothing changed. */
interface Progress {
  commented: boolean;
}
/**
 * After the attestation comment, a failure can't say whether factory:ship ended up on the PR: the POST may have landed
 * with its response lost, or a DELETE may have left the old label on. Either way only the confirmed head can merge.
 */
const PARTIAL =
  "The passkey confirmation comment was posted, but applying factory:ship failed or couldn't be confirmed. Check the PR: if factory:ship is on, the ship action merges the confirmed commit once its checks pass; if it isn't, nothing will merge, so ask for ship again.";

async function withGitHub<T extends object>(ctx: Ctx, fn: (gh: GitHubReader) => Promise<T>, progress?: Progress): Promise<T | Failure> {
  const fail = (reason: string, detail: string, status: number): Failure =>
    progress?.commented
      ? { failed: true, reason, detail: reason === "github_401" ? `GitHub no longer accepts the server's sign-in; open ${ctx.cfg.origin}/signin before shipping again. ${PARTIAL}` : PARTIAL, status }
      : { failed: true, reason, detail, status };
  const tok = await ownerReader(ctx);
  if (!tok.ok) return fail("signed_out", signInText(ctx, tok.reason, "confirm again"), 401);
  try {
    return await fn(tok.gh);
  } catch (err) {
    if (err instanceof WriteRefused) return fail(err.reason, err.userText, 409);
    if (err instanceof TokenExpiredError) {
      const shown = await afterSignedOut(ctx, err);
      return fail(err.reason === "github_401" ? "github_401" : "signed_out", signInText(ctx, shown, "confirm again"), 401);
    }
    if (err instanceof GitHubError) return fail("github", `GitHub returned HTTP ${err.status}. Nothing was changed.`, 502);
    return fail("internal", "The PR couldn't be read. Nothing was changed.", 502);
  }
}

/** CORS for the ship page's origin only, on every answer to it. Never credentials, never another origin. */
export function shipCors(ctx: Ctx, resp: Response): Response {
  const r = new Response(resp.body, resp);
  r.headers.set("access-control-allow-origin", ctx.cfg.shipOrigin);
  r.headers.set("vary", "Origin");
  return r;
}

/** The CORS preflight for `POST /ship/confirm` and `POST /share/confirm`: only from the ship page's exact origin, only POST with content-type. */
export function shipPreflight(ctx: Ctx, req: Request, event: "ship" | "share" = "ship"): Response {
  const origin = req.headers.get("origin");
  const method = req.headers.get("access-control-request-method");
  const headers = (req.headers.get("access-control-request-headers") ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  if (origin !== ctx.cfg.shipOrigin || method !== "POST" || headers.some((h) => h !== "content-type")) {
    ctx.deps.log({ event, step: "preflight", outcome: "refused", reason: "cross_origin" });
    return new Response(null, { status: 403, headers: { vary: "Origin", "cache-control": "no-store" } });
  }
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": ctx.cfg.shipOrigin,
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "600",
      vary: "Origin",
      "cache-control": "no-store",
    },
  });
}

const ConfirmBody = z.strictObject({
  repo: z.string().regex(LINK_REPO),
  pr: z.number().int().min(1).max(9_999_999_999),
  sha: z.string().regex(SHA),
  iat: z.number().int().positive(),
  nonce: z.string().regex(NONCE),
  response: AssertionSchema,
});

const ClientData = z.object({
  type: z.string(),
  challenge: z.string().max(200),
  origin: z.string().max(200),
  crossOrigin: z.boolean().optional(),
  topOrigin: z.unknown().optional(),
});

function clientDataOf(b64: string): z.infer<typeof ClientData> | undefined {
  try {
    return ClientData.safeParse(JSON.parse(new TextDecoder().decode(fromB64url(b64)))).data;
  } catch {
    return undefined;
  }
}

export async function shipConfirm(ctx: Ctx, req: Request): Promise<Response> {
  // Filled in once the link names the PR, so refusals after that are logged with it.
  const where: { repo?: string; number?: number } = {};
  const refusedPlain = (reason: string, message: string, status: number) => {
    ctx.deps.log({ event: "ship", step: "confirm", ...where, outcome: "refused", reason });
    return json({ message }, status);
  };
  // Only the ship page's exact origin; anything else gets no CORS headers, so a page elsewhere can't read a reply.
  if (req.headers.get("origin") !== ctx.cfg.shipOrigin) return refusedPlain("cross_origin", "Refused.", 403);
  const refused = (reason: string, message: string, status = 400) => shipCors(ctx, refusedPlain(reason, message, status));
  if (await rateLimited(ctx, req, "ship")) return shipCors(ctx, new Response("Too many requests", { status: 429, headers: { "retry-after": "600" } }));
  let raw: unknown;
  try {
    raw = JSON.parse((await readBody(req, MAX_JSON)) ?? "");
  } catch {
    return refused("bad_body", "Refused.");
  }
  const body = ConfirmBody.safeParse(raw);
  if (!body.success) return refused("bad_body", "A ship link's fields and a passkey response are required.");
  const { response, ...b } = body.data;
  if (ctx.cfg.shipPasskeys.length === 0) return refused("no_ship_passkey", "No ship passkey is configured on this server.", 409);

  // The pending link: its fields must be exactly what the page signed over. Read here, taken (single use) only right
  // before the writes, so a failed re-check can be retried within the 10 minutes.
  const link = await ctx.state.getShipLink(b.nonce);
  if (!link) return refused("unknown_link", "This ship link is unknown, already used or expired. Ask for ship again.");
  where.repo = link.repo;
  where.number = link.pr;
  if (link.repo.toLowerCase() !== b.repo || link.pr !== b.pr || link.sha !== b.sha || link.iat !== b.iat || link.nonce !== b.nonce) {
    return refused("link_mismatch", "This confirmation doesn't match the pending ship. Ask for ship again.");
  }
  const nowS = Math.floor(ctx.deps.now() / 1000);
  if (nowS - link.iat > SHIP_CONFIRM_TTL_S || link.iat > nowS + CLOCK_SKEW_S) return refused("expired", "This ship link has expired. Ask for ship again.");

  // The challenge is the page's own computation over those fields; the assertion must answer exactly it, made on the
  // ship page's origin and not inside another site's frame.
  const challenge = await shipChallenge(b);
  const cd = clientDataOf(response.response.clientDataJSON);
  if (!cd || cd.type !== "webauthn.get" || cd.challenge !== challenge) return refused("bad_challenge", "The passkey response doesn't answer this ship's challenge.");
  if (cd.origin !== ctx.cfg.shipOrigin || cd.crossOrigin === true || cd.topOrigin !== undefined) return refused("wrong_origin", "The passkey response wasn't made on the ship page.", 403);

  const passkey = ctx.cfg.shipPasskeys.find((p) => p.id === response.id);
  if (!passkey) return refused("unknown_passkey", "That isn't the configured ship passkey.", 403);
  let verified: boolean;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: ctx.cfg.shipOrigin,
      expectedRPID: ctx.cfg.shipRpId,
      requireUserVerification: true,
      // No stored counter: replay is stopped by the single-use link, and synced passkeys report 0.
      credential: { id: passkey.id, publicKey: jwkToCose(passkey.jwk) as never, counter: 0 },
    });
    verified = v.verified;
  } catch {
    verified = false;
  }
  if (!verified) return refused("passkey_failed", "The passkey check failed.", 403);

  // Everything again, at confirmation time (ADR-0021 §6), then exactly two writes as the owner.
  try {
    await assertNotPaused(ctx);
  } catch (err) {
    return refused(err instanceof WriteRefused ? err.reason : "pause", err instanceof WriteRefused ? err.userText : "The factory is paused.", 409);
  }
  const progress: Progress = { commented: false };
  const result = await withGitHub(ctx, async (gh) => {
    const view = await shipChecks(ctx, gh, link.repo, link.pr, await assertProduct(gh, link.repo), link.sha);
    if (!(await ctx.state.takeShipLink(link.nonce))) throw new WriteRefused("unknown_link", "This ship link was already used. Nothing was changed.");
    await spendWrite(ctx);
    const attestation: ShipAttestation = {
      v: 1,
      repo: b.repo,
      pr: b.pr,
      sha: b.sha,
      iat: b.iat,
      nonce: b.nonce,
      credentialId: response.id,
      authenticatorData: response.response.authenticatorData,
      clientDataJSON: response.response.clientDataJSON,
      signature: response.response.signature,
    };
    // The attestation first, so the label's event always has it to point to.
    await gh.send(
      "POST",
      `/repos/${link.repo}/issues/${link.pr}/comments`,
      { body: `globalhost: the owner confirmed shipping \`${link.sha}\` with their ship passkey.\n\n${renderShipAttestationMarker(attestation)}${NO_FACTORY_FOOTER}` },
      z.object({}).loose(),
    );
    progress.commented = true;
    // A fresh `labeled` event, after the attestation: if the label is already on (an earlier ship), take it off first, so
    // the ship action sees a label made within its window of this attestation.
    const labels = await gh.get(`/repos/${link.repo}/issues/${link.pr}/labels?per_page=100`, z.array(z.object({ name: z.string() })));
    if (labels.some((l) => l.name === SHIP_LABEL)) {
      try {
        await gh.send("DELETE", `/repos/${link.repo}/issues/${link.pr}/labels/${encodeURIComponent(SHIP_LABEL)}`, undefined, z.unknown());
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 404)) throw err;
      }
    }
    await gh.send("POST", `/repos/${link.repo}/issues/${link.pr}/labels`, { labels: [SHIP_LABEL] }, z.array(z.object({}).loose()));
    return view;
  }, progress);
  if (isFailure(result)) return refused(result.reason, result.detail, result.status);
  ctx.deps.log({ event: "ship", step: "confirm", ...where, outcome: "ok" });
  return shipCors(ctx, json({ message: `Confirmed. ${SHIP_LABEL} is on ${link.repo}#${link.pr} for ${link.sha.slice(0, 12)}; the ship action merges it once its checks pass.`, done: true }));
}
