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

type Checks = "ok" | "pending" | "failing" | "unknown";
const CHECKS_OF: Record<string, Checks> = { success: "ok", pending: "pending", failure: "failing", none: "unknown", unknown: "unknown" };

/** `pr.shipGate.state` (ship's own check evaluation): absent reads as unknown (no Ship); malformed is undefined (nothing). */
function checksOf(v: unknown): Checks | undefined {
  if (v === null || v === undefined) return "unknown";
  const g = obj(v);
  return g && typeof g.state === "string" && Object.hasOwn(CHECKS_OF, g.state) ? CHECKS_OF[g.state] : undefined;
}

const PREVIEW_ZONE = "globalhost.ai";
const PREVIEW_LABEL = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-pr-([1-9][0-9]{0,9})$/;

/** Whether one of `previews` is exactly `https://<product>-<part>-pr-<number>.globalhost.ai/` (the app's previewUrl). */
function hasPreview(previews: unknown, number: unknown): boolean {
  if (!Array.isArray(previews) || typeof number !== "number") return false;
  return previews.some((raw) => {
    if (typeof raw !== "string") return false;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return false;
    }
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash || u.pathname !== "/") return false;
    if (!u.hostname.endsWith(`.${PREVIEW_ZONE}`)) return false;
    const label = u.hostname.slice(0, -PREVIEW_ZONE.length - 1);
    const m = label.length <= 63 && !label.includes("--") ? PREVIEW_LABEL.exec(label) : null;
    return !!m && Number(m[1]) === number;
  });
}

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
  // Its factory PR merged: shipped, waiting on the deploy; nothing to rebuild.
  const prMerged = kind === "issue" && typeof s.factoryPrMerged === "number" && has("factory:in-review");
  const draft = pr?.draft === true;
  const review = pr ? reviewOf(pr.review) : null;
  if (review === undefined) return [];
  const onHead = review && review.onHead ? review : null;
  const escalated = !!onHead && (onHead.verdict === "escalate" || onHead.escalations);
  const shippable = !!onHead && onHead.verdict !== "escalate" && !onHead.escalations && (!draft || factoryPr);
  const checks = pr ? checksOf(pr.shipGate) : undefined;
  if (pr && checks === undefined) return [];
  // Ship only when ship's own check evaluation passes (the app's shipOk).
  const conflict = !!pr && (pr.conflict === true || pr.mergeable === false);
  const shipOk = shippable && !conflict && checks === "ok";

  // The state's primary action: STATE_RULES in order, first match (the rules that can't match an open item are left out).
  // Steer is never a briefing button (the chat is the steer), so a state whose primary is Steer leads with nothing.
  const primaryOf = (): BriefAction | null => {
    if (has("factory:blocked")) return null;
    if (isPr && has("factory:fix-review")) return null;
    if (isPr && has("factory:ship")) return null;
    if (isPr && escalated) return "fix_review";
    if (has("needs:owner-approval")) return !isPr ? null : onHead?.verdict === "changes" ? "fix_review" : shipOk ? "ship" : null;
    if (isPr && has("factory:failed")) return null;
    if (!isPr && has("factory:failed")) return has("factory:planned") ? "rebuild" : "plan";
    if (isPr && onHead?.verdict === "changes") return "fix_review";
    // conflict and checks-failing (Steer), checks-running and checks-unknown lead with nothing; ready leads with Ship.
    if (isPr && shippable) return shipOk ? "ship" : null;
    if (isPr) return null;
    if (has("factory:in-review") && prChecked && !prMerged) return "rebuild";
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
    if (primary !== "ship" && shipOk && !has("factory:ship")) others.add("ship");
    if (Array.isArray(pr!.previews) && pr!.previews.length > 0) others.add("share");
  }
  // In a briefing, Ship is offered only when the review of the head passed outright.
  if (!(onHead && onHead.verdict === "pass" && !onHead.escalations)) others.delete("ship");
  const rest = ORDER.filter((a) => a !== primary && others.has(a));
  const actions = [...(primary ? [primary] : []), ...rest].slice(0, 3);
  // Open preview after the rest: it changes nothing, so it doesn't take an action's place (MAX_OFFERED is 3 + 1).
  return isPr && !merged && hasPreview(pr!.previews, s.number) ? [...actions, "open_preview"] : actions;
}
