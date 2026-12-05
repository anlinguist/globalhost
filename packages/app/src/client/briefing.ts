// Briefings (ADR-0024, amendment 2026-12-04 "Briefings"): opening an inbox item opens a conversation in which Ghost
// briefs the owner, with a few buttons under it. This file is the trusted half, computed from the item's structured
// state only (model.ts), never from model output or from any free text on the item:
//   - briefActions: the 1–3 buttons an item offers, plus "Open preview" for a factory PR with a hosted preview. The backend lets Ghost *recommend* one of exactly these
//     (`suggest_action`); it can't add one, rename one or press one.
//   - fallbackBrief: the plain summary shown instead of Ghost's briefing when Ghost can't brief (today's budget is spent,
//     chat is off, or the backend didn't answer). Same buttons.
// No DOM here, so it is tested directly.
import { derive, itemActions, itemSituation, type ActionId, type Item, type Text } from "./model.js";

/** The buttons a briefing can offer: the item's own actions, plus "open its pull request" for an issue already built. */
// No Steer: under a briefing the chat itself is the steer (the owner replies, Ghost proposes `steer`). Details keeps it.
export const BRIEF_ACTIONS = ["plan", "build", "rebuild", "fix_review", "ship", "share", "open_pr", "open_preview"] as const;
export type BriefActionId = (typeof BRIEF_ACTIONS)[number];

export const isBriefAction = (v: unknown): v is BriefActionId => typeof v === "string" && (BRIEF_ACTIONS as readonly string[]).includes(v);

/** After the state's primary action, the rest in this order. Discard and ending shares stay in Details. */
const ORDER: readonly BriefActionId[] = ["ship", "fix_review", "build", "rebuild", "plan", "share"];
const MAX = 3;

/** The zone every preview host lives in (ARCHITECTURE: `<product>-<part>-pr-<n>.globalhost.ai`). */
export const PREVIEW_ZONE = "globalhost.ai";
const PREVIEW_LABEL = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-pr-([1-9][0-9]{0,9})$/;

/**
 * The PR's preview URL, or null. The server builds `previews` from the product's factory.yaml and the PR number
 * (packages/mcp factory.ts previewLinks); this accepts one only if it is exactly `https://<label>.globalhost.ai/`, with
 * a label of the preview host pattern naming this PR, no credentials, port, path, query or fragment, and rebuilds it
 * from those parts. Only an open factory PR has one. Text on the item never reaches it.
 */
export function previewUrl(item: Item): string | null {
  const pr = item.pr;
  if (item.kind !== "pr" || !pr || !pr.factoryBranch || item.author !== "bot" || pr.merged || item.state !== "open") return null;
  for (const raw of pr.previews) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash || u.pathname !== "/") continue;
    const host = u.hostname;
    if (!host.endsWith(`.${PREVIEW_ZONE}`)) continue;
    const label = host.slice(0, -PREVIEW_ZONE.length - 1);
    const m = label.length <= 63 && !label.includes("--") ? PREVIEW_LABEL.exec(label) : null;
    if (!m || Number(m[1]) !== item.number) continue;
    return `https://${label}.${PREVIEW_ZONE}/`;
  }
  return null;
}

/**
 * The buttons under an item's briefing, most useful first (the state's primary action leads). At most three, then
 * "Open preview" when the PR has one (it changes nothing, so it doesn't take an action's place). An issue whose
 * factory PR is open offers only the way to that PR, since that's where the work is.
 */
export function briefActions(item: Item): BriefActionId[] {
  const s = itemSituation(item);
  if (s.state !== "open") return [];
  if (item.kind === "issue" && item.factoryPr !== null) return ["open_pr"];
  const { primary, others } = itemActions(item);
  const pool = new Set<ActionId>(others);
  // Ship is offered here only when the review of the head passed outright (Details still offers it otherwise).
  const rv = item.pr?.review;
  if (!(rv && rv.onHead && rv.verdict === "pass" && !rv.escalations)) pool.delete("ship");
  const lead = primary && isBriefAction(primary) ? primary : null;
  const rest = ORDER.filter((a) => a !== lead && pool.has(a as ActionId));
  const actions = [...(lead ? [lead] : []), ...rest].slice(0, MAX);
  return previewUrl(item) ? [...actions, "open_preview"] : actions;
}

/** A button's words. `open_pr` names the PR (a number the parser checked). */
export function briefActionLabel(id: BriefActionId, item: Pick<Item, "kind" | "factoryPr">): string {
  switch (id) {
    case "plan":
      return "Ask for a plan";
    case "build":
      return "Approve plan and build";
    case "rebuild":
      return "Build again";
    case "fix_review":
      return "Fix the review";
    case "ship":
      return "Ship…";
    case "share":
      return "Share preview…";
    case "open_pr":
      return item.factoryPr !== null ? `Open pull request #${item.factoryPr}` : "Open the pull request";
    case "open_preview":
      return "Open preview";
  }
}

// ---- the fallback: a plain summary from state -------------------------------------------------------------------------

interface Words {
  blocked: string;
  next: string;
}

const WORKING: Words = { blocked: "Nothing is blocked: the factory is working on it.", next: "There's nothing for you to do right now." };

/** Per rule (model.ts STATE_RULES): where it's stuck, and what to do. Plain words; never a label name. */
const RULE_WORDS: Record<string, Words> = {
  merged: { blocked: "It has shipped.", next: "Nothing left to do." },
  closed: { blocked: "It's closed.", next: "Nothing left to do." },
  unknown: { blocked: "I couldn't read where it stands.", next: "Look in Details." },
  "issue-has-pr": { blocked: "The plan was built, and the work is on its pull request now.", next: "Open the pull request to see where it stands." },
  blocked: { blocked: "The factory stopped to ask you something, and waits for your reply.", next: "Read the question in Details, then answer it here." },
  fixing: { blocked: "Nothing is blocked: the builder is working through the review.", next: WORKING.next },
  shipping: { blocked: "Nothing is blocked: it's on its way out.", next: WORKING.next },
  escalated: { blocked: "That is a call only you can make, so it waits for you.", next: "Read the review in Details, then ask for a fix round, or reply here to steer the builder." },
  "needs-approval": { blocked: "It needs your approval before it can ship.", next: "Read the review in Details, then decide." },
  "pr-failed": { blocked: "The last run failed, so nothing is moving.", next: "Look at what failed in Details, then reply here to steer the builder." },
  "issue-failed": { blocked: "The last run failed, so nothing is moving.", next: "Try again when you're ready." },
  changes: { blocked: "It won't ship until the review's changes are made.", next: "Ask for a fix round, or reply here to steer the builder." },
  conflict: { blocked: "The review passed, but it can't ship: its branch needs updating because it conflicts with the main branch.", next: "Reply here to have the builder update the branch and resolve the conflict." },
  "review-passed": { blocked: "The review passed.", next: "Open it to see whether its checks let it ship." },
  "checks-failing": { blocked: "The review passed, but it can't ship while a check it needs is failing.", next: "Look at the failing check in Details, or reply here to have the builder fix it." },
  "checks-running": { blocked: "The review passed; it can ship once its checks finish.", next: "Nothing to do until they do." },
  "checks-unknown": { blocked: "The review passed, but I couldn't confirm its checks, so I'm not offering to ship it yet.", next: "Look in Details." },
  ready: { blocked: "Nothing blocks it but your ship.", next: "Ship it when you're ready; you confirm with your passkey." },
  draft: { blocked: "It's still a draft.", next: WORKING.next },
  "not-checked": { blocked: "I couldn't read its review.", next: "Look in Details." },
  "pr-building": WORKING,
  "re-reviewing": { blocked: "Nothing is blocked: the review is running again on the newest commit.", next: WORKING.next },
  pr: { blocked: "Nothing is blocked: it's waiting for its review.", next: WORKING.next },
  "issue-shipped": { blocked: "Nothing: its pull request merged. The factory closes the issue once the deploy is live.", next: "Nothing to do. If the deploy fails, the issue's release comment says so." },
  "issue-pr-closed": { blocked: "Its pull request was closed without shipping.", next: "Build it again if you still want it." },
  "issue-in-review": { blocked: "Nothing is blocked: it's in review.", next: WORKING.next },
  "issue-building": WORKING,
  "plan-ready": { blocked: "It waits for you to approve the plan.", next: "Read the plan in Details, then approve it to start the build, or reply here to revise it." },
  planning: { blocked: "Nothing is blocked: the planner is writing a plan.", next: WORKING.next },
  demoted: { blocked: "The factory lowered its autonomy here, so it waits for you.", next: "Have a look in Details." },
  "factory-issue": WORKING,
  "new-issue": { blocked: "Nothing has started on it.", next: "Ask for a plan when you want the factory to pick it up." },
};

/** What has happened, from the PR's review and checks or the issue's plan. */
function happened(item: Item): string[] {
  const out: string[] = [];
  const pr = item.pr;
  if (pr) {
    const rv = pr.review;
    if (!rv) out.push("It hasn't been reviewed yet.");
    else if (!rv.onHead) out.push("There are new commits since the last review.");
    else if (rv.verdict === "escalate" || rv.escalations) out.push("The factory's review of the newest commit escalated something to you.");
    else if (rv.verdict === "changes") out.push("The factory's review of the newest commit asked for changes.");
    else out.push("The factory's review of the newest commit passed.");
    const ci = pr.ci;
    const gate = pr.shipGate;
    if (gate && gate.state !== "unknown") {
      // Ship's own evaluation: only what it lists blocks; report-only checks aren't in it.
      const failing = checkNames(gate.failing);
      const pending = checkNames(gate.pending);
      if (gate.state === "failure") out.push(failing.count === 1 ? `A check it needs to ship is failing${failing.named}.` : `${failing.count || "Some"} checks it needs to ship are failing${failing.named}.`);
      else if (gate.state === "pending") out.push(`Checks are still running${pending.named}.`);
      else if (gate.state === "none") out.push("No checks have reported on the newest commit yet.");
      else out.push(ci.notes > 0 ? "Checks pass; a report-only check left a note, which doesn't block shipping." : "Checks pass.");
    } else if (ci.failing > 0) out.push(`${ci.failing} ${ci.failing === 1 ? "check is" : "checks are"} failing.`);
    else if (ci.pending > 0) out.push("Checks are still running.");
    else if (ci.total > 0) out.push(ci.notes > 0 ? "Checks pass; a report-only check left a note." : "Checks pass.");
    if (pr.conflict) out.push("It has a merge conflict.");
    if (pr.ci.gate === "refused") out.push("The ship gate refused it; its reason is in Details.");
  } else if (item.plan && item.state === "open") out.push("The planner has written a plan.");
  return out;
}

/** A plain check name: what a workflow's job or a status context looks like, nothing that reads as a sentence or markup. */
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._/()-]{0,59}$/;

/**
 * The check names ship lists (untrusted workflow text, one per line), quoted for the summary: at most three, and only
 * when every line is a plain check name, so a hostile name can't put words in the summary. Otherwise just a count.
 */
function checkNames(t: Text | null): { count: number; named: string } {
  const lines = t ? t.text.split("\n").filter((l) => l !== "") : [];
  if (lines.length === 0 || lines.length > 3 || !lines.every((l) => CHECK_NAME.test(l))) return { count: lines.length, named: "" };
  return { count: lines.length, named: `: ${lines.map((l) => `“${l}”`).join(", ")}` };
}

/** The plain summary shown when Ghost can't brief: what happened, where it's stuck, what to do. 3–6 sentences. */
export function fallbackBrief(item: Item): string {
  const d = derive(itemSituation(item));
  const words = RULE_WORDS[d.rule] ?? WORKING;
  const lines = [...happened(item), words.blocked, words.next];
  return lines.slice(-6).join(" ");
}

/** Why the summary stands in for Ghost's briefing. */
export const FALLBACK_REASON: Record<string, string> = {
  daily_cap: "Ghost has used today's budget, so this is a plain summary of the item's state.",
  session_cap: "This chat has used its budget, so this is a plain summary of the item's state.",
  budget_unreadable: "Ghost couldn't check today's spending, so this is a plain summary of the item's state.",
  off: "Chat is off, so this is a plain summary of the item's state.",
  not_connected: "Ghost isn't connected to the factory, so this is a plain summary of the item's state.",
};
export const FALLBACK_DEFAULT = "Ghost couldn't brief you just now, so this is a plain summary of the item's state.";
