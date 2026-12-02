// `globalhost dispatch verify-owner-merge` (ADR-0022 §1): the release-time check that the pushed commit is an owner's
// PR merge into the default branch. Any adapter's release job can run it before it signs or deploys anything; the
// `gce-vm-pull` publish job runs it before signing (P25-06). The policy is pure, in core (owner-merge.ts); this step
// reads GitHub with the job's own GITHUB_TOKEN, which needs only `contents: read` and `pull-requests: read`.
//
// Owner IDs come from the workflow file (GLOBALHOST_OWNER_IDS, the action's `owner-ids` input), never factory.yaml:
// a `contents: write` token can push a new factory.yaml to the default branch, but neither App can edit a workflow.
//
// Messages are fixed text, the PR number and an HTTP status: the repo may be private, and this log isn't.
import {
  checkOwnerMergedPull,
  COMMIT_PULLS_PAGE_SIZE,
  COMMIT_SHA,
  furthestOwnerMergeFailure,
  ownerMergeCandidates,
  ownerMergeFailure,
  type OwnerMergeCandidates,
  type OwnerMergeFailed,
  type OwnerMergeInput,
  type OwnerMergeResult,
} from "@globalhost/core";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { GitHubClient, GitHubError } from "./github.js";

export interface VerifyOwnerMergeDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** Test seam for the no-PR retries. */
  sleep?: (ms: number) => Promise<void>;
}

/** Waits before asking again when GitHub lists no PR for the commit yet: two retries, then it's a refusal. */
export const NO_PR_RETRY_DELAYS_MS = [3_000, 10_000] as const;

/** A refusal: the job must fail and nothing may be signed or deployed. The message is safe for a public log. */
export class OwnerMergeError extends Error {
  constructor(
    readonly code: OwnerMergeFailed["code"] | "github-error" | "not-default-branch" | "not-push",
    message: string,
  ) {
    super(message);
    this.name = "OwnerMergeError";
  }
}

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const OWNER_ID = /^[1-9][0-9]{0,15}$/;

/** `GLOBALHOST_OWNER_IDS`: one or more GitHub user IDs, comma-separated. Anything else refuses. */
export function parseOwnerIds(raw: string | undefined): number[] {
  const parts = (raw ?? "").split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => !OWNER_ID.test(p) || !Number.isSafeInteger(Number(p)))) {
    throw new OwnerMergeError("bad-input", "verify-owner-merge: the owner-ids input must be one or more GitHub user IDs, comma-separated");
  }
  return parts.map(Number);
}

const RepoSchema = z.object({ default_branch: z.string().min(1) });

const githubFailure = (what: string, e: unknown): OwnerMergeError =>
  new OwnerMergeError(
    e instanceof GitHubError ? "github-error" : "malformed-response",
    e instanceof GitHubError ? `verify-owner-merge: ${what} failed (HTTP ${e.status})` : `verify-owner-merge: ${what} returned something unreadable`,
  );

/** Reads GitHub and applies the policy. Throws OwnerMergeError on every refusal, including a GitHub error. */
export async function verifyOwnerMergeStep(deps: VerifyOwnerMergeDeps): Promise<{ pr: number; sha: string }> {
  const { env, log } = deps;
  const repo = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GITHUB_SHA ?? "";
  if (!REPO_SLUG.test(repo) || !COMMIT_SHA.test(sha)) throw new OwnerMergeError("bad-input", "verify-owner-merge: GITHUB_REPOSITORY or GITHUB_SHA is missing or malformed");
  if (!env.GITHUB_TOKEN) throw new OwnerMergeError("bad-input", "verify-owner-merge: GITHUB_TOKEN is not set");
  const ownerIds = parseOwnerIds(env.GLOBALHOST_OWNER_IDS);
  const gh = new GitHubClient(env.GITHUB_TOKEN, deps.fetchImpl);

  let defaultBranch: string;
  try {
    defaultBranch = (await gh.request("GET", `/repos/${repo}`, undefined, RepoSchema)).default_branch;
  } catch (e) {
    throw githubFailure("reading the repo", e);
  }
  // A release job runs on a push to the default branch; anything else isn't a release of it. Not workflow_dispatch:
  // that can name any SHA-bearing ref, and a rerun of an old release is a rollback this check can't judge.
  if (env.GITHUB_EVENT_NAME !== "push") {
    throw new OwnerMergeError("not-push", "verify-owner-merge: this job wasn't started by a push");
  }
  if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) {
    throw new OwnerMergeError("not-default-branch", "verify-owner-merge: this job isn't running on the default branch");
  }
  const input: OwnerMergeInput = { repo, sha, defaultBranch, ownerIds };

  // GitHub can take a moment to associate a fresh merge commit with its PR, so an empty list is asked again, briefly.
  // Every other answer is final, and so is an empty list after the retries.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let candidates: OwnerMergeCandidates;
  for (let attempt = 0; ; attempt++) {
    let listed: unknown;
    try {
      listed = await gh.request("GET", `/repos/${repo}/commits/${sha}/pulls?per_page=${COMMIT_PULLS_PAGE_SIZE}`);
    } catch (e) {
      throw githubFailure("listing the commit's PRs", e);
    }
    candidates = ownerMergeCandidates(listed, input);
    if (candidates.ok || candidates.code !== "no-pull-request" || attempt >= NO_PR_RETRY_DELAYS_MS.length) break;
    await sleep(NO_PR_RETRY_DELAYS_MS[attempt]!);
  }
  if (!candidates.ok) throw refusal(candidates);

  // The list's PR shape has no merged_by, so each candidate is read in full and every field checked again.
  const failures: OwnerMergeFailed[] = [];
  for (const n of candidates.candidates) {
    let body: unknown;
    try {
      body = await gh.request("GET", `/repos/${repo}/pulls/${n}`);
    } catch (e) {
      throw githubFailure(`reading PR #${n}`, e);
    }
    const result: OwnerMergeResult = checkOwnerMergedPull(body, n, input);
    if (result.ok) {
      log(`verify-owner-merge: ${sha.slice(0, 12)} is the merge commit of PR #${result.pr}, merged by an owner into the default branch`);
      return { pr: result.pr, sha };
    }
    failures.push(result);
  }
  throw refusal(failures.length > 0 ? furthestOwnerMergeFailure(failures) : ownerMergeFailure("no-pull-request"));
}

function refusal(f: OwnerMergeFailed): OwnerMergeError {
  return new OwnerMergeError(f.code, `verify-owner-merge: refused (${f.code}): ${f.message}. Nothing may be signed or deployed from this commit.`);
}
