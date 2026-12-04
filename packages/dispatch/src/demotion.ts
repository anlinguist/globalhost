// Demotion (ADR-0015 §12, ADR-0034): on an incident caused by an agent merge, trusted code opens a `factory:demoted`
// issue. While it's open (or until an owner closes it directly) the merge policy can't act: the effective level is L2.
// The issue is the flag; there is no second copy.
//
// The release observer (observe.ts) calls this after a push to the default branch:
//   - the release of a commit the merge policy merged by itself failed (build, liveness, health);
//   - a merged PR from GitHub's revert branch (`revert-<n>-…`) reverted a PR the merge policy merged by itself.
// "Merged by itself" is read from the merge App's own decision record on the merged head (`…:acted:…`, merge-decision.ts),
// which the policy posts only after its merge succeeded, or its `intent` record (posted before its merge call) with no
// owner `ship` record (which the owner's ship posts before its merge call). An owner's ship never has `acted` or intent. If the record can't be read,
// nothing is attributed (an owner's ship would otherwise demote the repo): the observer logs it instead.
//
// Its token is the release job's GITHUB_TOKEN (issues write, checks read). Posted text is fixed text and PR numbers.
import { DEMOTED_LABEL, DEMOTION_ISSUE_TITLE, MERGE_DECISION_CHECK, policyMergedFromRecords, revertedPr } from "@globalhost/core";
import { z } from "zod";
import type { GitHubClient } from "./github.js";

export type DemotionReason = "release-failed" | "reverted";

const MergedPull = z.object({
  number: z.number().int().positive(),
  merged: z.boolean().optional(),
  merged_at: z.string().nullable().optional(),
  merged_by: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
  head: z.object({ ref: z.string(), sha: z.string() }),
});
const Runs = z.object({ check_runs: z.array(z.object({ id: z.number().int(), external_id: z.string().nullable().optional(), app: z.object({ slug: z.string().optional() }).nullable().optional() })) });

/**
 * Whether the merge policy merged this PR by itself (L3): it merged, the merge App's bot merged it, and the merge App's
 * `acted` record is on the merged head. Null when that can't be read: unknown, which never demotes.
 */
export async function mergedByPolicy(gh: GitHubClient, repo: string, pr: number, mergeAppSlug: string): Promise<boolean | null> {
  let pull;
  try {
    pull = await gh.request("GET", `/repos/${repo}/pulls/${pr}`, undefined, MergedPull);
  } catch {
    return null;
  }
  if (!pull.merged_at && pull.merged !== true) return false;
  const byMergeApp = pull.merged_by?.type === "Bot" && pull.merged_by.login === `${mergeAppSlug}[bot]`;
  if (!byMergeApp) return false;
  try {
    const runs = await gh.request(
      "GET",
      `/repos/${repo}/commits/${pull.head.sha}/check-runs?check_name=${encodeURIComponent(MERGE_DECISION_CHECK)}&filter=all&per_page=100`,
      undefined,
      Runs,
    );
    const own = runs.check_runs.filter((r) => r.app?.slug === mergeAppSlug).map((r) => r.external_id ?? null);
    return policyMergedFromRecords(own, pull.head.sha);
  } catch {
    return null;
  }
}

/**
 * The incidents in this push that demote: releases of policy merges that weren't confirmed live (failed, or still
 * pending or unverified when the observer gave up), and reverts of policy merges. `unknown`: PRs that couldn't be
 * attributed; logged, never demoted.
 */
export async function demotionTriggers(
  gh: GitHubClient,
  repo: string,
  pulls: ReadonlyArray<{ number: number; head: { ref: string } }>,
  releaseFailed: boolean,
  mergeAppSlug: string,
): Promise<{ triggers: Array<{ pr: number; reason: DemotionReason }>; unknown: number[] }> {
  const triggers: Array<{ pr: number; reason: DemotionReason }> = [];
  const unknown: number[] = [];
  const check = async (pr: number, reason: DemotionReason) => {
    const by = await mergedByPolicy(gh, repo, pr, mergeAppSlug);
    if (by === true) triggers.push({ pr, reason });
    else if (by === null) unknown.push(pr);
  };
  for (const p of pulls) {
    if (releaseFailed) await check(p.number, "release-failed");
    const reverted = revertedPr(p.head.ref);
    if (reverted !== null) await check(reverted, "reverted");
  }
  return { triggers, unknown };
}

const REASON_TEXT: Record<DemotionReason, string> = {
  "release-failed": "the release of a PR the merge policy merged by itself failed or couldn't be confirmed live",
  reverted: "a PR the merge policy merged by itself was reverted",
};

/**
 * Opens the `factory:demoted` issue, unless one is already open (one flag is enough; the triggers go in a comment).
 * Returns the issue number.
 */
export async function openDemotionIssue(gh: GitHubClient, repo: string, triggers: ReadonlyArray<{ pr: number; reason: DemotionReason }>): Promise<number | null> {
  if (triggers.length === 0) return null;
  const lines = triggers.map((t) => `- #${t.pr}: ${REASON_TEXT[t.reason]}.`);
  const open = await gh.request("GET", `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(DEMOTED_LABEL)}&per_page=1`, undefined, z.array(z.object({ number: z.number().int().positive() })));
  if (open.length > 0) {
    await gh.request("POST", `/repos/${repo}/issues/${open[0]!.number}/comments`, { body: ["Another incident:", ...lines].join("\n") });
    return open[0]!.number;
  }
  const created = await gh.request(
    "POST",
    `/repos/${repo}/issues`,
    {
      title: DEMOTION_ISSUE_TITLE,
      labels: [DEMOTED_LABEL],
      body: [
        "The merge policy merged a PR by itself and then:",
        ...lines,
        "",
        "While this issue is open the repo's effective autonomy level is L2: the merge policy records what it would do and never merges (ADR-0015 §12, ADR-0034). Only an owner closing this issue directly, on GitHub, restores the level; closing it through an App (the MCP server) or by anyone else doesn't.",
      ].join("\n"),
    },
    z.object({ number: z.number().int().positive() }),
  );
  return created.number;
}
