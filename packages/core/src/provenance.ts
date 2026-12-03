// Run provenance and the taint rule (ADR-0015 §7 as amended by ADR-0021 §5). An owner action made through a
// GitHub App acting for the owner (the globalhost-owner MCP server) still passes the trust gate, because the
// sender is the owner. But the text and labels behind it were composed by a model that may have read untrusted
// content, so any run whose chain includes one is tainted, and its PR is never L3-eligible: the owner ships it.
import { z } from "zod";

export const PROVENANCE_SOURCES = [
  /** The issue itself was opened through an App (e.g. `file_idea`). */
  "issue",
  /** The start label (`factory:plan` / `factory:build`), or a fix round's `factory:fix-review`, was applied through an App. */
  "label",
  /** The steering comment was posted through an App. */
  "comment",
  /** An earlier run in the chain (the plan, the resumed session) was tainted. */
  "earlier-run",
  /** Provenance couldn't be read; fails toward tainted. */
  "unverified",
] as const;
export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

export const RunProvenanceSchema = z.strictObject({
  /** True when any owner action behind this run was made through an App or couldn't be verified. */
  viaOwnerApp: z.boolean(),
  sources: z.array(z.enum(PROVENANCE_SOURCES)),
});
export type RunProvenance = z.infer<typeof RunProvenanceSchema>;

/**
 * The taint precondition of the L3 merge policy (ADR-0015 §7): a PR may be merged without the owner only if no
 * run in its chain is tainted. A run with no recorded provenance counts as tainted. This is one necessary
 * condition, not the whole policy (verdicts, triggers and the merge App come with P2-04).
 */
export function taintAllowsAutoMerge(chain: ReadonlyArray<{ provenance?: RunProvenance | undefined }>): boolean {
  if (chain.length === 0) return false;
  return chain.every((r) => r.provenance !== undefined && !r.provenance.viaOwnerApp && r.provenance.sources.length === 0);
}
