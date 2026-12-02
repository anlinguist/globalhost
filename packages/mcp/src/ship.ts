// `ship` (P25-04, ADR-0021 §6, ADR-0025): the owner ships a factory PR from the phone, confirmed outside the chat.
//
// The tool never ships. It checks the ADR-0021 §6 conditions and returns a link to a confirmation page on this server.
// The page shows the PR (its title fenced as untrusted text), the head SHA, the diffstat, checks and the review
// verdict, and asks for the owner's passkey. The WebAuthn challenge commits to the repo, PR and head SHA, and is
// single-use for 5 minutes. Only a verified assertion, after every condition is checked again, makes the server act,
// as the owner:
//   1. a comment carrying the assertion (core: renderShipAttestationMarker), which the ship action verifies against
//      the passkey public key written in its workflow file;
//   2. the `factory:ship` label. The ship action (P2-04, the globalhost-merge App) does the merge.
// So a prompt-injected model can at most produce a URL. A stolen owner token can label, but it can't sign, and the
// ship action refuses a label made through this App without a valid attestation.
//
// What this does NOT stop is a compromised Worker: it serves this page and its script and chooses the challenge (and
// its issue time), so any passkey ceremony the owner performs on this origin can be made to sign a different open,
// green, reviewed factory head. ADR-0025 §4 records the fix as an open option: a separate RP ID on an immutable page
// that computes the challenge from what it displays.
import {
  issueOrigin,
  renderShipAttestationMarker,
  SHIP_LABEL,
  shipChallenge,
  summarizeChecks,
  type ShipAttestation,
} from "@globalhost/core";
import { sanitizeUntrusted } from "@globalhost/sanitize";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { z } from "zod";
import { FACTORY_BRANCH, latestReview, previewLinks, type ProductInfo } from "./factory.js";
import { CheckRunsSchema, CombinedStatusSchema, GitHubError, GitHubReader, PullSchema, ReviewSchema, TokenExpiredError } from "./github.js";
import { AssertionSchema, challengeOf, ownerToken, rateLimited, sameOrigin, tooMany, type Ctx } from "./oauth.js";
import { errorPage, shipConfirmPage } from "./pages.js";
import { CHALLENGE_TTL_S, SHIP_CONFIRM_TTL_S } from "./state.js";
import { fromB64url, json, randomToken, readBody } from "./util.js";
import { assertNotPaused, assertProduct, numberArg, REPO, repoArg, spendWrite, WriteRefused } from "./writes.js";

/** ADR-0021 §8: `ship` is limited to 5 an hour, owner-wide. */
export const SHIPS_PER_HOUR = 5;
const SHA = /^[0-9a-f]{40}$/;
const CONFIRMATION_ID = /^[A-Za-z0-9_-]{32}$/;
const MAX_JSON = 32 * 1024;

export const SHIP_ARGS = z.strictObject({ repo: repoArg, pr: numberArg });

export const SHIP_TOOL = {
  name: "ship",
  title: "Ship a factory PR",
  description:
    "Ask to merge a factory PR. This only checks the PR and returns a confirmation link: nothing merges until the owner opens the link and confirms with their passkey. Then the ship action merges it once its checks pass.",
  inputSchema: {
    type: "object",
    properties: { repo: { type: "string", pattern: REPO.source, description: "owner/name of a product repo" }, pr: { type: "integer", minimum: 1 } },
    required: ["repo", "pr"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
} as const;

/** What the confirmation page shows. Only `title` is free text, and it's untrusted (the factory bot wrote it). */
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
 */
export async function shipChecks(ctx: Ctx, gh: GitHubReader, repo: string, pr: number, info: ProductInfo, expectSha?: string): Promise<ShipView> {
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
  if (pull.draft) refuse("draft", `${repo}#${pr} is a draft.`);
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
  };
}

/** The tool: check, count against the ship limit, and hand back a confirmation link. No GitHub write. */
export async function runShip(ctx: Ctx, gh: GitHubReader, args: z.infer<typeof SHIP_ARGS>): Promise<string> {
  const info = await assertProduct(gh, args.repo);
  const view = await shipChecks(ctx, gh, args.repo, args.pr, info);
  if (!(await ctx.state.rateLimit("ship:all", SHIPS_PER_HOUR, 3600))) {
    throw new WriteRefused("rate_limited", `The ship limit (${SHIPS_PER_HOUR} an hour) is used up. Nothing was changed; try again later.`);
  }
  const id = await ctx.state.createShipConfirmation({ repo: args.repo, pr: args.pr, sha: view.sha });
  return [
    `Ready to ship ${args.repo}#${args.pr} at \`${view.sha.slice(0, 12)}\`, but nothing has happened yet.`,
    `The owner must open ${ctx.cfg.origin}/ship/${id} and confirm with their passkey within ${SHIP_CONFIRM_TTL_S / 60} minutes.`,
    "That page shows the PR and checks everything again. After it's confirmed, the ship action merges the PR once its checks pass. A push in the meantime cancels the ship.",
  ].join(" ");
}

// ---- the confirmation page and its POST ------------------------------------------------------------------------------

/** Why the page or the confirmation can't go ahead: fixed text, shown as a page or returned as a message. */
interface Failure {
  failed: true;
  reason: string;
  title: string;
  detail: string;
  status: number;
}
const isFailure = (x: unknown): x is Failure => typeof x === "object" && x !== null && (x as { failed?: unknown }).failed === true;

async function withGitHub<T extends object>(ctx: Ctx, fn: (gh: GitHubReader) => Promise<T>): Promise<T | Failure> {
  const fail = (reason: string, title: string, detail: string, status: number): Failure => ({ failed: true, reason, title, detail, status });
  const tok = await ownerToken(ctx);
  if (!tok.ok) return fail("signed_out", "Sign in again", `The server's GitHub sign-in ${tok.reason === "expired" ? "has expired" : "is missing"}. Open ${ctx.cfg.origin}/signin, then reload this page.`, 401);
  try {
    return await fn(new GitHubReader(tok.token, ctx.deps.fetch));
  } catch (err) {
    if (err instanceof WriteRefused) return fail(err.reason, "Can't ship this", err.userText, 409);
    if (err instanceof TokenExpiredError) {
      await ctx.state.deleteGitHubToken();
      return fail("github_401", "Sign in again", `GitHub no longer accepts the server's sign-in. Open ${ctx.cfg.origin}/signin, then reload this page.`, 401);
    }
    if (err instanceof GitHubError) return fail("github", "GitHub error", `GitHub returned HTTP ${err.status}. Nothing was changed.`, 502);
    return fail("internal", "Something failed", "The PR couldn't be read. Nothing was changed.", 502);
  }
}

export async function shipPage(ctx: Ctx, req: Request, id: string): Promise<Response> {
  if (await rateLimited(ctx, req, "ship")) return tooMany();
  const log = (outcome: "ok" | "refused" | "error", reason?: string, repo?: string, number?: number) => ctx.deps.log({ event: "ship", step: "page", repo, number, outcome, reason });
  const conf = CONFIRMATION_ID.test(id) ? await ctx.state.getShipConfirmation(id) : undefined;
  if (!conf) {
    log("refused", "unknown_or_expired");
    return errorPage("Link expired", "This ship link is unknown, already used or expired. Ask for ship again.", 404);
  }
  try {
    await assertNotPaused(ctx);
  } catch (err) {
    log("refused", err instanceof WriteRefused ? err.reason : "pause");
    return errorPage("Factory paused", err instanceof WriteRefused ? err.userText : "The factory is paused.", 409);
  }
  const passkeys = await ctx.state.listPasskeys();
  if (passkeys.length === 0) return errorPage("No passkey", "Register the owner's passkey at /setup first.", 409);
  const view = await withGitHub(ctx, async (gh) => shipChecks(ctx, gh, conf.repo, conf.pr, await assertProduct(gh, conf.repo), conf.sha));
  if (isFailure(view)) {
    log("refused", view.reason, conf.repo, conf.pr);
    return errorPage(view.title, view.detail, view.status);
  }
  const iat = Math.floor(ctx.deps.now() / 1000);
  const nonce = randomToken(24);
  const challenge = await shipChallenge({ repo: conf.repo.toLowerCase(), pr: conf.pr, sha: conf.sha, iat, nonce });
  await ctx.state.putShipChallenge(challenge, { confirmation: id, repo: conf.repo, pr: conf.pr, sha: conf.sha, iat, nonce });
  log("ok", undefined, conf.repo, conf.pr);
  return shipConfirmPage({
    confirmation: id,
    view: { ...view, title: sanitizeUntrusted(view.title, { maxLength: 300 }) },
    options: {
      challenge,
      rpId: ctx.cfg.rpId,
      timeout: CHALLENGE_TTL_S * 1000,
      allowCredentials: passkeys.map((p) => ({ id: p.id, type: "public-key", transports: p.transports })),
    },
  });
}

const ConfirmBody = z.strictObject({ confirmation: z.string().regex(CONFIRMATION_ID), response: AssertionSchema });

export async function shipConfirm(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "ship")) return tooMany();
  // Filled in once the challenge names the PR, so refusals after that are logged with it.
  const where: { repo?: string; number?: number } = {};
  const refused = (reason: string, message: string, status = 400) => {
    ctx.deps.log({ event: "ship", step: "confirm", ...where, outcome: "refused", reason });
    return json({ message }, status);
  };
  if (!sameOrigin(ctx, req)) return refused("cross_origin", "Refused.", 403);
  let raw: unknown;
  try {
    raw = JSON.parse((await readBody(req, MAX_JSON)) ?? "");
  } catch {
    return refused("bad_body", "Refused.");
  }
  const body = ConfirmBody.safeParse(raw);
  if (!body.success) return refused("bad_body", "A passkey response is required.");
  const { confirmation, response } = body.data;

  // Single use, bound to this confirmation, 5 minutes: a replayed, expired or other PR's challenge stops here.
  const challenge = challengeOf(response.response.clientDataJSON);
  const rec = challenge ? await ctx.state.takeShipChallenge(challenge, confirmation) : undefined;
  if (!challenge || !rec) return refused("bad_challenge", "This confirmation expired or was already used. Reload the page.");
  where.repo = rec.repo;
  where.number = rec.pr;
  const conf = await ctx.state.getShipConfirmation(confirmation);
  if (!conf || conf.repo !== rec.repo || conf.pr !== rec.pr || conf.sha !== rec.sha) return refused("bad_confirmation", "This ship link is unknown, already used or expired. Ask for ship again.");
  // The challenge must still commit to exactly what's recorded (defence in depth against a mixed-up record).
  if ((await shipChallenge({ repo: rec.repo.toLowerCase(), pr: rec.pr, sha: rec.sha, iat: rec.iat, nonce: rec.nonce })) !== challenge) return refused("bad_challenge", "Refused.");

  const passkey = (await ctx.state.listPasskeys()).find((p) => p.id === response.id);
  if (!passkey) return refused("unknown_passkey", "That passkey isn't registered here.", 403);
  let verified: boolean;
  let newCounter = passkey.counter;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: ctx.cfg.origin,
      expectedRPID: ctx.cfg.rpId,
      requireUserVerification: true,
      credential: { id: passkey.id, publicKey: fromB64url(passkey.publicKey) as never, counter: passkey.counter },
    });
    verified = v.verified;
    newCounter = v.authenticationInfo.newCounter;
  } catch {
    verified = false;
  }
  if (!verified) return refused("passkey_failed", "The passkey check failed.", 403);
  await ctx.state.updatePasskeyCounter(passkey.id, newCounter);

  // Everything again, at confirmation time (ADR-0021 §6), then exactly two writes as the owner.
  try {
    await assertNotPaused(ctx);
  } catch (err) {
    return refused(err instanceof WriteRefused ? err.reason : "pause", err instanceof WriteRefused ? err.userText : "The factory is paused.", 409);
  }
  const result = await withGitHub(ctx, async (gh) => {
    const view = await shipChecks(ctx, gh, rec.repo, rec.pr, await assertProduct(gh, rec.repo), rec.sha);
    if (!(await ctx.state.takeShipConfirmation(confirmation))) throw new WriteRefused("bad_confirmation", "This ship link was already used. Nothing was changed.");
    await spendWrite(ctx);
    const attestation: ShipAttestation = {
      v: 1,
      repo: rec.repo.toLowerCase(),
      pr: rec.pr,
      sha: rec.sha,
      iat: rec.iat,
      nonce: rec.nonce,
      credentialId: response.id,
      authenticatorData: response.response.authenticatorData,
      clientDataJSON: response.response.clientDataJSON,
      signature: response.response.signature,
    };
    // The attestation first, so the label's event always has it to point to.
    await gh.send(
      "POST",
      `/repos/${rec.repo}/issues/${rec.pr}/comments`,
      { body: `globalhost: the owner confirmed shipping \`${rec.sha}\` with their passkey.\n\n${renderShipAttestationMarker(attestation)}` },
      z.object({}).loose(),
    );
    // A fresh `labeled` event, after the attestation: if the label is already on (an earlier ship), take it off first, so
    // the ship action sees a label made within its window of this attestation.
    const labels = await gh.get(`/repos/${rec.repo}/issues/${rec.pr}/labels?per_page=100`, z.array(z.object({ name: z.string() })));
    if (labels.some((l) => l.name === SHIP_LABEL)) {
      try {
        await gh.send("DELETE", `/repos/${rec.repo}/issues/${rec.pr}/labels/${encodeURIComponent(SHIP_LABEL)}`, undefined, z.unknown());
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 404)) throw err;
      }
    }
    await gh.send("POST", `/repos/${rec.repo}/issues/${rec.pr}/labels`, { labels: [SHIP_LABEL] }, z.array(z.object({}).loose()));
    return view;
  });
  if (isFailure(result)) return refused(result.reason, result.detail, result.status);
  ctx.deps.log({ event: "ship", step: "confirm", ...where, outcome: "ok" });
  return json({ message: `Confirmed. ${SHIP_LABEL} is on ${rec.repo}#${rec.pr} for \`${rec.sha.slice(0, 12)}\`; the ship action merges it once its checks pass.`, done: true });
}
