// Trust gate (ARCHITECTURE §2.3 step 1, ONBOARDING §3): only an owner's label or comment starts work,
// and owners are matched by immutable user ID, never by login. Pure, so every case is unit-testable.

export const START_LABELS = { "factory:plan": "planner", "factory:build": "builder" } as const;
export type StartLabel = keyof typeof START_LABELS;
/** An owner's reply on an issue carrying one of these resumes the planner's session to revise its plan. */
export const REPLAN_LABELS = ["factory:planned", "factory:blocked"] as const;
/**
 * An owner's label on a factory PR: resume the builder for one round on the findings of the review posted for the
 * PR's current head, passed as structured fields only (ADR-0027). The dispatcher removes it once acted on or refused.
 */
export const FIX_REVIEW_LABEL = "factory:fix-review";

export type GateEvent =
  | { kind: "label"; label: string; senderId: number; issue: number; isPullRequest: boolean }
  /** A label applied to a pull request (pull_request_target), with the PR's head as the event reports it. */
  | {
      kind: "pr-label";
      label: string;
      sender: { id: number; type: string };
      pullRequest: { number: number; headRef: string; headRepoIsBase: boolean };
    }
  | {
      kind: "comment";
      senderId: number;
      senderType: string;
      /** For a comment on a PR: the PR number and its head branch. */
      pullRequest?: { number: number; headRef: string; headRepoIsBase: boolean };
      /** For a comment on an issue (not a PR): its number and current labels. */
      issue?: { number: number; labels: readonly string[] };
      body: string;
    };

export type GateDecision =
  | { action: "ignore"; reason: string }
  | { action: "start"; role: "planner" | "builder"; issue: number }
  | { action: "resume"; role: "builder"; issue: number; pullRequest: number; feedback: string }
  | { action: "resume"; role: "planner"; issue: number; feedback: string }
  | { action: "fix-review"; role: "builder"; issue: number; pullRequest: number };

/** A human owner: matched by immutable ID, and never a bot or App, even one whose ID got into the owner list. */
export const isOwnerActor = (actor: { id: number; type: string }, ownerIds: readonly number[]) => actor.type === "User" && ownerIds.includes(actor.id);

const FACTORY_BRANCH = /^factory\/issue-([1-9][0-9]{0,9})$/;
/**
 * A machine record: an HTML comment opening with `globalhost:` (`<!-- globalhost:share … -->`, `…:ship`, `…:run`). The
 * MCP server posts these as the owner, so the sender check can't tell them from a steer. They also carry
 * `[no-factory]`; this is defence in depth if a footer is ever dropped. Case and spacing inside the opener are
 * tolerated; `globalhost:` in prose, or any other HTML comment, still steers.
 */
const MACHINE_RECORD = /<!--\s*globalhost:/i;
/** True when a comment body holds a machine record, which the gate never treats as a steer. Writers share this. */
export const isMachineRecord = (body: string): boolean => MACHINE_RECORD.test(body);

/** The owner opted out of steering: an empty comment, a quote reply (`>`), or a `[no-factory]` marker (PLAN P1-07). */
const optsOutOfSteering = (text: string): boolean => text === "" || text.startsWith(">") || text.toLowerCase().includes("[no-factory]");

/**
 * Whether a comment's text steers the factory: it doesn't opt out (empty, a quote reply, `[no-factory]`) and isn't a
 * machine record. The same rule decides which owner comments resume the builder and which the reviewer reads as spec
 * (ADR-0027).
 */
export function isSteeringText(body: string | null | undefined): boolean {
  const text = (body ?? "").trim();
  return !optsOutOfSteering(text) && !isMachineRecord(text);
}

/**
 * The owner's steering comments, in the order given: by an owner ID and of type User (never the factory bot, an App
 * or a non-owner, even a bot whose ID got into the owner list), with steering text by isSteeringText (so never a
 * machine record the MCP server posted as the owner).
 */
export function ownerSteeringComments<C extends { user: { id: number; type: string }; body: string | null }>(
  comments: readonly C[],
  ownerIds: readonly number[],
): C[] {
  return comments.filter((c) => isOwnerActor(c.user, ownerIds) && isSteeringText(c.body));
}

export function gate(event: GateEvent, ownerIds: readonly number[]): GateDecision {
  if (event.kind === "pr-label") {
    if (event.label !== FIX_REVIEW_LABEL) return { action: "ignore", reason: "not a factory PR label" };
    if (!isOwnerActor(event.sender, ownerIds)) return { action: "ignore", reason: "label applied by a non-owner" };
    const branch = FACTORY_BRANCH.exec(event.pullRequest.headRef);
    if (!branch || !event.pullRequest.headRepoIsBase) return { action: "ignore", reason: "PR is not a factory branch" };
    return { action: "fix-review", role: "builder", issue: Number(branch[1]), pullRequest: event.pullRequest.number };
  }

  const owner = ownerIds.includes(event.senderId);
  if (event.kind === "label") {
    if (!Object.hasOwn(START_LABELS, event.label)) return { action: "ignore", reason: "not a factory start label" };
    if (event.isPullRequest) return { action: "ignore", reason: "start labels apply to issues, not PRs" };
    if (!owner) return { action: "ignore", reason: "label applied by a non-owner" };
    return { action: "start", role: START_LABELS[event.label as StartLabel], issue: event.issue };
  }

  if (event.senderType !== "User" || !owner) return { action: "ignore", reason: "comment by a non-owner" };
  const body = event.body.trim();
  // Owners opt out of steering with a quote or an explicit marker (PLAN P1-07).
  if (optsOutOfSteering(body)) return { action: "ignore", reason: "comment opted out of steering" };
  if (isMachineRecord(body)) return { action: "ignore", reason: "comment is a factory machine record" };
  if (!event.pullRequest) {
    // On an issue: only a reply to a plan (or to the planner's questions) does anything.
    if (!event.issue || !event.issue.labels.some((l) => (REPLAN_LABELS as readonly string[]).includes(l))) {
      return { action: "ignore", reason: "comment is not on a factory PR or a planned issue" };
    }
    return { action: "resume", role: "planner", issue: event.issue.number, feedback: body };
  }
  const branch = FACTORY_BRANCH.exec(event.pullRequest.headRef);
  if (!branch || !event.pullRequest.headRepoIsBase) return { action: "ignore", reason: "PR is not a factory branch" };
  return { action: "resume", role: "builder", issue: Number(branch[1]), pullRequest: event.pullRequest.number, feedback: body };
}
