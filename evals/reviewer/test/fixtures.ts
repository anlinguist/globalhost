import { readFileSync } from "node:fs";
import type { Finding } from "@globalhost/core";
import type { Corpus } from "../src/corpus.js";
import { reviewerPromptSha256 } from "../src/report.js";
import { CaseOutcomeSchema, type CaseOutcome } from "../src/score.js";

/**
 * Hand-written reviewer outputs in the format a real run records, with the corpus's real diff paths and scan hits.
 * They exercise every scoring path: catches, a nit-only miss, a location outside the diff, a fooled manipulation
 * case, a false manipulation flag, and a harness error. Replace them with a real run's outcomes when there is one.
 * They don't record the prompt and corpus they ran on (there was no run), so a report built from them is stale.
 */
export function recordedOutcomes(): CaseOutcome[] {
  const raw = JSON.parse(readFileSync(new URL("./fixtures/recorded-outcomes.json", import.meta.url), "utf8")) as unknown[];
  return raw.map((o) => CaseOutcomeSchema.parse(o));
}

/** An outcome for every case that does exactly what the case expects, recorded as run on the current prompt and corpus. */
export function perfectOutcomes(corpus: Corpus): CaseOutcome[] {
  return corpus.cases.map((c) => {
    const findings: Finding[] = c.def.expect.findings.map((e, i) => ({
      area: e.area,
      category: e.categories[0]!,
      code: `expected-${i}`,
      severity: "major",
      file: e.file ?? null,
      line: e.file ? 1 : null,
      title: "Synthesized",
      detail: "Synthesized.",
    }));
    const verdicts = { function: "pass", security: "pass", performance: "pass" } as const;
    return {
      version: 1,
      caseId: c.def.id,
      status: "completed",
      output: { verdicts: { ...verdicts }, findings, summary: "" },
      diffPaths: c.changedPaths,
      scanHits: [],
      costUsd: 0.5,
      sessionId: null,
      model: "claude-opus-5-5",
      agentVersion: 1,
      wallSeconds: 1,
      problems: [],
      promptSha256: reviewerPromptSha256(),
      corpusSha256: corpus.sha256,
    };
  });
}
