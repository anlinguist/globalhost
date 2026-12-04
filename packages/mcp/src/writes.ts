// The write tools (ADR-0021 §4, P25-03): file_idea, plan, build, steer, discard, fix_review (ADR-0027 §3). Each is one GitHub operation as
// the owner, through the globalhost-owner App, so GitHub records `performed_via_github_app` and the dispatcher
// marks what follows as tainted (ADR-0015 §7): the trust gate still starts work, but nothing made this way is
// ever L3-eligible.
//
// Guards, in order, all failing closed:
//   1. strict input (zod, size limits, no control characters);
//   2. the public pause mirror says `paused: false` (missing, unreadable or malformed counts as paused, §7);
//   3. the owner's GitHub token is valid;
//   4. the repo is a product: it's in the owner's globalhost-owner installation repository list, and its
//      default branch has a valid factory.yaml (reading the file alone isn't proof: public repos are readable);
//   5. the target fits the tool: plan/build on open issues the owner or the bot opened, or that an owner put in the
//      factory; steer/discard only on open factory issues or PRs; fix_review only on an open factory PR whose current
//      head the factory has reviewed; title and bodies defanged (no mentions or cross-repo references);
//   6. the shared write budget (30 an hour, in the Durable Object, §8);
//   7. exactly one GitHub write.
// Results are fixed text with numbers only: nothing GitHub returns, and none of the input text, is echoed.
import { isMachineRecord } from "@globalhost/core";
import { z } from "zod";
import { FACTORY_BRANCH, latestReview, readFactoryYaml, type ProductInfo } from "./factory.js";
import { GitHubReader, IssueSchema, PullSchema, ReviewSchema, TokenExpiredError } from "./github.js";
import type { Ctx } from "./oauth.js";

export const WRITES_PER_HOUR = 30;

export const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** Printable text: no C0/C1 controls except tab and newline, no bidi overrides or zero-width characters. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CLEAN = /^[^\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]*$/u;

export const repoArg = z
  .string()
  .regex(REPO)
  .refine((r) => !r.split("/")[1]!.startsWith(".") && !r.includes(".."), "not a repository name");
export const numberArg = z.number().int().min(1).max(9_999_999_999);
export const text = (min: number, max: number) => z.string().min(min).max(max).regex(CLEAN, "control or invisible characters aren't allowed");

export const WRITE_ARGS = {
  file_idea: z.strictObject({ repo: repoArg, title: text(1, 256).refine((t) => t.trim().length > 0 && !t.includes("\n"), "one non-empty line"), body: text(0, 8000).optional() }),
  plan: z.strictObject({ repo: repoArg, number: numberArg }),
  build: z.strictObject({ repo: repoArg, number: numberArg }),
  steer: z.strictObject({ repo: repoArg, number: numberArg, body: text(1, 8000).refine((t) => t.trim().length > 0, "empty") }),
  discard: z.strictObject({ repo: repoArg, number: numberArg }),
  fix_review: z.strictObject({ repo: repoArg, number: numberArg }),
} as const;
export type WriteTool = keyof typeof WRITE_ARGS;
export const isWriteTool = (name: string): name is WriteTool => Object.hasOwn(WRITE_ARGS, name);

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const REPO_SCHEMA = { type: "string", pattern: REPO.source, description: "owner/name of a product repo" };
const NUMBER_SCHEMA = { type: "integer", minimum: 1 };

export const WRITE_TOOLS = [
  {
    name: "file_idea",
    title: "File an idea",
    description: "Open an issue in a product repo, as the owner. Doesn't start any work: use plan to ask for a plan.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO_SCHEMA, title: { type: "string", minLength: 1, maxLength: 256 }, body: { type: "string", maxLength: 8000 } },
      required: ["repo", "title"],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: "plan",
    title: "Ask for a plan",
    description: "Add factory:plan to an open issue, so the planner writes a plan. Work made this way is always shipped by the owner.",
    inputSchema: { type: "object", properties: { repo: REPO_SCHEMA, number: NUMBER_SCHEMA }, required: ["repo", "number"], additionalProperties: false },
    annotations: { ...WRITE, idempotentHint: true },
  },
  {
    name: "build",
    title: "Approve a build",
    description: "Add factory:build to an open issue, so the builder implements its plan. Work made this way is always shipped by the owner.",
    inputSchema: { type: "object", properties: { repo: REPO_SCHEMA, number: NUMBER_SCHEMA }, required: ["repo", "number"], additionalProperties: false },
    annotations: { ...WRITE, idempotentHint: true },
  },
  {
    name: "steer",
    title: "Steer",
    description: "Comment on a factory issue or PR as the owner: a reply to a plan revises it, a comment on a factory PR redirects the builder. A body holding a factory record marker (<!-- globalhost: ... -->) is refused, since the factory ignores it.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO_SCHEMA, number: NUMBER_SCHEMA, body: { type: "string", minLength: 1, maxLength: 8000 } },
      required: ["repo", "number", "body"],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: "discard",
    title: "Discard",
    description: "Close a factory issue or PR (as not planned). It can be reopened on GitHub.",
    inputSchema: { type: "object", properties: { repo: REPO_SCHEMA, number: NUMBER_SCHEMA }, required: ["repo", "number"], additionalProperties: false },
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "fix_review",
    title: "Fix the review",
    description:
      "Add factory:fix-review to an open factory PR, so the builder makes one round on the findings of the factory's review of the PR's current head (ADR-0027). Refused for a PR the factory hasn't reviewed at its current head. The factory removes the label when the round ends.",
    inputSchema: { type: "object", properties: { repo: REPO_SCHEMA, number: NUMBER_SCHEMA }, required: ["repo", "number"], additionalProperties: false },
    annotations: { ...WRITE, idempotentHint: true },
  },
] as const;

/** Labels that mark an issue as the factory's (ARCHITECTURE §3). */
const FACTORY_ISSUE_LABELS = new Set(["factory:plan", "factory:planned", "factory:build", "factory:building", "factory:in-review", "factory:blocked", "factory:failed"]);

export class WriteRefused extends Error {
  override name = "WriteRefused";
  constructor(
    readonly reason: string,
    readonly userText: string,
  ) {
    super(reason);
  }
}

const PauseMirror = z.strictObject({ paused: z.boolean() });

/** The pause mirror says writes may go ahead. Anything but a readable `{ "paused": false }` refuses (§7). */
export async function assertNotPaused(ctx: Ctx): Promise<void> {
  const url = ctx.cfg.pauseMirrorUrl;
  if (!url) throw new WriteRefused("pause_unknown", "Writes are off: the pause mirror isn't configured, so the server can't tell whether the factory is paused.");
  let paused: boolean;
  try {
    const resp = await ctx.deps.fetch(url, { method: "GET", redirect: "manual", cache: "no-store", headers: { accept: "application/json" } });
    if (!resp.ok) throw new Error("status");
    const body = await resp.text();
    if (body.length > 1024) throw new Error("size");
    paused = PauseMirror.parse(JSON.parse(body)).paused;
  } catch {
    throw new WriteRefused("pause_unreadable", "Writes are off: the pause mirror couldn't be read, so the factory is treated as paused.");
  }
  if (paused) throw new WriteRefused("paused", "The factory is paused. Nothing was changed.");
}

const NOT_A_PRODUCT = "That repo isn't a product: it isn't in the globalhost-owner App's installation, or it has no valid factory.yaml.";
const Installations = z.object({ installations: z.array(z.object({ id: z.number().int() })) });
const InstallationRepos = z.object({ total_count: z.number().int(), repositories: z.array(z.object({ full_name: z.string() })) });

/**
 * The repo is in the owner's globalhost-owner installation and has a valid factory.yaml. Reading factory.yaml
 * alone isn't enough: a user-to-server token can also read public repos the App isn't installed on, so the repo
 * must appear in the installation's repository list (user-to-server: only this App's installations).
 */
export async function assertProduct(gh: GitHubReader, repo: string): Promise<ProductInfo> {
  if (!(await isInstalled(gh, repo))) throw new WriteRefused("not_installed", NOT_A_PRODUCT);
  const yaml = await gh.getText(`/repos/${repo}/contents/factory.yaml`, 64 * 1024);
  const info = yaml === undefined ? undefined : readFactoryYaml(yaml);
  if (!info) throw new WriteRefused("not_a_product", NOT_A_PRODUCT);
  return info;
}

/** Whether the repo is in the owner's globalhost-owner installation repository list (user-to-server: this App's only). */
export async function isInstalled(gh: GitHubReader, repo: string): Promise<boolean> {
  const want = repo.toLowerCase();
  let installed = false;
  const inst = await gh.get("/user/installations?per_page=100", Installations);
  search: for (const i of inst.installations.slice(0, 3)) {
    for (let page = 1; page <= 3; page++) {
      const batch = await gh.get(`/user/installations/${i.id}/repositories?per_page=100&page=${page}`, InstallationRepos);
      if (batch.repositories.some((r) => r.full_name.toLowerCase() === want)) {
        installed = true;
        break search;
      }
      if (batch.repositories.length < 100) break;
    }
  }
  return installed;
}

const ZWJ = String.fromCharCode(0x200d);

/**
 * Text the owner's GitHub account will post, made inert outward: no @mentions (users, teams, or `repo@sha`
 * commit references), no cross-repo `owner/repo#N` references, and no github.com issue, PR or commit URLs, any
 * of which would notify someone or backlink another repo as the owner. A zero-width joiner breaks each while
 * keeping it readable. Same-repo `#N` references stay live.
 */
export function defang(text: string): string {
  return text
    .replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWJ}`)
    .replace(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(?=\d)/g, `$1#${ZWJ}`)
    .replace(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(GH-)(?=\d)/gi, `$1$2${ZWJ}`)
    .replace(/github\.com(?=\/)/gi, `github${ZWJ}.com`);
}

const EventsSchema = z.array(
  z.object({ event: z.string(), actor: z.object({ id: z.number().int(), type: z.string() }).nullable(), label: z.object({ name: z.string() }).optional() }),
);

/**
 * plan/build only on an issue the factory may act on: opened by the owner (by id, type User) or by the factory's
 * bot, or carrying a factory label that an owner applied (read from the issue's events). A stranger's issue
 * can't be fed to the planner or builder through this server.
 */
async function assertPlannable(ctx: Ctx, gh: GitHubReader, repo: string, issue: z.infer<typeof IssueSchema>): Promise<void> {
  const u = issue.user;
  if (u && u.type === "User" && u.id === ctx.cfg.ownerId) return;
  if (u && u.type === "Bot" && u.login === ctx.cfg.botLogin) return;
  const current = new Set(labelNames(issue.labels).filter((l) => FACTORY_ISSUE_LABELS.has(l)));
  if (current.size > 0) {
    for (let page = 1; page <= 3; page++) {
      // Events that can't be read refuse, like missing ones.
      const events = await gh.get(`/repos/${repo}/issues/${issue.number}/events?per_page=100&page=${page}`, EventsSchema).catch((err: unknown) => {
        if (err instanceof TokenExpiredError) throw err;
        return [];
      });
      const ownerLabelled = events.some(
        (e) => e.event === "labeled" && e.label && current.has(e.label.name) && e.actor?.type === "User" && e.actor.id === ctx.cfg.ownerId,
      );
      if (ownerLabelled) return;
      if (events.length < 100) break;
    }
  }
  throw new WriteRefused("not_owner_issue", "That issue wasn't opened by the owner or the factory, and no owner has put it in the factory. Nothing was changed.");
}

const labelNames = (labels: z.infer<typeof IssueSchema>["labels"]) => labels.map((l) => (typeof l === "string" ? l : l.name));

async function openIssue(gh: GitHubReader, repo: string, number: number) {
  const issue = await gh.get(`/repos/${repo}/issues/${number}`, IssueSchema);
  if (issue.state !== "open") throw new WriteRefused("not_open", `${repo}#${number} isn't open.`);
  return issue;
}

/** An open PR from a same-repo factory/issue-<n> branch, opened by the factory's bot. */
async function factoryPr(gh: GitHubReader, repo: string, number: number, botLogin: string): Promise<z.infer<typeof PullSchema>> {
  const pr = await gh.get(`/repos/${repo}/pulls/${number}`, PullSchema);
  const factory = FACTORY_BRANCH.test(pr.head.ref) && pr.head.repo?.full_name === repo && pr.user?.type === "Bot" && pr.user.login === botLogin;
  if (!factory) throw new WriteRefused("not_factory", `${repo}#${number} isn't a factory PR.`);
  if (pr.state !== "open") throw new WriteRefused("not_open", `${repo}#${number} isn't open.`);
  return pr;
}

/** An open issue carrying a factory label, or an open PR from a same-repo factory/issue-<n> branch by the bot. */
async function assertFactoryItem(gh: GitHubReader, repo: string, number: number, botLogin: string): Promise<"issue" | "pr"> {
  const issue = await openIssue(gh, repo, number);
  if (issue.pull_request) {
    await factoryPr(gh, repo, number, botLogin);
    return "pr";
  }
  if (!labelNames(issue.labels).some((l) => FACTORY_ISSUE_LABELS.has(l))) {
    throw new WriteRefused("not_factory", `${repo}#${number} isn't a factory issue (it has no factory label).`);
  }
  return "issue";
}

export async function spendWrite(ctx: Ctx): Promise<void> {
  // One budget for every write tool, owner-wide. A Durable Object error throws, so this fails closed too.
  if (!(await ctx.state.rateLimit("writes:all", WRITES_PER_HOUR, 3600))) {
    throw new WriteRefused("rate_limited", `The write limit (${WRITES_PER_HOUR} an hour) is used up. Nothing was changed; try again later.`);
  }
}

export const Created = z.object({ number: z.number().int().positive() });
export const Ok = z.object({}).loose();
export const TAINT_NOTE = "Made through the MCP server, so the factory records it as tainted: whatever it leads to is shipped by the owner, never auto-merged.";

export async function runWrite(ctx: Ctx, gh: GitHubReader, tool: WriteTool, args: Record<string, unknown>): Promise<string> {
  const repo = args.repo as string;
  await assertProduct(gh, repo);
  switch (tool) {
    case "file_idea": {
      await spendWrite(ctx);
      const created = await gh.send("POST", `/repos/${repo}/issues`, { title: defang(args.title as string), body: defang((args.body as string | undefined) ?? "") }, Created);
      return `Opened issue ${repo}#${created.number} (https://github.com/${repo}/issues/${created.number}). No work starts until you ask for a plan. ${TAINT_NOTE}`;
    }
    case "plan":
    case "build": {
      const number = args.number as number;
      const issue = await openIssue(gh, repo, number);
      if (issue.pull_request) throw new WriteRefused("is_pr", `${repo}#${number} is a PR; ${tool} applies to issues.`);
      await assertPlannable(ctx, gh, repo, issue);
      const label = tool === "plan" ? "factory:plan" : "factory:build";
      await spendWrite(ctx);
      await gh.send("POST", `/repos/${repo}/issues/${number}/labels`, { labels: [label] }, z.array(Ok));
      return `Added ${label} to ${repo}#${number}. The ${tool === "plan" ? "planner" : "builder"} starts if the factory accepts it. ${TAINT_NOTE}`;
    }
    case "steer": {
      const number = args.number as number;
      // The trust gate never steers on a body holding a machine record (`<!-- globalhost:`), so posting one would
      // report success while no builder starts. Refuse it before the write, with the same definition.
      if (isMachineRecord(args.body as string)) {
        throw new WriteRefused("machine_record", "That steer contains a factory record marker (<!-- globalhost: ... -->), which the factory ignores, so it would never reach the builder. Nothing was changed; resend it without the marker.");
      }
      const kind = await assertFactoryItem(gh, repo, number, ctx.cfg.botLogin);
      await spendWrite(ctx);
      await gh.send("POST", `/repos/${repo}/issues/${number}/comments`, { body: defang(args.body as string) }, Ok);
      return `Commented on ${kind === "pr" ? "PR" : "issue"} ${repo}#${number}. ${TAINT_NOTE}`;
    }
    case "discard": {
      const number = args.number as number;
      const kind = await assertFactoryItem(gh, repo, number, ctx.cfg.botLogin);
      await spendWrite(ctx);
      await gh.send("PATCH", `/repos/${repo}/issues/${number}`, kind === "pr" ? { state: "closed" } : { state: "closed", state_reason: "not_planned" }, Ok);
      return `Closed ${kind === "pr" ? "PR" : "issue"} ${repo}#${number}. It can be reopened on GitHub.`;
    }
    case "fix_review": {
      // ADR-0027 §3: the dispatcher checks all of this again with its own reads (and the review's archived record);
      // refusing here saves the owner a label that would only come back off with a refusal comment.
      const number = args.number as number;
      const issue = await openIssue(gh, repo, number);
      if (!issue.pull_request) throw new WriteRefused("not_pr", `${repo}#${number} is an issue; fix_review applies to factory PRs.`);
      const pr = await factoryPr(gh, repo, number, ctx.cfg.botLogin);
      if (labelNames(issue.labels).includes("factory:fix-review")) {
        throw new WriteRefused("already_fixing", `${repo}#${number} already has factory:fix-review. Nothing was changed; if no fix round started, remove the label on GitHub and try again.`);
      }
      const reviews = await gh.get(`/repos/${repo}/pulls/${number}/reviews?per_page=100`, z.array(ReviewSchema));
      const review = latestReview(reviews, ctx.cfg.botLogin);
      if (!review) throw new WriteRefused("no_review", `${repo}#${number} has no factory review yet, so there are no findings to fix. Nothing was changed.`);
      if (review.sha !== pr.head.sha) {
        throw new WriteRefused(
          "review_stale",
          `The factory hasn't reviewed the current head of ${repo}#${number} yet; its last review is of an older commit. Nothing was changed; try again once the new review is posted.`,
        );
      }
      if (review.verdict === "pass" && !review.escalations) {
        throw new WriteRefused("review_passed", `The factory's review of ${repo}#${number} passed, so there's nothing to fix. Nothing was changed; steer it to ask for a change.`);
      }
      await spendWrite(ctx);
      await gh.send("POST", `/repos/${repo}/issues/${number}/labels`, { labels: ["factory:fix-review"] }, z.array(Ok));
      return `Added factory:fix-review to PR ${repo}#${number}. The builder makes one round on the review's findings if the factory accepts it, and the label comes off when that ends. ${TAINT_NOTE}`;
    }
  }
}
