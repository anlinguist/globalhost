// Reading what the factory already writes on GitHub: its labels, its hidden run and review markers, and the
// product's factory.yaml. Formats mirror packages/dispatch (publish.ts, github.ts, review-post.ts); the tests
// render real dispatch output and parse it here, so a format change there fails here.
import { parseFactoryYaml } from "@globalhost/core";
import { z } from "zod";
import type { Comment, Review } from "./github.js";

/** The labels the publisher, guardrails and owner use (ARCHITECTURE §3, packages/dispatch/src/publish.ts). */
export const LABELS = {
  planned: "factory:planned",
  inReview: "factory:in-review",
  blocked: "factory:blocked",
  failed: "factory:failed",
  needsApproval: "needs:owner-approval",
} as const;

/** What needs the owner, in the order the inbox shows it. */
export const INBOX_KINDS = [
  { label: LABELS.needsApproval, kind: "needs owner approval (a guardrail tripped or the merge policy escalated)" },
  { label: LABELS.blocked, kind: "blocked: the agent asked a question" },
  { label: LABELS.planned, kind: "plan awaiting approval (apply factory:build to build it)" },
  { label: LABELS.failed, kind: "run failed or hit its cap" },
] as const;

export const FACTORY_BRANCH = /^factory\/issue-([1-9][0-9]{0,9})$/;

// ---- run markers (packages/dispatch/src/github.ts) ---------------------------------------------------------

const RUN_MARKER = /<!-- globalhost:run (\{[^\n]{1,500}\}) -->/;
const RunMarkerSchema = z.object({
  role: z.enum(["planner", "builder"]),
  session: z.string(),
  run: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  costUsd: z.number().nonnegative().max(100_000),
});
export type RunMarker = z.infer<typeof RunMarkerSchema>;

/** The newest run marker on a comment by the factory's bot user. Markers in anyone else's comment are ignored. */
export function latestRunMarker(comments: readonly Comment[], botLogin: string): (RunMarker & { at: string }) | undefined {
  for (const c of [...comments].reverse()) {
    if (c.user?.type !== "Bot" || c.user.login !== botLogin || !c.body) continue;
    const m = RUN_MARKER.exec(c.body);
    if (!m) continue;
    try {
      const parsed = RunMarkerSchema.safeParse(JSON.parse(m[1]!));
      if (parsed.success) return { ...parsed.data, at: c.created_at };
    } catch {
      continue;
    }
  }
  return undefined;
}

// ---- review markers (packages/dispatch/src/review-post.ts) -------------------------------------------------

const REVIEW_MARKER = /^<!-- globalhost:review (\{"sha":"[0-9a-f]{40}","run":"[A-Za-z0-9_.-]{1,100}"\}) -->\n/;
const VERDICT_LINE = /^\*\*globalhost review \(shadow\)\*\* of `[0-9a-f]{12}`: \*\*(pass|changes|escalate)\*\*$/m;

export interface ReviewVerdict {
  sha: string;
  verdict: "pass" | "changes" | "escalate";
  escalations: boolean;
  /** The review's text, as the bot posted it: show it only as untrusted (it can quote the diff). */
  body: string;
}

/** The newest factory review (by the bot, with a valid marker and verdict line). Verdicts are a closed set. */
export function latestReview(reviews: readonly Review[], botLogin: string): ReviewVerdict | undefined {
  for (const r of [...reviews].reverse()) {
    if (r.user?.type !== "Bot" || r.user.login !== botLogin || !r.body) continue;
    const m = REVIEW_MARKER.exec(r.body);
    if (!m) continue;
    const v = VERDICT_LINE.exec(r.body);
    if (!v) continue;
    try {
      const marker = z.object({ sha: z.string() }).parse(JSON.parse(m[1]!));
      return { sha: marker.sha, verdict: v[1] as ReviewVerdict["verdict"], escalations: r.body.includes("\n**Needs the owner:**\n"), body: r.body };
    } catch {
      continue;
    }
  }
  return undefined;
}

// ---- factory.yaml ------------------------------------------------------------------------------------------

/** Profiles whose preview is a hosted URL on `*.globalhost.ai` (ARCHITECTURE §2.6, PROFILES.md). */
const HOSTED_PREVIEW_PROFILES = new Set(["web-app", "service"]);
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PART = /^[a-z][a-z0-9]{0,19}$/;

const LooseFactory = z.object({
  product: z.string().regex(SLUG).max(40),
  // A multi-repo project (factory.yaml `project`): the repos that share one are one project in the app. Anything else
  // there reads as none.
  project: z.unknown().optional(),
  parts: z.record(
    z.string().regex(PART),
    z.object({ profile: z.string().max(60), preview: z.object({ enabled: z.boolean().optional() }).loose().optional() }).loose(),
  ),
});

export interface ProductInfo {
  product: string;
  project: string | null;
  parts: Array<{ name: string; profile: string; hostedPreview: boolean }>;
}

/** The product name and parts from factory.yaml text, or undefined if it doesn't parse. Hostile input is fine. */
export function readFactoryYaml(text: string): ProductInfo | undefined {
  const parsed = parseFactoryYaml(text);
  if (!parsed.ok) return undefined;
  const loose = LooseFactory.safeParse(parsed.value);
  if (!loose.success) return undefined;
  return {
    product: loose.data.product,
    project: typeof loose.data.project === "string" && loose.data.project.length <= 40 && SLUG.test(loose.data.project) ? loose.data.project : null,
    parts: Object.entries(loose.data.parts).map(([name, p]) => ({
      name,
      profile: p.profile,
      hostedPreview: HOSTED_PREVIEW_PROFILES.has(p.profile) && p.preview?.enabled !== false,
    })),
  };
}

/** Preview hosts the router serves for a PR: `<product>-<part>-pr-<n>.globalhost.ai` (packages/preview-router). */
export function previewLinks(info: ProductInfo, pr: number): string[] {
  return info.parts
    .filter((p) => p.hostedPreview)
    .map((p) => `${info.product}-${p.name}-pr-${pr}`)
    .filter((label) => label.length <= 63 && !label.includes("--"))
    .map((label) => `https://${label}.globalhost.ai`);
}
