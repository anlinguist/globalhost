// Demotion (ADR-0015 §12, ADR-0034): on an incident caused by an agent merge, trusted code opens a `factory:demoted`
// issue. While it's open (or until an owner closes it directly) the merge policy can't act: the effective level is L2.
// The issue is the flag; there is no second copy.
//
// The release observer (observe.ts) calls this after a push to the default branch:
//   - the release of a commit the merge policy merged by itself failed (build, liveness, health);
//   - a merged PR from GitHub's revert branch (`revert-<n>-…`) reverted a PR the merge policy merged by itself.
// "Merged by itself" is read from the merge App's own decision record on the merged head (`…:acted:…`, merge-decision.ts).
// If that record can't be read, a merge made by the merge App's bot counts as one: this fails toward demoting.
//
// Its token is the release job's GITHUB_TOKEN (issues write, checks read). Posted text is fixed text and PR numbers.
import { DEMOTED_LABEL, MERGE_DECISION_CHECK, parseDecisionExternalId, revertedPr } from "@globalhost/core";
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
 * Whether the merge policy merged this PR by itself (L3). The merge App's decision record on the merged head says so;
 * when the record can't be read, a merge by the merge App's bot counts, so an unreadable record never hides one.
 */
export async function mergedByPolicy(gh: GitHubClient, repo: string, pr: number, mergeAppSlug: string): Promise<boolean> {
  const pull = await gh.request("GET", `/repos/${repo}/pulls/${pr}`, undefined, MergedPull);
  if (!pull.merged_at && pull.merged !== true) return false;
  const byMergeApp = pull.merged_by?.type === "Bot" && pull.merged_by.login === `${mergeAppSlug}[bot]`;
  try {
    const runs = await gh.request(
      "GET",
      `/repos/${repo}/commits/${pull.head.sha}/check-runs?check_name=${encodeURIComponent(MERGE_DECISION_CHECK)}&per_page=100`,
      undefined,
      Runs,
    );
    const acted = runs.check_runs.some((r) => r.app?.slug === mergeAppSlug && parseDecisionExternalId(r.external_id ?? null)?.acted === true);
    return acted;
  } catch {
    return byMergeApp;
  }
}

/** The incidents in this push that demote: failed releases of policy merges, and reverts of policy merges. */
export async function demotionTriggers(
  gh: GitHubClient,
  repo: string,
  pulls: ReadonlyArray<{ number: number; head: { ref: string } }>,
  releaseFailed: boolean,
  mergeAppSlug: string,
): Promise<Array<{ pr: number; reason: DemotionReason }>> {
  const out: Array<{ pr: number; reason: DemotionReason }> = [];
  for (const p of pulls) {
    if (releaseFailed && (await mergedByPolicy(gh, repo, p.number, mergeAppSlug))) out.push({ pr: p.number, reason: "release-failed" });
    const reverted = revertedPr(p.head.ref);
    if (reverted !== null && (await mergedByPolicy(gh, repo, reverted, mergeAppSlug))) out.push({ pr: reverted, reason: "reverted" });
  }
  return out;
}

const REASON_TEXT: Record<DemotionReason, string> = {
  "release-failed": "the release of a PR the merge policy merged by itself failed",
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
      title: "Factory demoted to L2: an agent merge caused an incident",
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
