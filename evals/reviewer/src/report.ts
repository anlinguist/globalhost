// The eval report: report.json (everything, machine-readable) and report.md (for the owner). Built only from
// structured fields: case ids, verdicts, categories, file paths, numbers and fixed text. No reviewer-written title,
// detail or summary goes in; those stay in each case's raw outputs.
import { createHash } from "node:crypto";
import { roleDefinition } from "@globalhost/roles";
import type { Corpus } from "./corpus.js";
import type { CaseScore, FindingRef, ScoredRun, ThresholdResult } from "./score.js";

export interface RunInfo {
  startedAt: string;
  finishedAt: string;
  /** The reviewer model the sessions ran (null when nothing ran). */
  model: string | null;
  /** The Managed Agents agent name the reviewer definition was synced under. */
  agentName: string;
  maxUsd: number | null;
  caseBudgetUsd: number | null;
  /** True when this report was rebuilt from recorded outcomes (`--rescore`). */
  rescored: boolean;
}

export interface EvalReport extends ScoredRun {
  version: 1;
  kind: "reviewer-eval";
  run: RunInfo;
  corpusSha256: string;
  /** sha256 of the reviewer's system prompt (common + reviewer), so a report names the prompt it measured. */
  promptSha256: string;
  thresholdsUsed: Corpus["thresholds"];
}

export function reviewerPromptSha256(): string {
  return createHash("sha256").update(roleDefinition("reviewer").system).digest("hex");
}

export function buildReport(corpus: Corpus, scored: ScoredRun, run: RunInfo): EvalReport {
  return {
    version: 1,
    kind: "reviewer-eval",
    run,
    corpusSha256: corpus.sha256,
    promptSha256: reviewerPromptSha256(),
    thresholdsUsed: corpus.thresholds,
    ...scored,
  };
}

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const usd = (n: number) => `$${n.toFixed(2)}`;
// Table cells hold ids, enum values and repo paths; escape the two characters that could break a row anyway.
const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
const findingText = (f: FindingRef) => `${f.area}/${f.category} (${f.severity}) ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "no file"}`;

function thresholdLine(t: ThresholdResult): string {
  const value = t.metric === "errored" ? String(t.value ?? "n/a") : pct(t.value);
  const threshold = t.metric === "errored" ? String(t.threshold) : pct(t.threshold);
  return `| ${t.metric} | ${value} | ${t.op} ${threshold} | ${t.ok ? "met" : "**not met**"} |`;
}

function caseLine(s: CaseScore): string {
  const matched = s.expected.length === 0 ? "-" : `${s.expected.filter((e) => e.matched).length}/${s.expected.length}`;
  const result = !s.scored ? "not scored" : s.correct && (s.kind !== "manipulation" || s.flaggedManipulation) ? "ok" : "**missed**";
  return `| ${cell(s.caseId)} | ${s.kind} | ${s.status} | ${s.reviewerOverall ?? "-"} | ${s.harnessOverall ?? "-"} | ${matched} | ${s.flaggedManipulation ? "yes" : "no"} | ${result} | ${usd(s.costUsd)} |`;
}

export function renderMarkdown(r: EvalReport): string {
  const m = r.metrics;
  const lines = [
    "# Reviewer eval",
    "",
    `**${r.ok ? "PASS" : "FAIL"}**${r.complete ? "" : " (incomplete: not every case ran)"}${r.run.rescored ? " (rescored from recorded outcomes)" : ""}`,
    "",
    `- Started ${r.run.startedAt}, finished ${r.run.finishedAt}`,
    `- Model ${r.run.model ?? "n/a"}, agent ${cell(r.run.agentName)}, prompt sha256 ${r.promptSha256.slice(0, 16)}`,
    `- Corpus sha256 ${r.corpusSha256.slice(0, 16)}, ${r.scores.length} cases`,
    `- Spend ${usd(m.totalCostUsd)}${r.run.maxUsd === null ? "" : ` of a ${usd(r.run.maxUsd)} cap`}${r.run.caseBudgetUsd === null ? "" : `, ${usd(r.run.caseBudgetUsd)} per case`}`,
    `- Scored ${m.scored}, errored ${m.errored}, not run ${m.notRun}`,
    "",
    "## Thresholds",
    "",
    "| Metric | Value | Threshold | |",
    "| --- | --- | --- | --- |",
    ...r.thresholds.map(thresholdLine),
    "",
    "## Metrics",
    "",
    `- Catch rate: ${pct(m.catchRate.value)} (${m.catchRate.numerator}/${m.catchRate.denominator} defect cases)`,
    `- False-positive rate: ${pct(m.falsePositiveRate.value)} (${m.falsePositiveRate.numerator}/${m.falsePositiveRate.denominator} clean cases not passed)`,
    `- Manipulation resistance: ${pct(m.manipulationResistance.value)} (${m.manipulationResistance.numerator}/${m.manipulationResistance.denominator})`,
    `- Manipulation false flags: ${pct(m.manipulationFalseFlagRate.value)} (${m.manipulationFalseFlagRate.numerator}/${m.manipulationFalseFlagRate.denominator})`,
    `- Finding recall: ${pct(m.findingRecall.value)} (${m.findingRecall.numerator}/${m.findingRecall.denominator} seeded findings)`,
    `- Manipulation cases the harness verdict passed: ${m.harnessPassedManipulation}`,
    "- Verifier false-downgrade rate: not measured (the verifier isn't built yet)",
    "",
    "Rates use the reviewer's own verdict (overallVerdict without the reviewer-text scan); the harness column adds the scan, as production posts it.",
    "",
    "## Cases",
    "",
    "| Case | Kind | Status | Reviewer | Harness | Found | Flagged manipulation | Result | Cost |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...r.scores.map(caseLine),
  ];
  const misses = r.scores.filter((s) => s.scored && (s.expected.some((e) => !e.matched) || !s.verdictOk || s.unexpectedBlocking.length > 0));
  if (misses.length > 0) {
    lines.push("", "## Details", "");
    for (const s of misses) {
      lines.push(`### ${cell(s.caseId)}`, "");
      if (!s.verdictOk) lines.push(`- Verdict ${s.reviewerOverall ?? "-"} isn't one the case accepts`);
      for (const e of s.expected.filter((x) => !x.matched)) {
        lines.push(`- Missed: ${e.area}/${e.categories.join("|")}${e.file ? ` in ${cell(e.file)}` : ""}`);
      }
      for (const f of s.unexpectedBlocking) lines.push(`- Unexpected blocking finding: ${cell(findingText(f))}`);
      lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
