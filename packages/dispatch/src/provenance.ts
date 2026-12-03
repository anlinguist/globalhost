// Provenance of the owner actions behind a run (ADR-0021 §5, ADR-0015 §7): was any of them made through a
// GitHub App acting for the owner (the globalhost-owner MCP server), rather than by the owner directly?
//
// GitHub records `performed_via_github_app` on issues, comments and issue events made with a user-to-server
// token. The webhook payload for a label event may not carry it, so the dispatch job reads it back through the
// API. Such actions still pass the trust gate (the sender is the owner), but the run is tainted: its PR is never
// L3-eligible (`taintAllowsAutoMerge` in core). Anything we can't verify counts as tainted.
import type { RunProvenance, ProvenanceSource } from "@globalhost/core";
import { z } from "zod";
import type { GitHubClient } from "./github.js";

const App = z.object({ slug: z.string().optional() }).nullable().optional();

const IssueSchema = z.object({ performed_via_github_app: App });
const EventSchema = z.object({
  event: z.string(),
  actor: z.object({ id: z.number().int(), type: z.string() }).nullable(),
  label: z.object({ name: z.string() }).optional(),
  performed_via_github_app: App,
});

/** Pages of 100 issue events read when looking for the start label (newest last). */
const MAX_EVENT_PAGES = 5;

export interface ProvenanceInput {
  repo: string;
  issue: number;
  ownerIds: readonly number[];
  /** For a start: the label that started it (`factory:plan` / `factory:build`). */
  startLabel?: string;
  /** For a resume: whether the steering comment was made through an App (from its API read). */
  commentViaApp?: boolean;
  /** For a fix round: whether the owner's `factory:fix-review` was applied through an App (from its API read). */
  labelViaApp?: boolean;
  /** Earlier runs in the chain (the plan a build follows, the session a resume continues) that were tainted. */
  earlierTainted?: boolean;
}

export async function runProvenance(gh: GitHubClient, input: ProvenanceInput): Promise<RunProvenance> {
  const sources = new Set<ProvenanceSource>();
  try {
    const issue = await gh.request("GET", `/repos/${input.repo}/issues/${input.issue}`, undefined, IssueSchema);
    if (issue.performed_via_github_app) sources.add("issue");
  } catch {
    sources.add("unverified");
  }
  if (input.startLabel) {
    const label = await latestLabelEvent(gh, input.repo, input.issue, input.startLabel, input.ownerIds);
    if (label === undefined) sources.add("unverified");
    else if (label.viaApp) sources.add("label");
  }
  if (input.commentViaApp) sources.add("comment");
  if (input.labelViaApp) sources.add("label");
  if (input.earlierTainted) sources.add("earlier-run");
  const list = [...sources].sort();
  return { viaOwnerApp: list.length > 0, sources: list };
}

/**
 * The newest `labeled` event for `label` by an owner, or undefined if it can't be found or read.
 *
 * NOT YET VERIFIED LIVE: this relies on GitHub including `performed_via_github_app` on `labeled` issue events made
 * with a user-to-server token. The docs imply it, but no real event has been seen. Before P2-04's merge policy
 * relies on taint, record a real `labeled` event from `globalhost-owner` as a fixture and confirm the field
 * (PLAN P25-03 acceptance). If it's absent, a label through the App would read as clean here.
 */
async function latestLabelEvent(gh: GitHubClient, repo: string, issue: number, label: string, ownerIds: readonly number[]): Promise<{ viaApp: boolean } | undefined> {
  let found: { viaApp: boolean } | undefined;
  try {
    for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
      const batch = await gh.request("GET", `/repos/${repo}/issues/${issue}/events?per_page=100&page=${page}`, undefined, z.array(EventSchema));
      for (const e of batch) {
        if (e.event === "labeled" && e.label?.name === label && e.actor && e.actor.type === "User" && ownerIds.includes(e.actor.id)) {
          found = { viaApp: !!e.performed_via_github_app };
        }
      }
      if (batch.length < 100) return found;
    }
    // More events than we read: the newest may be beyond them, so we can't say.
    return undefined;
  } catch {
    return undefined;
  }
}
