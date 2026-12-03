// The owner-triggered fix round (ADR-0027): an owner's `factory:fix-review` on a factory PR resumes the builder for
// one round on the findings of the review archived for the PR's current head. The findings reach the builder as
// structured fields only (ADR-0015 §7): closed enums, a kebab-case code, a repo-relative path and a line number. The
// reviewer's free text (`title`, `detail`, `summary`) never does, so a review that quotes injected text from the diff
// can't pass it on, and the round stays untainted. Pure, so every refusal is unit-testable.
import { z } from "zod";
import { isRepoRelativePath } from "./path-policy.js";
import {
  FINDING_CATEGORIES,
  findingCodeHits,
  MAX_FINDING_CODE,
  MAX_FINDING_FILE,
  MAX_FINDINGS,
  SEVERITIES,
  VERDICT_AREAS,
  type FindingCategory,
  type ReviewRecord,
} from "./review.js";

/** `R<n>`: the finding's 1-based position in the review, the same number the posted review shows. */
export const FIX_FINDING_ID = /^R[1-9][0-9]{0,2}$/;
const FINDING_CODE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALL_CATEGORIES = Object.values(FINDING_CATEGORIES).flat() as [FindingCategory, ...FindingCategory[]];

/** One finding as the builder gets it. Strict: a free-text field can't ride along. */
export const FixFindingSchema = z
  .strictObject({
    id: z.string().regex(FIX_FINDING_ID),
    /** `meta` findings are about the review itself and are never passed on. */
    area: z.enum(VERDICT_AREAS),
    category: z.enum(ALL_CATEGORIES),
    code: z.string().max(MAX_FINDING_CODE).regex(FINDING_CODE),
    severity: z.enum(SEVERITIES),
    file: z.string().max(MAX_FINDING_FILE).refine(isRepoRelativePath).nullable(),
    line: z.number().int().min(1).max(10_000_000).nullable(),
  })
  .superRefine((f, ctx) => {
    if (!(FINDING_CATEGORIES[f.area] as readonly string[]).includes(f.category)) {
      ctx.addIssue({ code: "custom", path: ["category"], message: "category is not in this area" });
    }
  });
export type FixFinding = z.infer<typeof FixFindingSchema>;

export const FixRoundSchema = z.strictObject({
  /** The head the review checked out (harness-stamped), which must still be the PR's head. */
  reviewedSha: z.string().regex(/^[0-9a-f]{40}$/),
  reviewRunId: z.string().min(1).max(200),
  findings: z.array(FixFindingSchema).min(1).max(MAX_FINDINGS),
});
export type FixRound = z.infer<typeof FixRoundSchema>;

export type FixRoundDecision =
  | { ok: true; round: FixRound }
  | { ok: false; code: "stale-review" | "incomplete-review" | "reviewer-text" | "no-findings"; reason: string };

/**
 * Whether the archived review can drive a fix round on `headSha`, and the structured findings it passes on. Refused
 * (fixed text only) when the review is for another head, didn't complete, saw text aimed at the reviewer (the scan,
 * or a reported manipulation: the owner steers by comment then), or has nothing the builder can fix. Findings whose
 * code trips the reviewer-text scan are dropped, like `meta` findings.
 */
export function evaluateFixRound(record: ReviewRecord, headSha: string): FixRoundDecision {
  if (record.sha !== headSha) {
    return { ok: false, code: "stale-review", reason: "the latest review is for an older head. Re-review the current head (`factory:review`) first." };
  }
  if (record.status !== "completed") {
    return { ok: false, code: "incomplete-review", reason: "the review of this head didn't complete, so it has no findings to fix." };
  }
  if (record.escalations.includes("scan-hit") || record.escalations.includes("reviewer-manipulation")) {
    return {
      ok: false,
      code: "reviewer-text",
      reason: "the review found text aimed at the reviewer, so its findings aren't passed on. Steer the builder with a comment instead.",
    };
  }
  const codeHits = new Set(findingCodeHits(record.findings));
  const findings: FixFinding[] = [];
  for (const [i, f] of record.findings.entries()) {
    if (f.area === "meta" || codeHits.has(i)) continue;
    findings.push(FixFindingSchema.parse({ id: `R${i + 1}`, area: f.area, category: f.category, code: f.code, severity: f.severity, file: f.file, line: f.line }));
  }
  if (findings.length === 0) return { ok: false, code: "no-findings", reason: "the review of this head has no findings the builder can fix." };
  return { ok: true, round: FixRoundSchema.parse({ reviewedSha: record.sha, reviewRunId: record.runId, findings }) };
}
