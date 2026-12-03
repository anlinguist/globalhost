// Push notifications to the owner's phone (ADR-0031): what a factory workflow may ask the MCP Worker to send, and the
// fixed text each request becomes. Shared by the sender (packages/dispatch) and the Worker (packages/mcp), so the two
// agree on the kinds and the wire shape.
//
// A request carries a kind, an issue or PR number, and for a review its verdict, all from closed sets. It never
// carries text: the Worker builds every word of a notification from these templates, the product name from its own
// config, and links it builds itself to github.com. So nothing an agent, a commenter or a PR author wrote can reach
// the owner's lock screen.
import { z } from "zod";
import { VERDICTS, type Verdict } from "./review.js";

/** The GitHub OIDC audience a workflow asks for when it calls the Worker's /notify. Never the token broker's. */
export const NOTIFY_AUDIENCE = "globalhost-notify";

export const NOTIFY_KINDS = [
  "plan_ready",
  "blocked",
  "pr_opened",
  "pr_updated",
  "review_posted",
  "run_failed",
  "deployed",
  "deploy_failed",
] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

/** factory.yaml `notifications` tiers (FACTORY-YAML §3.10). */
export type NotifyTier = "blocking" | "previews" | "routine";

/**
 * The factory workflows that may send, and what each may send (ADR-0031 §3). A token from any other workflow file is
 * refused, and a workflow can only send its own kinds, so a misbehaving release job can't announce a plan.
 * `environment: null` means the job runs outside any GitHub environment (the OIDC token has no `environment` claim).
 */
export const NOTIFY_WORKFLOWS: Readonly<Record<string, { environment: string | null; events: readonly string[]; kinds: readonly NotifyKind[] }>> = {
  "globalhost.yml": { environment: "globalhost", events: ["issues", "issue_comment", "pull_request_target"], kinds: ["plan_ready", "blocked", "pr_opened", "pr_updated", "run_failed"] },
  "globalhost-review.yml": { environment: "globalhost-review", events: ["workflow_run", "pull_request_target"], kinds: ["review_posted"] },
  "globalhost-release.yml": { environment: null, events: ["push"], kinds: ["deployed", "deploy_failed"] },
};

/** The body of POST /notify. Strict: an unknown field (text, a URL, a title) is refused, not ignored. */
export const NotifyRequestSchema = z
  .strictObject({
    v: z.literal(1),
    kind: z.enum(NOTIFY_KINDS),
    number: z.number().int().min(1).max(999_999_999),
    verdict: z.enum(VERDICTS).optional(),
  })
  .refine((r) => (r.kind === "review_posted") === (r.verdict !== undefined), "verdict is required for review_posted and allowed only there");
export type NotifyRequest = z.infer<typeof NotifyRequestSchema>;

/** Which factory.yaml tier a request falls in: the sender skips it when that tier is `none`. */
export function notifyTier(req: Pick<NotifyRequest, "kind" | "verdict">): NotifyTier {
  switch (req.kind) {
    case "pr_opened":
    case "pr_updated":
      return "previews";
    case "deployed":
      return "routine";
    case "review_posted":
      return req.verdict === "escalate" ? "blocking" : "routine";
    default:
      return "blocking";
  }
}

export interface Notification {
  title: string;
  body: string;
  /** Always https://github.com/<repo>/(issues|pull)/<n>. */
  url: string;
  /**
   * Replaces an earlier notification of the same kind (and, for a review, the same verdict) about the same item on the
   * device. Kinds never share a tag, so a routine message can't silently replace a blocking one.
   */
  tag: string;
  /** Web Push `Urgency`: high for things waiting on the owner. */
  urgency: "high" | "normal";
}

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

const REVIEW_TEXT: Record<Verdict, string> = {
  pass: "The reviewer passed PR #{n}.",
  changes: "The reviewer asked for changes on PR #{n}.",
  escalate: "The reviewer escalated PR #{n} to you.",
};

const TEMPLATES: Record<NotifyKind, { title: string; body: string; path: "issues" | "pull" }> = {
  plan_ready: { title: "Plan ready", body: "The planner posted a plan on issue #{n}. Apply factory:build, or reply to revise it.", path: "issues" },
  blocked: { title: "Question for you", body: "The agent stopped with questions on #{n}. Answer them in a comment.", path: "issues" },
  pr_opened: { title: "PR opened", body: "The builder opened PR #{n}. Its preview is building.", path: "pull" },
  pr_updated: { title: "PR updated", body: "The builder pushed new commits to PR #{n}. A new preview is building.", path: "pull" },
  review_posted: { title: "Review posted", body: "", path: "pull" },
  run_failed: { title: "Run failed", body: "A factory run on #{n} failed. The details are on GitHub.", path: "issues" },
  deployed: { title: "Deployed", body: "PR #{n} is live in prod.", path: "pull" },
  deploy_failed: { title: "Deploy not confirmed", body: "The release of PR #{n} wasn't confirmed live. See the comment on the PR.", path: "pull" },
};

/**
 * The notification for a request about `repo` (lowercase `owner/name`, from the Worker's config, never from the
 * request). Every string is a template filled with the repo's name and the number.
 */
export function notificationFor(repo: string, req: NotifyRequest): Notification {
  if (!REPO.test(repo)) throw new Error("not a repository name");
  const parsed = NotifyRequestSchema.parse(req);
  const t = TEMPLATES[parsed.kind];
  const n = String(parsed.number);
  const body = (parsed.kind === "review_posted" ? REVIEW_TEXT[parsed.verdict!] : t.body).replace("{n}", n);
  const name = repo.split("/")[1]!;
  return {
    title: `${t.title} · ${name} #${n}`,
    body,
    url: `https://github.com/${repo}/${t.path}/${n}`,
    tag: `${repo}#${n}:${parsed.kind}${parsed.kind === "review_posted" ? `:${parsed.verdict!}` : ""}`,
    urgency: notifyTier(parsed) === "blocking" ? "high" : "normal",
  };
}
