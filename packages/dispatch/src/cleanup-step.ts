// `globalhost cleanup`, the nightly cleanup job (P1-13 slice 2, ADR-0020): sweep what a closed PR left behind.
// Reads everything into a plan first; only then, if the plan is under the cap and the job is applying, writes.
//
// Actions logs in this repo are public. Object names and API paths can name a private repo, so nothing that holds
// one is logged or thrown from here: output is PR numbers, amounts and fixed text, and failures carry an HTTP status.
import { readFile } from "node:fs/promises";
import { ReviewLedgerSchema, type ReviewLedger } from "@globalhost/core";
import { anthropicClient, federationIdsFromEnv, githubActionsIdentity, sdkSessionSweepApi, type SessionSweepApi } from "@globalhost/runner";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  capSessionDeletions,
  dispatchHoldReleasable,
  isRemovableTagEntry,
  MAX_LEDGER_EXPIRIES_PER_RUN,
  MAX_SESSIONS_LISTED,
  overCap,
  planReviewPr,
  prFromDomain,
  prFromTag,
  previewVerdict,
  renderCleanupReport,
  sessionRepo,
  sessionVerdict,
  trafficWithout,
  type CleanupReport,
  type Kept,
  type PrTruth,
  type SessionSweepReport,
} from "./cleanup.js";
import { CONTROL_BUCKET, ControlPlane, ObjectStore, gcloudAccessToken, isRepoSlug, type AccessToken } from "./gcp.js";
import { GitHubClient, GitHubError } from "./github.js";
import { failureText, READ_CONCURRENCY, mapLimited, repoIsPublic, reusedToken } from "./metrics-step.js";
import { parseSpendName, spendWindow } from "./metrics.js";

/** Where the factory's own list of preview products lives, relative to the checkout. */
export const STACK_CONFIG_PATH = "infra/factory/Pulumi.prod.yaml";
/** Re-reads when the service changes under a traffic update. */
const MAX_TRAFFIC_ATTEMPTS = 3;

/** A failure whose message is safe for a public log. */
export class CleanupError extends Error {}

const StackSchema = z.object({
  config: z
    .object({
      "gcp:region": z.string().regex(/^[a-z]+-[a-z]+[0-9]$/),
      "globalhost-factory:previews": z
        .array(
          z.object({
            product: z.string().regex(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/),
            devProject: z.string().regex(/^[a-z][a-z0-9-]{4,28}-dev$/),
            repo: z.object({ name: z.string().refine(isRepoSlug) }),
            parts: z.array(z.string().regex(/^[a-z][a-z0-9]{0,19}$/)),
          }),
        )
        .default([]),
    })
    .loose(),
});

export interface PreviewProduct {
  product: string;
  devProject: string;
  repo: string;
  parts: string[];
  region: string;
}

/** The preview products in the stack config: the same list Pulumi grants on, so the two can't disagree. */
export function parseStackProducts(text: string): PreviewProduct[] {
  const { config } = StackSchema.parse(parseYaml(text));
  return config["globalhost-factory:previews"].map((p) => ({ product: p.product, devProject: p.devProject, repo: p.repo.name, parts: p.parts, region: config["gcp:region"] }));
}

const PullSchema = z.object({
  number: z.number().int(),
  state: z.string(),
  closed_at: z.string().nullable(),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
});

/** Asks GitHub about one number in a repo. Never throws: an error, a 404 (an issue's number is one) or anything odd is `unknown`. */
export async function readPrTruth(gh: GitHubClient, repo: string, pr: number, nowMs: number): Promise<PrTruth> {
  let pull: z.infer<typeof PullSchema>;
  try {
    pull = await gh.request("GET", `/repos/${repo}/pulls/${pr}`, undefined, PullSchema);
  } catch (e) {
    if (e instanceof GitHubError) return { kind: "unknown", why: e.status === 404 ? "GitHub has no such PR (404)" : `GitHub answered HTTP ${e.status}` };
    return { kind: "unknown", why: "GitHub's answer couldn't be read" };
  }
  const canonical = pull.base.repo.full_name;
  if (pull.number !== pr || canonical.toLowerCase() !== repo.toLowerCase() || !isRepoSlug(canonical)) return { kind: "unknown", why: "GitHub answered about something else" };
  if (pull.state === "open") return { kind: "open" };
  const closedAtMs = pull.closed_at === null ? Number.NaN : Date.parse(pull.closed_at);
  if (pull.state !== "closed" || Number.isNaN(closedAtMs) || closedAtMs > nowMs) return { kind: "unknown", why: "GitHub's answer isn't a clean closed PR" };
  return { kind: "closed", closedAtMs, repo: canonical };
}

// ---- Cloud Run and Identity Platform ----

// Loose, because the PATCH sends the service back whole: the API marks `template` required, and the mask limits the change.
const TrafficEntrySchema = z.looseObject({ type: z.string().optional(), percent: z.number().optional(), tag: z.string().optional() });
type RunTraffic = z.infer<typeof TrafficEntrySchema>;
const ServiceSchema = z.looseObject({ etag: z.string().min(1), traffic: z.array(TrafficEntrySchema) });
type RunService = z.infer<typeof ServiceSchema>;
/** No default: a response without the list must fail, never read as "no domains" and get written back. */
const AuthConfigSchema = z.object({ authorizedDomains: z.array(z.string()) });

class GcpApi {
  constructor(
    private readonly token: AccessToken,
    private readonly fetchImpl: typeof fetch,
  ) {}

  private async call(url: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    return this.fetchImpl(url, { ...init, headers: { authorization: `Bearer ${await this.token()}`, ...init.headers } });
  }

  private static serviceUrl(p: PreviewProduct, part: string) {
    return `https://run.googleapis.com/v2/projects/${p.devProject}/locations/${p.region}/services/${p.product}-${part}-preview`;
  }

  async readService(p: PreviewProduct, part: string) {
    const resp = await this.call(GcpApi.serviceUrl(p, part));
    if (!resp.ok) throw new Error(`Cloud Run read: HTTP ${resp.status}`);
    return ServiceSchema.parse(await resp.json());
  }

  /** Conditional on the etag, and limited to `traffic`, so no new revision. "conflict": the service changed. */
  async patchTraffic(p: PreviewProduct, part: string, service: RunService, traffic: readonly RunTraffic[]): Promise<"ok" | "conflict"> {
    const resp = await this.call(`${GcpApi.serviceUrl(p, part)}?updateMask=traffic`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...service, traffic }),
    });
    if (resp.status === 409 || resp.status === 412) return "conflict";
    if (!resp.ok) throw new Error(`Cloud Run update: HTTP ${resp.status}`);
    return "ok";
  }

  private static configUrl(project: string) {
    return `https://identitytoolkit.googleapis.com/admin/v2/projects/${project}/config`;
  }

  /** The quota project: this identity's home project isn't the dev project, whose API it's calling. */
  private static quota(project: string) {
    return { "x-goog-user-project": project };
  }

  async readDomains(project: string): Promise<string[]> {
    const resp = await this.call(GcpApi.configUrl(project), { headers: GcpApi.quota(project) });
    if (!resp.ok) throw new Error(`Identity Platform read: HTTP ${resp.status}`);
    return AuthConfigSchema.parse(await resp.json()).authorizedDomains;
  }

  async patchDomains(project: string, domains: readonly string[]): Promise<void> {
    const resp = await this.call(`${GcpApi.configUrl(project)}?updateMask=authorizedDomains`, {
      method: "PATCH",
      headers: { ...GcpApi.quota(project), "content-type": "application/json" },
      body: JSON.stringify({ authorizedDomains: domains }),
    });
    if (!resp.ok) throw new Error(`Identity Platform update: HTTP ${resp.status}`);
  }
}

// ---- Review state and holds, as found ----

const LEDGER_NAME = /^reviews\/([^/]+\/[^/]+)\/pr-([1-9][0-9]{0,9})\.json$/;
const CLAIM_NAME = /^reviews\/([^/]+\/[^/]+)\/pr-([1-9][0-9]{0,9})\/([0-9a-f]{40})\.claim\.json$/;

export interface ReviewStateEntry {
  repo: string;
  pr: number;
  hasLedger: boolean;
  shas: string[];
}

/** Groups `reviews/` by PR. Any name that isn't exactly a ledger or a claim of a slug-named repo is ignored. */
export function groupReviewObjects(names: readonly string[]): ReviewStateEntry[] {
  const prs = new Map<string, ReviewStateEntry>();
  const entry = (repo: string, pr: number) => {
    const key = `${repo}#${pr}`;
    const cur = prs.get(key) ?? { repo, pr, hasLedger: false, shas: [] };
    prs.set(key, cur);
    return cur;
  };
  for (const name of names) {
    const claim = CLAIM_NAME.exec(name);
    const m = claim ?? LEDGER_NAME.exec(name);
    if (!m || !isRepoSlug(m[1]!) || m[1] !== m[1]!.toLowerCase()) continue;
    const e = entry(m[1]!, Number(m[2]));
    if (claim) e.shas.push(claim[3]!);
    else e.hasLedger = true;
  }
  return [...prs.values()];
}

const SpendHoldsSchema = z.object({ reservations: z.array(z.object({ runId: z.string(), usd: z.number(), at: z.string(), kind: z.string().optional() })).default([]) });

interface PlannedTags {
  product: PreviewProduct;
  part: string;
  tags: Map<string, number>;
}
interface PlannedReview {
  entry: ReviewStateEntry;
  /** GitHub's casing, for the spend record. */
  repo: string;
  release: { runId: string; usd: number }[];
  purge: boolean;
  /** The purge deletes a ledger that records reviews, because its retention ran out (ADR-0032). */
  expired: boolean;
}

export interface CleanupDeps {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  gcpToken?: AccessToken;
  now?: () => Date;
  /** The stack config's text. Default: STACK_CONFIG_PATH in the checkout. */
  readStack?: () => Promise<string>;
  /** Managed Agents, for the private-session sweep. Default: from the env (sessionSweepFromEnv); null: not configured. */
  sessions?: SessionSweepApi | null;
}

/**
 * The env names of the sweep's Anthropic federation (ADR-0014). cleanup.yml maps the cleanup rule's IDs onto them. The
 * organization ID is shared with the factory repo's other Anthropic callers, so it alone doesn't make the sweep
 * configured: the three cleanup-specific IDs decide, and with any of them set, all four must be.
 */
const CLEANUP_FEDERATION_ENV = ["ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_SERVICE_ACCOUNT_ID", "ANTHROPIC_WORKSPACE_ID"] as const;
const FEDERATION_ENV = ["ANTHROPIC_ORGANIZATION_ID", ...CLEANUP_FEDERATION_ENV] as const;

/** "full": every ID set. "none": none of the cleanup-specific ones. "partial": anything else, a misconfiguration. */
export function sessionSweepConfig(env: NodeJS.ProcessEnv): "full" | "none" | "partial" {
  if (FEDERATION_ENV.every((name) => env[name])) return "full";
  return CLEANUP_FEDERATION_ENV.every((name) => !env[name]) ? "none" : "partial";
}

/** The sweep's Managed Agents client, from the job's GitHub OIDC token; null unless the federation is fully configured. */
export function sessionSweepFromEnv(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): SessionSweepApi | null {
  if (sessionSweepConfig(env) !== "full") return null;
  return sdkSessionSweepApi(anthropicClient(federationIdsFromEnv(env), githubActionsIdentity(env, fetchImpl)));
}

export interface CleanupResult {
  report: CleanupReport;
  markdown: string;
}

/**
 * The whole job. It applies only with CLEANUP_APPLY exactly `true`, CLEANUP_DRY_RUN not `1`, and the factory not
 * paused (or unreadably so); otherwise it plans, prints and writes nothing. Failures to read one thing are reported and don't stop the rest; they fail the job.
 *
 * Env: GITHUB_TOKEN (reads PRs; a private repo it can't read is kept and reported), CLEANUP_APPLY, CLEANUP_DRY_RUN, and
 * for the private-session sweep the ANTHROPIC_* federation IDs of the cleanup rule (without them it isn't swept).
 */
export async function cleanupStep(deps: CleanupDeps): Promise<CleanupResult> {
  const { env, log } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  const nowMs = now.getTime();
  if (env.CLEANUP_APPLY === "true" && env.CLEANUP_DRY_RUN !== "1" && !env.GITHUB_TOKEN) throw new CleanupError("cleanup: GITHUB_TOKEN is not set");

  const token = reusedToken(deps.gcpToken ?? gcloudAccessToken);
  const store = new ObjectStore(token, fetchImpl);
  const control = new ControlPlane(store, () => now);
  const api = new GcpApi(token, fetchImpl);
  const gh = new GitHubClient(env.GITHUB_TOKEN, fetchImpl);

  let products: PreviewProduct[];
  try {
    products = parseStackProducts(await (deps.readStack ?? (() => readFile(STACK_CONFIG_PATH, "utf8")))());
  } catch {
    throw new CleanupError("cleanup: the stack config couldn't be read");
  }

  const failures: string[] = [];
  const kept: Kept[] = [];
  /** Never rejects. The same failure many times over (a token, a bucket) is one line. */
  const attempt = async (description: string, what: () => Promise<void>) => {
    try {
      await what();
    } catch (e) {
      const text = failureText(description, e);
      if (!failures.includes(text)) failures.push(text);
    }
  };

  // The kill switch stops writes here too, read only when they'd otherwise happen. Unreadable means no writes.
  const wantsApply = env.CLEANUP_APPLY === "true" && env.CLEANUP_DRY_RUN !== "1";
  let dryRunReason: CleanupReport["dryRunReason"];
  if (wantsApply) {
    try {
      if (await control.paused()) dryRunReason = "paused";
    } catch (e) {
      dryRunReason = "pause-unreadable";
      failures.push(failureText("reading the kill switch", e));
    }
  }
  const apply = wantsApply && dryRunReason === undefined;

  // One answer per number per run: a tag and a domain of one PR can't be judged differently.
  const answers = new Map<string, Promise<PrTruth>>();
  const truthOf = (repo: string, pr: number) => {
    const key = `${repo.toLowerCase()}#${pr}`;
    const known = answers.get(key);
    if (known) return known;
    const asked = readPrTruth(gh, repo, pr, nowMs);
    answers.set(key, asked);
    return asked;
  };
  const judge = async (what: Kept["what"], repo: string, pr: number): Promise<boolean> => {
    const truth = await truthOf(repo, pr);
    const verdict = previewVerdict(truth, nowMs);
    if (verdict === "orphan") return true;
    if (verdict === "unknown" && truth.kind === "unknown") kept.push({ what, pr, why: truth.why });
    else if (verdict === "closed-recently") kept.push({ what, pr, why: "closed under an hour ago" });
    return false;
  };

  // ── Plan: only reads from here to the cap ──────────────────────────────────────────────────────
  const plannedTags: PlannedTags[] = [];
  const plannedDomains = new Map<string, Map<string, number>>();
  for (const product of products) {
    for (const part of product.parts) {
      await attempt("reading a preview service", async () => {
        const service = await api.readService(product, part);
        const tags = new Map<string, number>();
        for (const entry of service.traffic) {
          const pr = entry.tag === undefined ? null : prFromTag(entry.tag);
          if (pr === null) continue;
          if (!isRemovableTagEntry(entry)) {
            kept.push({ what: "preview tag", pr, why: "it carries traffic or isn't a pinned revision" });
            continue;
          }
          if (await judge("preview tag", product.repo, pr)) tags.set(entry.tag!, pr);
        }
        if (tags.size > 0) plannedTags.push({ product, part, tags });
      });
    }
    await attempt("reading the authorized domains", async () => {
      const domains = await api.readDomains(product.devProject);
      const orphans = plannedDomains.get(product.devProject) ?? new Map<string, number>();
      // A PR has an owner and a guest host (ADR-0026 §8): judge each PR once, so it's kept or removed whole.
      const verdicts = new Map<number, boolean>();
      for (const domain of domains) {
        for (const part of product.parts) {
          const pr = prFromDomain(domain, product.product, part);
          if (pr === null) continue;
          if (!verdicts.has(pr)) verdicts.set(pr, await judge("authorized domain", product.repo, pr));
          if (verdicts.get(pr)) orphans.set(domain, pr);
        }
      }
      if (orphans.size > 0) plannedDomains.set(product.devProject, orphans);
    });
  }

  const plannedReviews: PlannedReview[] = [];
  await attempt("reading review state", async () => {
    const entries = groupReviewObjects(await store.list(CONTROL_BUCKET, "reviews/"));
    // Each entry's failure is caught here, so the map always finishes: the plan is whole by the time it's counted.
    await mapLimited(entries, READ_CONCURRENCY, (entry) =>
      attempt("reading review state", async () => {
        const truth = await truthOf(entry.repo, entry.pr);
        let ledger: ReviewLedger | null | "corrupt" = null;
        if (entry.hasLedger) {
          const obj = await store.read(CONTROL_BUCKET, `reviews/${entry.repo}/pr-${entry.pr}.json`);
          if (obj) ledger = safeLedger(obj.body) ?? "corrupt";
        }
        const plan = planReviewPr(truth, ledger, nowMs);
        if (plan.kept) kept.push({ what: "review state", pr: entry.pr, why: plan.kept });
        // A kept ledger with no claims left has nothing to do: it mustn't count toward the cap every night.
        const purge = plan.deleteLedger || (plan.deleteClaims && entry.shas.length > 0);
        if (truth.kind === "closed" && (purge || plan.release.length > 0)) {
          const reservations = ledger !== null && ledger !== "corrupt" ? ledger.reservations : [];
          const release = plan.release.map((runId) => ({ runId, usd: reservations.find((r) => r.runId === runId)?.reservedUsd ?? 0 }));
          plannedReviews.push({ entry, repo: truth.repo, release, purge, expired: plan.expired === true });
        }
      }),
    );
  });

  const plannedHolds: { object: string; runId: string; usd: number }[] = [];
  await attempt("reading the spend records", async () => {
    const { from, to } = spendWindow(now);
    const names = (await store.list(CONTROL_BUCKET, "spend/")).filter((n) => {
      const key = parseSpendName(n);
      return key !== null && key.day >= from && key.day <= to;
    });
    await mapLimited(names, READ_CONCURRENCY, (name) =>
      attempt("reading the spend records", async () => {
        const obj = await store.read(CONTROL_BUCKET, name);
        const parsed = obj ? SpendHoldsSchema.safeParse(safeJson(obj.body)) : undefined;
        if (!parsed?.success) return; // A corrupt record is the watcher's to report.
        for (const r of parsed.data.reservations) {
          if (r.kind === "dispatch" && dispatchHoldReleasable(r.at, nowMs)) plannedHolds.push({ object: name, runId: r.runId, usd: r.usd });
        }
      }),
    );
  });

  // Private repos' Managed Agents sessions (ADR-0022 §4). A session the sweep can't read is a failure, never skipped
  // quietly: it could be a private one. Nothing that names a repo or a session reaches the log.
  // A partial configuration is a mistake in any mode and fails the job. An applying job with none of it set warns on the
  // run (an annotation) rather than failing: no private repo runs yet, and a nightly that is red until then would hide
  // real failures. Onboarding the first private repo requires the sweep to be configured first (PLAN P25-05).
  const sweepConfig = sessionSweepConfig(env);
  const sessionApi = sweepConfig === "partial" ? null : deps.sessions === undefined ? sessionSweepFromEnv(env, fetchImpl) : deps.sessions;
  if (sweepConfig === "partial") failures.push("the session sweep's Anthropic variables are only partly set, so private repos' sessions weren't swept");
  else if (sessionApi === null && wantsApply) log("::warning::the session sweep isn't configured (ANTHROPIC_CLEANUP_* variables), so private repos' sessions weren't deleted. Configure it before onboarding a private repo (PLAN P25-05).");
  const sessions: SessionSweepReport = { configured: sessionApi !== null, applied: false, deleted: 0, kept: {} };
  const keepSession = (why: keyof SessionSweepReport["kept"], n = 1) => (sessions.kept[why] = (sessions.kept[why] ?? 0) + n);
  const dueSessions: { id: string; updatedAt: string }[] = [];
  if (sessionApi) {
    await attempt("listing Managed Agents sessions", async () => {
      const listed = await sessionApi.list(MAX_SESSIONS_LISTED);
      if (listed.truncated) failures.push(`listing Managed Agents sessions: more than ${MAX_SESSIONS_LISTED}; the rest wait for a later run`);
      if (listed.malformed > 0) failures.push(`listing Managed Agents sessions: ${listed.malformed} couldn't be read, so they can't be judged`);
      const visibility = new Map<string, Promise<boolean>>();
      for (const s of listed.sessions) {
        const repo = sessionRepo(s, isRepoSlug);
        if (repo === null) continue; // not a factory session
        if (!visibility.has(repo)) visibility.set(repo, repoIsPublic(gh, repo));
        const verdict = sessionVerdict(s, await visibility.get(repo)!, nowMs);
        if (verdict.kind === "delete") dueSessions.push({ id: s.id, updatedAt: s.updatedAt });
        else if (verdict.kind === "keep") keepSession(verdict.why);
      }
    });
  }
  // Expired ledgers drain a few a night (MAX_LEDGER_EXPIRIES_PER_RUN), lowest PR numbers first; the rest wait.
  let expiries = 0;
  for (const r of [...plannedReviews].sort((a, b) => a.entry.repo.localeCompare(b.entry.repo) || a.entry.pr - b.entry.pr)) {
    if (!r.expired) continue;
    if (++expiries <= MAX_LEDGER_EXPIRIES_PER_RUN) continue;
    r.purge = r.entry.shas.length > 0 ? r.purge : false;
    r.expired = false;
    kept.push({ what: "review state", pr: r.entry.pr, why: "its ledger's retention ran out; deleted on a later night (a few a night)" });
  }
  const { take: plannedSessions, over: sessionsOverCap } = capSessionDeletions(dueSessions);
  if (sessionsOverCap > 0) keepSession("over session cap", sessionsOverCap);

  // What the cap judges is exactly what gets applied: nothing below looks at the arrays planning filled.
  const plan = Object.freeze({
    tags: Object.freeze([...plannedTags]),
    domains: Object.freeze([...plannedDomains]),
    reviews: Object.freeze([...plannedReviews]),
    holds: Object.freeze([...plannedHolds]),
    sessions: Object.freeze(plannedSessions.map((s) => s.id)),
  });
  const tagPrs = plan.tags.flatMap((t) => [...t.tags.values()]);
  // One change per PR and project: its owner and guest hosts go in the same write.
  const domainPrs = plan.domains.flatMap(([, m]) => [...new Set(m.values())]);
  const purges = plan.reviews.filter((r) => r.purge);
  const releases = plan.reviews.flatMap((r) => r.release.map((x) => ({ pr: r.entry.pr, usd: x.usd })));
  // Sessions aren't counted here: they have their own cap (MAX_SESSION_DELETIONS_PER_RUN), applied above.
  const planned = tagPrs.length + domainPrs.length + purges.length + releases.length + plan.holds.length;
  sessions.deleted = plan.sessions.length;
  const capped = overCap(planned);

  const report: CleanupReport = {
    mode: apply && !capped ? "apply" : "dry-run",
    overCap: capped,
    planned,
    tags: tagPrs,
    domains: domainPrs,
    reviewState: purges.map((r) => r.entry.pr),
    reservations: releases,
    dispatchHolds: plan.holds.map((h) => ({ usd: h.usd })),
    kept,
    sessions,
    failures,
    ...(dryRunReason ? { dryRunReason } : {}),
  };

  // ── Apply ───────────────────────────────────────────────────────────────────────────────────────
  if (report.mode === "apply") {
    report.tags = [];
    report.domains = [];
    report.reviewState = [];
    report.reservations = [];
    report.dispatchHolds = [];

    for (const { product, part, tags } of plan.tags) {
      await attempt("removing preview tags", async () => {
        const removed = await removeTags(api, product, part, new Set(tags.keys()));
        if (removed === null) failures.push("removing preview tags: the service kept changing; left for the next run");
        else for (const tag of removed) report.tags.push(tags.get(tag)!);
      });
    }
    for (const [project, orphans] of plan.domains) {
      await attempt("removing authorized domains", async () => {
        // No etag on this API, so re-read immediately before the write: a concurrent add in the moment since the
        // plan's read is kept, and only the domains judged orphans are taken out of the list as it is now.
        const current = await api.readDomains(project);
        const next = current.filter((d) => !orphans.has(d));
        if (next.length === current.length) return;
        await api.patchDomains(project, next);
        const removed = new Set(current.filter((d) => orphans.has(d)).map((d) => orphans.get(d)!));
        report.domains.push(...removed);
      });
    }
    for (const review of plan.reviews) {
      const pr = { repo: review.repo, pr: review.entry.pr };
      for (const { runId, usd } of review.release) {
        await attempt("releasing a reservation", async () => {
          if (await control.releaseStaleReservation(pr, runId)) report.reservations.push({ pr: pr.pr, usd });
        });
      }
      if (!review.purge) continue;
      await attempt("deleting review state", async () => {
        const outcome = await control.deleteReviewState(pr, review.entry.shas, { deleteRecordedLedger: review.expired });
        if (outcome === "deleted") report.reviewState.push(pr.pr);
        else kept.push({ what: "review state", pr: pr.pr, why: outcome === "held" ? "it has an open reservation" : outcome === "corrupt" ? "its ledger is corrupt" : "it changed during this run" });
      });
    }
    for (const hold of plan.holds) {
      await attempt("releasing a dead session's hold", async () => {
        if (await control.releaseDispatchHold(hold.object, hold.runId)) report.dispatchHolds.push({ usd: hold.usd });
      });
    }
  }

  // Sessions apply whenever the job applies, whatever the shared cap says: their own cap has already been applied.
  if (apply && sessionApi) {
    sessions.applied = true;
    sessions.deleted = 0;
    // Re-read just before deleting: an owner may have resumed a session since it was listed. Each failure is its own
    // attempt, so one doesn't stop the rest, and the session stays listed for the next run to try again.
    for (const id of plan.sessions) {
      await attempt("deleting a Managed Agents session", async () => {
        const status = await sessionApi!.status(id);
        if (status === "gone") return;
        if (status === "running" || status === "rescheduling") {
          keepSession("running");
          return;
        }
        if ((await sessionApi!.remove(id)) === "deleted") sessions.deleted++;
      });
    }
  }

  const markdown = renderCleanupReport(report);
  log(`cleanup: ${report.mode}: ${report.tags.length} tags, ${report.domains.length} domains, ${report.reviewState.length} PRs' review state, ${report.reservations.length + report.dispatchHolds.length} holds released, ${sessions.configured ? `${sessions.deleted} private sessions deleted` : "sessions not swept"}, ${kept.length} kept, ${failures.length} failures`);
  return { report, markdown };
}

/** Takes these tags off the service as it is now, by etag, retrying when it changed. Null: it kept changing. */
async function removeTags(api: GcpApi, product: PreviewProduct, part: string, tags: ReadonlySet<string>): Promise<string[] | null> {
  for (let i = 0; i < MAX_TRAFFIC_ATTEMPTS; i++) {
    const service = await api.readService(product, part);
    const next = trafficWithout(service.traffic, tags);
    const removed = service.traffic.filter((e) => !next.includes(e)).map((e) => e.tag!);
    if (removed.length === 0) return [];
    if ((await api.patchTraffic(product, part, service, next)) === "ok") return removed;
  }
  return null;
}

function safeJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function safeLedger(body: string): ReviewLedger | null {
  const parsed = ReviewLedgerSchema.safeParse(safeJson(body));
  return parsed.success ? parsed.data : null;
}
