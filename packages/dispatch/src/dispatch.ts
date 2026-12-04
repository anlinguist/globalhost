// The two steps of the installed workflow (templates/.github/workflows/globalhost.yml):
//   gate      no credentials beyond a read-only GITHUB_TOKEN; decides from the event and factory.yaml
//             on the default branch whether anything runs (trust gate: owner IDs only).
//   dispatch  environment `globalhost`: kill switch, daily budgets (repo and global), concurrency, builder slot, the
//             Managed Agents run (stopped if the factory is paused while it runs, ADR-0032)
//             (GitHub OIDC → Anthropic, ADR-0014), then the publisher with a fresh App token.
// The agent never runs in the job: it runs in the Managed Agents sandbox and returns a bundle.
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FIX_REVIEW_LABEL,
  effectiveMaxConcurrentRuns,
  gate,
  parseFactoryYaml,
  validateFactoryConfig,
  type FactoryConfig,
  type FixRound,
  type GateEvent,
  type Profile,
  type Registry,
} from "@globalhost/core";
import {
  GitHubReader,
  KILLED_STOP_REASON,
  RunNotStartedError,
  anthropicClient,
  createRepoBundle,
  federationIdsFromEnv,
  githubActionsIdentity,
  removeTemp,
  resumeRun,
  sdkApi,
  startRun,
  type ManagedAgentsApi,
  type RunRecord,
} from "@globalhost/runner";
import { z } from "zod";
import { ControlPlane, ObjectStore, RUNS_BUCKET, accessSecret, gcloudAccessToken, globalBudgetMode, type AccessToken, type GlobalBudget } from "./gcp.js";
import { brokerInstallationToken, brokerUrl } from "./broker.js";
import { CommentSchema, GitHubClient, GitHubError, PUBLISH_PERMISSIONS, installationToken, latestMarker, listComments } from "./github.js";
import { checkFixRound } from "./fix-review.js";
import { notifyOwner, publishNotification } from "./notify.js";
import { githubSnapshot, profileRunSettings } from "./profile-settings.js";
import { runProvenance } from "./provenance.js";
import { LABELS, publish } from "./publish.js";

export interface Env {
  [key: string]: string | undefined;
}

export interface DispatchDeps {
  env: Env;
  registry: Registry;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** Full profiles for the parts' profile ids; they supply each run's guidance and network environment. */
  profiles?: readonly Profile[];
  /** Absolute skill directories attached to every agent (packages/runner skills.ts). */
  skillDirs?: readonly string[];
  /** How often a running session checks the kill switch (default 30 s). */
  stopPollMs?: number;
  // Test seams.
  api?: ManagedAgentsApi;
  gcpToken?: AccessToken;
  appToken?: (repo: string) => Promise<string>;
  cloneRepo?: typeof createRepoBundle;
}

const need = (env: Env, name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

const RepoSlug = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/);

/**
 * factory.yaml from the default branch only: a PR branch can't change who the owners are. `ref` pins a commit
 * that the caller knows is on the default branch (the release observer's pushed commit); default: its head.
 */
export async function loadConfig(gh: GitHubClient, repo: string, registry: Registry, ref?: string): Promise<FactoryConfig> {
  const meta = await gh.request("GET", `/repos/${repo}`, undefined, z.object({ default_branch: z.string() }));
  const file = await gh.request(
    "GET",
    `/repos/${repo}/contents/factory.yaml?ref=${encodeURIComponent(ref ?? meta.default_branch)}`,
    undefined,
    z.object({ content: z.string(), encoding: z.literal("base64") }),
  );
  const parsed = parseFactoryYaml(Buffer.from(file.content, "base64"));
  if (!parsed.ok) throw new Error(`factory.yaml: ${parsed.errors.map((e) => `${e.path} ${e.code}`).join("; ")}`);
  const result = validateFactoryConfig(parsed.value, registry);
  if (!result.ok) throw new Error(`factory.yaml: ${result.errors.map((e) => `${e.path || "(root)"} ${e.code}`).join("; ")}`);
  if (result.config.git.defaultBranch !== meta.default_branch) {
    throw new Error(`factory.yaml git.defaultBranch is ${result.config.git.defaultBranch}, but the repo's is ${meta.default_branch}`);
  }
  return result.config;
}

const EventSchema = z.object({
  sender: z.object({ id: z.number().int(), type: z.string() }),
  issue: z.object({
    number: z.number().int(),
    pull_request: z.unknown().optional(),
    labels: z.array(z.object({ name: z.string() })).default([]),
  }),
  label: z.object({ name: z.string() }).optional(),
  comment: z.object({ id: z.number().int(), body: z.string().nullable() }).optional(),
});

/** pull_request_target `labeled`: an owner's factory:fix-review (ADR-0027). The dispatch job re-reads all of it. */
const PrLabelEventSchema = z.object({
  action: z.string(),
  sender: z.object({ id: z.number().int(), type: z.string() }),
  label: z.object({ name: z.string() }).optional(),
  pull_request: z.object({
    number: z.number().int().positive(),
    head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  }),
});

export interface GateOutputs {
  action: "ignore" | "start" | "resume" | "fix-review";
  role?: "planner" | "builder";
  issue?: number;
  pr?: number;
  comment?: number;
  reason?: string;
}

export async function gateStep(deps: DispatchDeps): Promise<GateOutputs> {
  const { env } = deps;
  const repo = RepoSlug.parse(need(env, "GITHUB_REPOSITORY"));
  const eventName = need(env, "GITHUB_EVENT_NAME");
  const rawEvent: unknown = JSON.parse(await readFile(need(env, "GITHUB_EVENT_PATH"), "utf8"));
  const gh = new GitHubClient(need(env, "GITHUB_TOKEN"), deps.fetchImpl);

  if (eventName === "pull_request_target") {
    const e = PrLabelEventSchema.safeParse(rawEvent);
    if (!e.success || e.data.action !== "labeled" || !e.data.label) return { action: "ignore", reason: "not a PR label event" };
    const prEvent: GateEvent = {
      kind: "pr-label",
      label: e.data.label.name,
      sender: e.data.sender,
      pullRequest: { number: e.data.pull_request.number, headRef: e.data.pull_request.head.ref, headRepoIsBase: e.data.pull_request.head.repo?.full_name === repo },
    };
    let prConfig: FactoryConfig;
    try {
      prConfig = await loadConfig(gh, repo, deps.registry);
    } catch (err) {
      return { action: "ignore", reason: (err as Error).message };
    }
    const d = gate(prEvent, prConfig.owners.map((o) => o.id));
    if (d.action !== "fix-review") return { action: "ignore", reason: d.action === "ignore" ? d.reason : "unexpected gate decision" };
    return { action: "fix-review", role: "builder", issue: d.issue, pr: d.pullRequest };
  }

  const event = EventSchema.parse(rawEvent);
  let gateEvent: GateEvent;
  if (eventName === "issues" && event.label) {
    gateEvent = { kind: "label", label: event.label.name, senderId: event.sender.id, issue: event.issue.number, isPullRequest: event.issue.pull_request !== undefined };
  } else if (eventName === "issue_comment" && event.comment) {
    let pullRequest: Extract<GateEvent, { kind: "comment" }>["pullRequest"];
    if (event.issue.pull_request !== undefined) {
      const pr = await gh.request("GET", `/repos/${repo}/pulls/${event.issue.number}`, undefined, z.object({
        number: z.number().int(),
        head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
      }));
      pullRequest = { number: pr.number, headRef: pr.head.ref, headRepoIsBase: pr.head.repo?.full_name === repo };
    }
    const issue = pullRequest ? undefined : { number: event.issue.number, labels: event.issue.labels.map((l) => l.name) };
    gateEvent = { kind: "comment", senderId: event.sender.id, senderType: event.sender.type, pullRequest, issue, body: event.comment.body ?? "" };
  } else {
    return { action: "ignore", reason: `unsupported event ${eventName}` };
  }

  let config: FactoryConfig;
  try {
    config = await loadConfig(gh, repo, deps.registry);
  } catch (err) {
    // No comment: the sender may not be an owner, and we can't tell without a valid config.
    return { action: "ignore", reason: (err as Error).message };
  }
  const decision = gate(gateEvent, config.owners.map((o) => o.id));
  if (decision.action === "ignore") return { action: "ignore", reason: decision.reason };
  if (decision.action === "start") return { action: "start", role: decision.role, issue: decision.issue };
  if (decision.action === "fix-review") return { action: "ignore", reason: "fix rounds come from PR label events only" };
  if (decision.role === "planner") return { action: "resume", role: "planner", issue: decision.issue, comment: event.comment!.id };
  return { action: "resume", role: "builder", issue: decision.issue, pr: decision.pullRequest, comment: event.comment!.id };
}

/** Writes gate outputs for the next job. Every value is a fixed word or an integer. */
export async function writeOutputs(path: string, out: GateOutputs): Promise<void> {
  const lines = [`action=${out.action}`];
  if (out.role) lines.push(`role=${out.role}`);
  for (const k of ["issue", "pr", "comment"] as const) if (out[k] !== undefined) lines.push(`${k}=${out[k]}`);
  await appendFile(path, `${lines.join("\n")}\n`);
}

/** A GitHub database ID (run, comment, …): these passed 10 digits, so allow any safe integer. */
export function githubIdEnv(env: Env, name: string): number {
  const raw = env[name];
  if (!raw) throw new Error(`${name} is not set`);
  if (!/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`${name} is not a positive integer`);
  return Number(raw);
}

const intEnv = (env: Env, name: string): number | undefined => {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9][0-9]{0,9}$/.test(raw)) throw new Error(`${name} is not a positive integer`);
  return Number(raw);
};

/**
 * Runs the dispatch step. If it fails after it can write to GitHub (sign-in, API or harness errors), it says so on
 * the issue or PR with a link to the Actions run and labels the issue factory:failed, then rethrows so the job fails.
 */
export async function dispatchStep(deps: DispatchDeps): Promise<RunRecord | undefined> {
  const hooks: DispatchHooks = {};
  try {
    return await runDispatch(deps, hooks);
  } catch (err) {
    await hooks.report?.(err).catch(() => undefined);
    throw err;
  } finally {
    // A fix round's label is removed however the job ends (ran, refused or failed), so the owner can apply it again.
    await hooks.cleanup?.().catch((err: unknown) => deps.log(`couldn't remove ${FIX_REVIEW_LABEL}: ${(err as Error).message}`));
  }
}

interface DispatchHooks {
  report?: (err: unknown) => Promise<void>;
  cleanup?: () => Promise<void>;
}

async function runDispatch(deps: DispatchDeps, onError: DispatchHooks): Promise<RunRecord | undefined> {
  const { env, log } = deps;
  const repo = RepoSlug.parse(need(env, "GITHUB_REPOSITORY"));
  const action = need(env, "GLOBALHOST_ACTION");
  const role = need(env, "GLOBALHOST_ROLE");
  const issue = intEnv(env, "GLOBALHOST_ISSUE");
  if ((action !== "start" && action !== "resume" && action !== "fix-review") || (role !== "planner" && role !== "builder") || !issue) {
    throw new Error("bad gate outputs");
  }
  if (action === "fix-review" && role !== "builder") throw new Error("bad gate outputs");
  const reader = new GitHubClient(need(env, "GITHUB_TOKEN"), deps.fetchImpl);
  const config = await loadConfig(reader, repo, deps.registry);
  const ownerIds = config.owners.map((o) => o.id);
  const botLogin = `${need(env, "GLOBALHOST_APP_SLUG")}[bot]`;

  const gcpToken = deps.gcpToken ?? gcloudAccessToken;
  const control = new ControlPlane(new ObjectStore(gcpToken, deps.fetchImpl));
  // Installation tokens last an hour and runs can take longer, so mint one whenever we write. From the token broker
  // when GLOBALHOST_TOKEN_BROKER_URL is set (ADR-0022), else from the App key directly (until the owner switches).
  const broker = brokerUrl(env);
  const writer = async () => {
    const token = deps.appToken
      ? await deps.appToken(repo)
      : broker
        ? await brokerInstallationToken({ url: broker, job: "dispatch", expected: PUBLISH_PERMISSIONS, env, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
        : await installationToken(need(env, "GLOBALHOST_APP_ID"), await accessSecret(gcpToken, "github-app-key", deps.fetchImpl), repo, deps.fetchImpl);
    return { gh: new GitHubClient(token, deps.fetchImpl), token };
  };
  const refuse = async (target: number, text: string) => {
    log(`refused: ${text}`);
    const { gh } = await writer();
    await gh.request("POST", `/repos/${repo}/issues/${target}/comments`, { body: `**globalhost:** ${text}` });
    return undefined;
  };

  const pr = action === "resume" || action === "fix-review" ? intEnv(env, "GLOBALHOST_PR") : undefined;
  if (action === "fix-review") {
    if (!pr) throw new Error("fix round without a PR");
    onError.cleanup = async () => {
      const { gh } = await writer();
      try {
        await gh.request("DELETE", `/repos/${repo}/issues/${pr}/labels/${encodeURIComponent(FIX_REVIEW_LABEL)}`);
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 404)) throw err;
      }
    };
  }
  const target = pr ?? issue;
  // Push notifications (ADR-0031): nothing unless GLOBALHOST_NOTIFY_URL is set.
  const notifyOpts = { env, log, notifications: config.notifications, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) };
  onError.report = async () => {
    // Only fixed text and the run link: error messages can carry API responses, so they stay in the Actions log.
    try {
      const runUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/actions/runs/${githubIdEnv(env, "GITHUB_RUN_ID")}`;
      const { gh } = await writer();
      await gh.request("POST", `/repos/${repo}/issues/${target}/comments`, {
        body: `**globalhost:** the ${role} run stopped on a factory error (not the agent's). Details are in the [Actions run](${runUrl}).`,
      });
      await gh.request("POST", `/repos/${repo}/issues/${issue}/labels`, { labels: [LABELS.failed] });
    } finally {
      // Even when GitHub couldn't take the comment (the token broker down, say), the owner hears about it.
      await notifyOwner({ v: 1, kind: "run_failed", number: target }, notifyOpts);
    }
  };
  if (await control.paused()) return refuse(target, "the factory is paused, so nothing ran. The owner restarts it with `globalhost resume` (run locally with gcloud access to the factory project), then re-applies the label or comments again.");
  // An early, cheap refusal. The binding checks are admitDispatchRun and admitGlobal, made atomically just before the
  // session starts (ADR-0032).
  const spent = await control.spentTodayUsd(repo);
  if (spent + config.limits.perRunUsd > config.limits.dailyUsd) {
    return refuse(target, dailyRefusal(spent, config.limits.dailyUsd));
  }
  const globalBudget: GlobalBudget = await control.globalBudget(globalBudgetMode(env));
  if (!globalBudget.enforced) log(`global budget: not enforced (${globalBudget.why})`);

  // Branch claim (PLAN P1-07): one builder per issue. An existing branch is steered through its PR.
  const branch = `factory/issue-${issue}`;
  let resumeFrom: { session: string; costUsd: number } | undefined;
  let feedback: string | undefined;
  let approvedPlan: string | undefined;
  let earlierTainted = false;
  let commentViaApp = false;
  let fixLabelViaApp = false;
  let fixRound: FixRound | undefined;
  if (action === "fix-review") {
    // An owner's factory:fix-review (ADR-0027): one builder round on the structured findings of the review of the head.
    const check = await checkFixRound({
      gh: reader,
      store: new ObjectStore(gcpToken, deps.fetchImpl),
      repo,
      pr: pr!,
      issue,
      ownerIds,
      botLogin,
      defaultBranch: config.git.defaultBranch,
      log,
    });
    if (!check.ok) return refuse(target, `\`${FIX_REVIEW_LABEL}\`: ${check.reason}`);
    fixRound = check.round;
    fixLabelViaApp = check.labelViaApp;
    log(`fix-review: ${fixRound.findings.length} finding(s) from review ${check.reviewId} of ${check.headSha.slice(0, 12)}`);
    const prev = latestMarker(await listComments(reader, repo, target), botLogin, "builder");
    if (!prev) return refuse(target, `\`${FIX_REVIEW_LABEL}\`: no earlier builder session found on this PR, so there's nothing to resume.`);
    resumeFrom = { session: prev.marker.session, costUsd: prev.marker.costUsd };
    earlierTainted = prev.marker.tainted === true;
  }
  if (action === "start" && role === "builder") {
    try {
      await reader.request("GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}`);
      return refuse(issue, `\`${branch}\` already exists. Comment on its PR to steer the builder, or delete the branch to start over.`);
    } catch (err) {
      if (!(err instanceof GitHubError && err.status === 404)) throw err;
    }
    const plan = latestMarker(await listComments(reader, repo, issue), botLogin, "planner");
    approvedPlan = plan?.comment.body?.replace(/<!-- globalhost:run [^\n]* -->/g, "").trim();
    earlierTainted = plan?.marker.tainted === true;
  }
  if (action === "resume") {
    // Builder: steering on its PR. Planner: a reply on the planned issue, to revise the plan.
    if (role === "builder" && !pr) throw new Error("builder resume without a PR");
    const commentId = githubIdEnv(env, "GLOBALHOST_COMMENT");
    const c = await reader.request("GET", `/repos/${repo}/issues/comments/${commentId}`, undefined, CommentSchema);
    // Re-check the author here: this job doesn't trust anything but its own reads.
    if (!ownerIds.includes(c.user.id) || c.user.type !== "User") throw new Error("steering comment is not by an owner");
    feedback = c.body ?? "";
    commentViaApp = !!c.performed_via_github_app;
    const prev = latestMarker(await listComments(reader, repo, target), botLogin, role);
    if (!prev) {
      return refuse(
        target,
        role === "builder"
          ? "no earlier builder session found on this PR, so there's nothing to steer. Re-apply `factory:build` on the issue to start fresh."
          : "no earlier plan found on this issue, so there's nothing to revise. Apply `factory:plan` to start a plan.",
      );
    }
    resumeFrom = { session: prev.marker.session, costUsd: prev.marker.costUsd };
    earlierTainted = prev.marker.tainted === true;
  }

  // Taint (ADR-0015 §7, ADR-0021 §5): owner actions made through an App still passed the gate, but the run is
  // recorded as tainted so its PR is never L3-eligible. Read from GitHub here, not from the webhook.
  const provenance = await runProvenance(reader, {
    repo,
    issue,
    ownerIds,
    startLabel: action === "start" ? (role === "planner" ? LABELS.plan : LABELS.build) : undefined,
    commentViaApp,
    labelViaApp: fixLabelViaApp,
    earlierTainted,
  });
  if (provenance.viaOwnerApp) log(`provenance: tainted (${provenance.sources.join(", ")})`);

  const holder = `${issue}-${githubIdEnv(env, "GITHUB_RUN_ID")}`;
  const slot = role === "builder" ? await control.acquireSlot(repo, holder, config.limits.maxConcurrentBuilders, config.limits.perRunMinutes + 30) : null;
  if (role === "builder" && !slot) {
    return refuse(target, `all ${config.limits.maxConcurrentBuilders} builder slot(s) for this repo are busy. Re-apply the label (or comment again) when the current run finishes.`);
  }
  try {
    const api = deps.api ?? sdkApi(anthropicClient(federationIdsFromEnv(env as NodeJS.ProcessEnv), githubActionsIdentity(env as NodeJS.ProcessEnv, deps.fetchImpl)));
    const runId = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${role}-${issue}-${githubIdEnv(env, "GITHUB_RUN_ID")}`;
    const outDir = join(need(env, "RUNNER_TEMP"), "globalhost", runId);
    const settings = deps.profiles ? await profileRunSettings(deps.profiles, config, await githubSnapshot(reader, repo, config.git.defaultBranch)) : {};
    const runDeps = {
      api,
      github: new GitHubReader(env.GITHUB_TOKEN, deps.fetchImpl),
      githubToken: env.GITHUB_TOKEN,
      log,
      onEvent: (e: { type: string; toolName?: string }) => {
        // Tool names only: agent text can echo untrusted input and stays out of the Actions log.
        if (e.type === "agent.tool_use") log(`  · ${e.toolName ?? "tool"}`);
      },
      cloneRepo: deps.cloneRepo,
      // The kill switch stops this run's session too, not just new ones (ADR-0032).
      shouldStop: () => control.paused(),
      ...(deps.stopPollMs === undefined ? {} : { stopPollMs: deps.stopPollMs }),
    };
    // Before anything can spend: if this job dies, the hold stays, counted against today and reported by the
    // watcher (ADR-0020). A session that throws leaves it too, since its cost is unknown. Only a run the runner says
    // never had a session gives it back. Admission checks the repo's budget and concurrency, then the global budget,
    // each in one compare-and-swap, so concurrent starts can't overshoot (ADR-0032).
    const admitted = await control.admitDispatchRun(repo, runId, config.limits.perRunUsd, {
      dailyUsd: config.limits.dailyUsd,
      maxConcurrentRuns: effectiveMaxConcurrentRuns(config.limits),
      staleMinutes: config.limits.perRunMinutes + 30,
    });
    if (!admitted.admitted) {
      return refuse(
        target,
        admitted.reason === "daily-budget"
          ? dailyRefusal(admitted.committedUsd, config.limits.dailyUsd)
          : `${admitted.live} planner or builder session(s) are already running in this repo, its limit (\`limits.maxConcurrentRuns\`). Nothing ran; re-apply the label (or comment again) when one finishes.`,
      );
    }
    const hold = admitted.hold;
    if (globalBudget.enforced) {
      let global;
      try {
        global = await control.admitGlobal({ repo, runId, kind: "dispatch", usd: config.limits.perRunUsd }, globalBudget.dailyUsd);
      } catch (err) {
        await control.dropDispatchHold(repo, hold).catch(() => undefined);
        throw err;
      }
      if (!global.admitted) {
        await control.dropDispatchHold(repo, hold).catch(() => log("dispatch: couldn't drop the hold of a refused run; it stays counted"));
        return refuse(
          target,
          `the factory's budget for today, across all repos, is used up ($${global.committedUsd.toFixed(2)} of $${globalBudget.dailyUsd}). Nothing ran; try again tomorrow, or the owner raises it with \`globalhost budget set-global\`.`,
        );
      }
    }
    const globalDay = globalBudget.enforced ? hold.day : undefined;
    const session = resumeFrom
      ? resumeRun({ sessionId: resumeFrom.session, ...(fixRound ? { fixReview: fixRound } : { feedback: feedback! }), addBudgetUsd:config.limits.perRunUsd, timeoutMinutes: config.limits.perRunMinutes, outDir, toolchain: settings.toolchain }, runDeps)
      : startRun(
          {
            runId,
            role,
            repo,
            issue,
            budgetUsd: config.limits.perRunUsd,
            timeoutMinutes: config.limits.perRunMinutes,
            outDir,
            ownerIds,
            approvedPlan,
            guidance: settings.guidance,
            environment: settings.environment,
            toolchain: settings.toolchain,
            skillDirs: deps.skillDirs ? [...deps.skillDirs] : undefined,
          },
          runDeps,
        );
    const record = await session.catch(async (err: unknown) => {
      if (err instanceof RunNotStartedError) {
        await control.dropDispatchHold(repo, hold).catch(() => log("dispatch: couldn't drop the hold of a run that never started; it stays counted"));
        if (globalDay) await control.dropGlobal(globalDay, runId).catch(() => log("dispatch: couldn't drop the global hold of a run that never started; it stays counted"));
      }
      throw err;
    });

    const spentUsd = Math.max(0, record.costUsd - (resumeFrom?.costUsd ?? 0));
    await control.recordSpend(repo, record.runId, spentUsd, hold);
    if (globalDay) await control.settleGlobal(globalDay, runId, spentUsd).catch(() => log("dispatch: couldn't settle the global hold; it stays counted at the cap"));
    record.provenance = provenance;
    await writeFile(join(outDir, "run.json"), `${JSON.stringify(record, null, 2)}\n`);
    // What a fix round passed the builder, for audit next to the turn it drove.
    if (fixRound) await writeFile(join(outDir, "fix-review.json"), `${JSON.stringify(fixRound, null, 2)}\n`);
    await archive(new ObjectStore(gcpToken, deps.fetchImpl), repo, record, outDir);
    if (record.stopReason === KILLED_STOP_REASON) {
      // Paused mid-run: the cost is settled and the run archived, but nothing is published while the factory is stopped.
      return refuse(target, "the factory was paused while this run was going, so its session was stopped and nothing was published. Its cost is recorded. After `globalhost resume`, re-apply the label or comment again.");
    }

    const issueInfo = await reader.request("GET", `/repos/${repo}/issues/${issue}`, undefined, z.object({ title: z.string() }));
    // The kill switch, once more just before anything is pushed: a pause after the session ended still stops publishing.
    if (await control.paused()) {
      return refuse(target, "the factory was paused before this run's results were published, so nothing was published. Its cost is recorded and its outputs are archived. After `globalhost resume`, re-apply the label or comment again.");
    }
    const base = await (deps.cloneRepo ?? createRepoBundle)(`https://github.com/${repo}.git`, config.git.defaultBranch, env.GITHUB_TOKEN);
    try {
      const { gh, token } = await writer();
      const result = await publish({ gh, pushToken: token, repo, issue, issueTitle: issueInfo.title, config, record, outDir, base, pullRequest: pr, log });
      log(`published: ${result.outcome}${result.pullRequest ? ` (#${result.pullRequest})` : ""}`);
      const note = publishNotification(result, { issue, target, steering: pr !== undefined });
      if (note) await notifyOwner(note, notifyOpts);
      return record;
    } finally {
      // Never throws: a leftover temp dir mustn't turn a published run into a failure.
      await removeTemp(join(base.bareDir, ".."));
    }
  } finally {
    if (slot) await control.releaseSlot(slot, holder).catch(() => undefined);
  }
}

const dailyRefusal = (committed: number, limit: number) =>
  `today's budget for this repo is used up ($${committed.toFixed(2)} of $${limit}). Nothing ran; try again tomorrow or raise \`limits.dailyUsd\`.`;

const ARCHIVED = ["run.json", "report.json", "plan.md", "result.bundle", "fix-review.json"];

async function archive(store: ObjectStore, repo: string, record: RunRecord, outDir: string): Promise<void> {
  for (const name of ARCHIVED) {
    let data: Buffer;
    try {
      data = await readFile(join(outDir, name));
    } catch {
      continue;
    }
    await store.write(RUNS_BUCKET, `${repo}/${record.runId}/turn-${record.turn}/${name}`, data, undefined, "application/octet-stream");
  }
}

export { LABELS };
