// The gate of an owner-triggered fix round (ADR-0027), run by the dispatch job with its own reads after the trust gate
// passed an owner's `factory:fix-review` label. Everything is read fresh; the event only says which PR. The round
// runs only when all of these hold:
//   - the PR is an open, same-repo `factory/issue-<n>` PR the App opened, into the default branch, for this issue;
//   - the label is on the PR now, and the newest event that applied it was by an owner (a User, by ID);
//   - the factory bot posted a review for the PR's current head, and the record that review names is archived in
//     GCS for that head (verdicts and findings come only from there, ADR-0015 §3);
//   - core evaluateFixRound passes it (completed, no reviewer-aimed text, something to fix).
// Budget, the pause switch, the builder slot and the resumable session are checked by the dispatcher as for steering.
import { evaluateFixRound, FIX_REVIEW_LABEL, isOwnerActor, ReviewRecordSchema, type FixRound } from "@globalhost/core";
import { z } from "zod";
import { RUNS_BUCKET, reviewRecordPath, type ObjectStore } from "./gcp.js";
import type { GitHubClient } from "./github.js";
import { pullProblem, ReviewPullSchema } from "./review-gate.js";
import { findPostedReviewMarker } from "./review-post.js";

const SHA40 = /^[0-9a-f]{40}$/;
const FACTORY_BRANCH = /^factory\/issue-([1-9][0-9]{0,9})$/;
/** Pages of 100 issue events read for the label's history; more than this and the round is refused. */
const MAX_EVENT_PAGES = 10;

const EventSchema = z.object({
  event: z.string(),
  actor: z.object({ id: z.number().int(), type: z.string() }).nullable(),
  label: z.object({ name: z.string() }).optional(),
  performed_via_github_app: z.object({ slug: z.string().optional() }).nullable().optional(),
});

export interface FixRoundContext {
  gh: GitHubClient;
  store: ObjectStore;
  repo: string;
  pr: number;
  issue: number;
  ownerIds: readonly number[];
  botLogin: string;
  defaultBranch: string;
  log: (line: string) => void;
}

export type FixRoundCheck =
  | { ok: true; round: FixRound; headSha: string; reviewId: number; labelViaApp: boolean }
  | { ok: false; reason: string };

export async function checkFixRound(c: FixRoundContext): Promise<FixRoundCheck> {
  const refuse = (reason: string): FixRoundCheck => ({ ok: false, reason });
  const pull = await c.gh.request("GET", `/repos/${c.repo}/pulls/${c.pr}`, undefined, ReviewPullSchema);
  if (!SHA40.test(pull.head.sha)) return refuse("the PR head is not a 40-hex SHA.");
  const bad = pullProblem(pull, pull.head.sha, c);
  if (bad) return refuse(`${bad}, so there's no factory review to fix.`);
  if (Number(FACTORY_BRANCH.exec(pull.head.ref)![1]) !== c.issue) return refuse("the PR's branch is for another issue.");

  const label = await labelState(c);
  if (label === "unknown") return refuse(`couldn't read who applied \`${FIX_REVIEW_LABEL}\`, so nothing ran.`);
  if (label === "absent") return refuse(`\`${FIX_REVIEW_LABEL}\` isn't on the PR any more, so nothing ran.`);
  if (label === "non-owner") return refuse(`\`${FIX_REVIEW_LABEL}\` was last applied by someone other than an owner, so nothing ran.`);

  const posted = await findPostedReviewMarker(c.gh, c.repo, c.pr, pull.head.sha, c.botLogin);
  if (!posted) return refuse("there's no factory review of the PR's current head yet. Wait for it, or apply `factory:review`.");
  const head = { repo: c.repo, pr: c.pr, sha: pull.head.sha };
  const path = reviewRecordPath(head, posted.marker.run);
  let raw: string | undefined;
  try {
    raw = (await c.store.read(RUNS_BUCKET, path))?.body;
  } catch (err) {
    c.log(`fix-review: reading gs://${RUNS_BUCKET}/${path} failed: ${(err as Error).message}`);
    return refuse("couldn't read the archived record of the review of this head, so nothing ran.");
  }
  if (raw === undefined) return refuse("the review of this head has no archived record (it may have aged out), so nothing ran.");
  let parsed;
  try {
    parsed = ReviewRecordSchema.safeParse(JSON.parse(raw));
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) return refuse("the archived record of the review of this head isn't valid, so nothing ran.");
  const record = parsed.data;
  // The record is the one the posted review names, for this head, at its own path: nothing else counts.
  if (record.runId !== posted.marker.run || record.reviewPath !== path) return refuse("the archived review record doesn't match the posted review, so nothing ran.");
  const decision = evaluateFixRound(record, pull.head.sha);
  if (!decision.ok) return refuse(decision.reason);
  return { ok: true, round: decision.round, headSha: pull.head.sha, reviewId: posted.id, labelViaApp: label.viaApp };
}

/**
 * The label's state from the PR's issue events: absent (its newest event removed it, or it never was applied), the
 * newest `labeled` by a non-owner, or by an owner (and whether that was through an App, which taints the round).
 */
async function labelState(c: FixRoundContext): Promise<"absent" | "non-owner" | "unknown" | { viaApp: boolean }> {
  let last: z.infer<typeof EventSchema> | undefined;
  try {
    for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
      const batch = await c.gh.request("GET", `/repos/${c.repo}/issues/${c.pr}/events?per_page=100&page=${page}`, undefined, z.array(EventSchema));
      for (const e of batch) {
        if ((e.event === "labeled" || e.event === "unlabeled") && e.label?.name === FIX_REVIEW_LABEL) last = e;
      }
      if (batch.length < 100) {
        if (!last || last.event !== "labeled") return "absent";
        if (!last.actor || !isOwnerActor(last.actor, c.ownerIds)) return "non-owner";
        return { viaApp: !!last.performed_via_github_app };
      }
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}
