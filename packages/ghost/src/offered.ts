/**
 * The buttons a briefing offers, derived by the backend from the `item` structured copy it reads itself (ADR-0024,
 * "Briefings"). The client's list is never trusted for this: `suggest_action` is checked, and the briefing cached,
 * against this set.
 *
 * It mirrors the app's `briefActions` (packages/app `src/client/briefing.ts` over `STATE_RULES` in `model.ts`), which
 * draws the buttons. The two can't share a module (the app's client is plain browser ESM with no bundler, and the two
 * packages can't depend on each other), so a contract test in packages/app (`test/briefing.test.ts`) runs every state
 * fixture through both and requires the same answer. Anything malformed here offers nothing (fail closed: Ghost then
 * can't recommend a button, and the app's own buttons are unaffected).
 */
import type { BriefAction } from "./briefing.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const LABEL = /^(?:factory|needs|approved):[a-z0-9-]{1,40}$/;
const labelsOf = (v: unknown): string[] | null => (Array.isArray(v) && v.every((l) => typeof l === "string" && LABEL.test(l)) ? (v as string[]) : null);

interface Review {
  verdict: "pass" | "changes" | "escalate";
  onHead: boolean;
  escalations: boolean;
}

function reviewOf(v: unknown): Review | null | undefined {
  if (v === null || v === undefined) return null;
  const r = obj(v);
  if (!r || !["pass", "changes", "escalate"].includes(r.verdict as string) || typeof r.onHead !== "boolean" || typeof r.escalations !== "boolean") return undefined;
  return { verdict: r.verdict as Review["verdict"], onHead: r.onHead, escalations: r.escalations };
}

const ORDER: readonly BriefAction[] = ["ship", "fix_review", "build", "rebuild", "plan", "share"];

export function offeredFor(structured: Obj | undefined): BriefAction[] {
  const s = obj(structured);
  if (!s) return [];
  const kind = s.kind;
  if (kind !== "pr" && kind !== "issue") return [];
  const own = labelsOf(s.labels);
  if (!own) return [];
  const pr = kind === "pr" ? obj(s.pr) : null;
  if (kind === "pr" && !pr) return [];
  const merged = pr?.merged === true;
  const state = merged ? "merged" : s.state;
  if (state !== "open") return [];
  // An issue whose factory PR is open: its work is on the PR.
  const factoryPrNo = kind === "issue" && typeof s.factoryPr === "number" ? s.factoryPr : null;
  if (kind === "issue" && factoryPrNo !== null) return ["open_pr"];
  const issueLabels = pr ? labelsOf(pr.issueLabels ?? []) : [];
  if (!issueLabels) return [];
  const labels = new Set([...own, ...issueLabels]);
  const has = (l: string) => labels.has(l);
  const isPr = kind === "pr";
  const factoryPr = !!pr && pr.factoryBranch === true && s.author === "bot";
  const prChecked = kind === "issue" && s.factoryPrChecked === true;
  const draft = pr?.draft === true;
  const review = pr ? reviewOf(pr.review) : null;
  if (review === undefined) return [];
  const onHead = review && review.onHead ? review : null;
  const escalated = !!onHead && (onHead.verdict === "escalate" || onHead.escalations);
  const shippable = !!onHead && onHead.verdict !== "escalate" && !onHead.escalations && (!draft || factoryPr);

  // The state's primary action: STATE_RULES in order, first match (the rules that can't match an open item are left out).
  // Steer is never a briefing button (the chat is the steer), so a state whose primary is Steer leads with nothing.
  const primaryOf = (): BriefAction | null => {
    if (has("factory:blocked")) return null;
    if (isPr && has("factory:fix-review")) return null;
    if (isPr && has("factory:ship")) return null;
    if (isPr && escalated) return "fix_review";
    if (has("needs:owner-approval")) return !isPr ? null : onHead?.verdict === "changes" ? "fix_review" : shippable ? "ship" : null;
    if (isPr && has("factory:failed")) return null;
    if (!isPr && has("factory:failed")) return has("factory:planned") ? "rebuild" : "plan";
    if (isPr && onHead?.verdict === "changes") return "fix_review";
    if (isPr && shippable) return "ship";
    if (isPr) return null;
    if (has("factory:in-review") && prChecked) return "rebuild";
    if (has("factory:in-review") || has("factory:building") || has("factory:build")) return null;
    if (has("factory:planned")) return "build";
    if ([...labels].some((l) => l.startsWith("factory:"))) return null;
    return "plan";
  };
  let primary = primaryOf();
  if (isPr && !factoryPr) primary = null;

  // The other actions (the app's itemActions), less steer, discard and ending shares.
  const others = new Set<BriefAction>();
  // An issue has no others here (its only other action is Steer).
  if (isPr) {
    if (!factoryPr) return [];
    if (primary !== "fix_review" && onHead && !has("factory:fix-review") && (onHead.verdict === "changes" || escalated)) others.add("fix_review");
    if (primary !== "ship" && shippable && !has("factory:ship")) others.add("ship");
    if (Array.isArray(pr!.previews) && pr!.previews.length > 0) others.add("share");
  }
  // In a briefing, Ship is offered only when the review of the head passed outright.
  if (!(onHead && onHead.verdict === "pass" && !onHead.escalations)) others.delete("ship");
  const rest = ORDER.filter((a) => a !== primary && others.has(a));
  return [...(primary ? [primary] : []), ...rest].slice(0, 3);
}
