// Release-time owner-merge check (ADR-0022 §1). Before a release is signed or deployed, GitHub must report the pushed
// commit as the merge commit of a PR that an owner merged into the default branch. On a free private repo nothing
// stops a `contents: write` token from pushing to the default branch, so this is what keeps such a push out of prod.
//
// Pure, in two steps, so the caller does the I/O:
//   1. ownerMergeCandidates(body of `GET /repos/{repo}/commits/{sha}/pulls`): the merged PRs whose merge commit is
//      this SHA, into this repo's default branch. That list returns GitHub's "simple" PR shape, which has no
//      `merged_by`, so it can only narrow the field.
//   2. checkOwnerMergedPull(body of `GET /repos/{repo}/pulls/{n}`) for each candidate: re-checks all of the above on
//      the full PR and requires `merged_by` to be a human owner.
// Anything short of a clean match fails closed: no PR, an unmerged one, a merge by anyone else or by a bot or App, a
// merge commit that isn't this SHA (a direct push on top of a merged commit), another base branch or repo, a full
// page of PRs, or a body that doesn't parse.
//
// The owner IDs must come from somewhere a `contents: write` token can't change: the workflow file (Apps can't edit
// workflows), never factory.yaml, which a direct push to the default branch could rewrite.
import { z } from "zod";

/** A full commit SHA (SHA-1 or SHA-256 object format), lowercase. */
export const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The page size the caller asks `commits/{sha}/pulls` for. A full page is refused rather than paged. */
export const COMMIT_PULLS_PAGE_SIZE = 100;

/** At most this many candidates are fetched in full. More merged PRs with one merge commit isn't a real release. */
export const MAX_OWNER_MERGE_CANDIDATES = 5;

const base = z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() });

const simplePull = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable(),
  base,
});

/** The fields step 1 reads, from GitHub's "pull-request-simple". Extra fields are allowed; a missing or mistyped one fails. */
export const CommitPullsSchema = z.array(simplePull);
export type CommitPull = z.infer<typeof simplePull>;

/** The fields step 2 reads, from the full PR. */
export const MergedPullSchema = simplePull.extend({
  merged: z.boolean(),
  merged_by: z.object({ id: z.number().int(), type: z.string() }).nullable(),
});

export interface OwnerMergeInput {
  /** `owner/name` of the repo being released. */
  repo: string;
  /** The pushed commit. */
  sha: string;
  defaultBranch: string;
  /** Human owners' immutable GitHub user IDs. */
  ownerIds: readonly number[];
}

export const OWNER_MERGE_FAILURES = [
  "bad-input",
  "malformed-response",
  "no-pull-request",
  "not-merged",
  "merge-commit-mismatch",
  "wrong-base",
  "not-merged-by-owner",
  "too-many-pull-requests",
] as const;
export type OwnerMergeFailure = (typeof OWNER_MERGE_FAILURES)[number];

export type OwnerMergeFailed = { ok: false; code: OwnerMergeFailure; message: string };
export type OwnerMergeResult = { ok: true; pr: number } | OwnerMergeFailed;
export type OwnerMergeCandidates = { ok: true; candidates: number[] } | OwnerMergeFailed;

const MESSAGES: Record<OwnerMergeFailure, string> = {
  "bad-input": "the check was called without a valid repo, commit SHA, default branch or owner ID",
  "malformed-response": "GitHub's answer about this commit's PRs couldn't be read",
  "no-pull-request": "GitHub reports no PR for this commit: it reached the default branch without one",
  "not-merged": "no PR for this commit has been merged",
  "merge-commit-mismatch": "this commit isn't the merge commit of any merged PR (a push on top of a merged commit?)",
  "wrong-base": "the PR that merged this commit didn't merge into this repo's default branch",
  "not-merged-by-owner": "the PR that merged this commit wasn't merged by an owner (a bot, an App or another user did)",
  "too-many-pull-requests": "GitHub lists too many PRs for this commit to check; refusing rather than guessing",
};

/** A failure with its fixed message. */
export const ownerMergeFailure = (code: OwnerMergeFailure): OwnerMergeFailed => ({ ok: false, code, message: MESSAGES[code] });

/** Most telling last: when every PR fails, the one that got furthest names the reason. */
const RANK: readonly OwnerMergeFailure[] = ["malformed-response", "not-merged", "merge-commit-mismatch", "wrong-base", "not-merged-by-owner"];

/** Of several failures, the one from the PR that got furthest through the checks. */
export function furthestOwnerMergeFailure(failures: readonly OwnerMergeFailed[]): OwnerMergeFailed {
  if (failures.length === 0) return ownerMergeFailure("no-pull-request");
  return failures.reduce((a, b) => (RANK.indexOf(b.code) > RANK.indexOf(a.code) ? b : a));
}

function validInput(input: OwnerMergeInput): boolean {
  return (
    COMMIT_SHA.test(input.sha) &&
    input.defaultBranch.length > 0 &&
    /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(input.repo) &&
    input.ownerIds.length > 0 &&
    input.ownerIds.every((id) => Number.isSafeInteger(id) && id > 0)
  );
}

/** Why a PR (simple or full) doesn't vouch for the commit before `merged_by` is looked at, or null. */
function mergeProblem(pull: CommitPull, input: OwnerMergeInput): OwnerMergeFailure | null {
  if (pull.state !== "closed" || !pull.merged_at) return "not-merged";
  if (pull.merge_commit_sha !== input.sha) return "merge-commit-mismatch";
  if (pull.base.ref !== input.defaultBranch || pull.base.repo?.full_name.toLowerCase() !== input.repo.toLowerCase()) return "wrong-base";
  return null;
}

/** Step 1: the PR numbers worth fetching in full, or why none can vouch for the commit. */
export function ownerMergeCandidates(body: unknown, input: OwnerMergeInput): OwnerMergeCandidates {
  if (!validInput(input)) return ownerMergeFailure("bad-input");
  const parsed = CommitPullsSchema.safeParse(body);
  if (!parsed.success) return ownerMergeFailure("malformed-response");
  const pulls = parsed.data;
  // A full page might hide a PR on the next one; a commit with that many PRs isn't a release.
  if (pulls.length >= COMMIT_PULLS_PAGE_SIZE) return ownerMergeFailure("too-many-pull-requests");
  if (pulls.length === 0) return ownerMergeFailure("no-pull-request");
  const candidates = [...new Set(pulls.filter((p) => mergeProblem(p, input) === null).map((p) => p.number))];
  if (candidates.length === 0) return furthestOwnerMergeFailure(pulls.map((p) => ownerMergeFailure(mergeProblem(p, input)!)));
  if (candidates.length > MAX_OWNER_MERGE_CANDIDATES) return ownerMergeFailure("too-many-pull-requests");
  return { ok: true, candidates };
}

/**
 * Step 2: passes only if the full PR `expected` was merged (`merged` true, a merge time, state closed), its merge
 * commit is this SHA, it merged into this repo's default branch, and `merged_by` is a human owner: type `User` with an
 * ID in `ownerIds`. A bot, an App or anyone else fails, even with an owner's ID.
 */
export function checkOwnerMergedPull(body: unknown, expected: number, input: OwnerMergeInput): OwnerMergeResult {
  if (!validInput(input)) return ownerMergeFailure("bad-input");
  const parsed = MergedPullSchema.safeParse(body);
  if (!parsed.success || parsed.data.number !== expected) return ownerMergeFailure("malformed-response");
  const pull = parsed.data;
  if (!pull.merged) return ownerMergeFailure("not-merged");
  const problem = mergeProblem(pull, input);
  if (problem) return ownerMergeFailure(problem);
  const by = pull.merged_by;
  if (!by || by.type !== "User" || !input.ownerIds.includes(by.id)) return ownerMergeFailure("not-merged-by-owner");
  return { ok: true, pr: pull.number };
}
