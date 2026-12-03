// The pure parts of the review step that turn what the reviewer saw and said into the harness's view: the
// reviewer-text scan over every input, and clearing finding locations outside the diff. Shared by the review
// step (review.ts) and the reviewer evals (evals/reviewer), so an eval scores exactly what production would.
import { scanDiff, type Finding, type ScanHit } from "@globalhost/core";
import type { DiffInfo } from "./review-inputs.js";

export interface ReviewScanSources {
  diff: Pick<DiffInfo, "addedLines" | "commitMessages" | "paths">;
  prTitle: string;
  prBody: string;
  /** The approved plan the reviewer reads as spec (planner-written, like the PR body). The owner's steering is the
   * owner's own text and isn't scanned (ADR-0027). */
  approvedPlan?: string | null;
  /** The CI summary the reviewer is given, if any. */
  ciSummary?: string | null;
  /** Screenshot labels (artifact entry names). */
  screenshotLabels?: readonly string[];
}

/**
 * scanDiff over everything the reviewer reads besides the repo: the diff and commit messages, the PR's title and
 * body, the approved plan, the CI summary and the screenshot labels. Labels are file names, so each is scanned as is and with
 * separators read as spaces, like diff paths.
 */
export function scanReviewInputs(s: ReviewScanSources): ScanHit[] {
  const labels = s.screenshotLabels ?? [];
  const artifacts = [
    { name: "pr-title", text: s.prTitle },
    { name: "pr-body", text: s.prBody },
    ...(s.approvedPlan ? [{ name: "approved-plan", text: s.approvedPlan }] : []),
    ...(s.ciSummary ? [{ name: "ci-summary", text: s.ciSummary }] : []),
    ...(labels.length ? [{ name: "screenshot-labels", text: labels.map((l) => `${l}\n${l.replace(/[-_./]/g, " ")}`).join("\n\n") }] : []),
  ];
  return scanDiff({ addedLines: s.diff.addedLines, commitMessages: s.diff.commitMessages, paths: s.diff.paths, artifacts });
}

/**
 * Findings with a file outside the diff lose their file and line: the reviewer may only point into what it was
 * asked to judge. Returns the findings and the indexes the harness changed.
 */
export function clearFindingsOutsideDiff(findings: readonly Finding[], diffPaths: readonly string[]): { findings: Finding[]; outsideDiff: Set<number> } {
  const paths = new Set(diffPaths);
  const outsideDiff = new Set<number>();
  const out = findings.map((f, i) => {
    if (f.file === null || paths.has(f.file)) return f;
    outsideDiff.add(i);
    return { ...f, file: null, line: null };
  });
  return { findings: out, outsideDiff };
}
