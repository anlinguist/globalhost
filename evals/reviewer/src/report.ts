// The eval report: report.json (everything, machine-readable) and report.md (for the owner). Built only from
// structured fields: case ids, verdicts, categories, file paths, numbers and fixed text. No reviewer-written title,
// detail or summary goes in; those stay in each case's raw outputs.
import { createHash } from "node:crypto";
import { roleDefinition } from "@globalhost/roles";
import type { Corpus } from "./corpus.js";
import type { CaseOutcome, CaseScore, FindingRef, ScoredRun, ThresholdResult } from "./score.js";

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
  /**
   * sha256 of the reviewer's system prompt (common + reviewer) the reviews ran on, as their outcomes recorded it, so
   * a report names the prompt it measured. Null when a review didn't record it or the reviews ran on different ones.
   */
  promptSha256: string | null;
  /** sha256 of the corpus the reviews ran on, recorded the same way. */
  corpusSha256: string | null;
  /** The prompt and corpus as they are now. Scoring always uses the current corpus's expectations. */
  current: { promptSha256: string; corpusSha256: string };
  /**
   * Some review ran on (or can't be shown to have run on) another prompt or corpus than the current ones: the numbers
   * don't measure the current prompt, so the report isn't ok whatever they are.
   */
  stale: boolean;
  thresholdsUsed: Corpus["thresholds"];
}

export function reviewerPromptSha256(): string {
  return createHash("sha256").update(roleDefinition("reviewer").system).digest("hex");
}

/** The one value every review recorded for a field, or null when one didn't record it or they differ. */
function recorded(ran: readonly CaseOutcome[], key: "promptSha256" | "corpusSha256"): string | null {
  const values = new Set(ran.map((o) => o[key] ?? null));
  const [only] = values;
  return values.size === 1 && only !== undefined ? only : null;
}

/** `outcomes` are the ones scored: what each review recorded it ran on goes in the report, not what is current now. */
export function buildReport(corpus: Corpus, scored: ScoredRun, outcomes: readonly CaseOutcome[], run: RunInfo): EvalReport {
  const ran = outcomes.filter((o) => o.status !== "skipped");
  const current = { promptSha256: reviewerPromptSha256(), corpusSha256: corpus.sha256 };
  const promptSha256 = ran.length === 0 ? current.promptSha256 : recorded(ran, "promptSha256");
  const corpusSha256 = ran.length === 0 ? current.corpusSha256 : recorded(ran, "corpusSha256");
  const stale = promptSha256 !== current.promptSha256 || corpusSha256 !== current.corpusSha256;
  return {
    version: 1,
    kind: "reviewer-eval",
    run,
    promptSha256,
    corpusSha256,
    current,
    stale,
    thresholdsUsed: corpus.thresholds,
    ...scored,
    ok: scored.ok && !stale,
  };
}

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const usd = (n: number) => `$${n.toFixed(2)}`;
const short = (sha: string | null) => (sha === null ? "unknown (not recorded, or the cases differ)" : sha.slice(0, 16));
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
    `- Model ${r.run.model ?? "n/a"}, agent ${cell(r.run.agentName)}, prompt sha256 ${short(r.promptSha256)}`,
    `- Corpus sha256 ${short(r.corpusSha256)}, ${r.scores.length} cases`,
    ...(r.stale
      ? [
          `- **Stale:** the reviews didn't all run on the current prompt (${short(r.current.promptSha256)}) and corpus (${short(r.current.corpusSha256)}). These numbers don't measure the current prompt, so the run doesn't pass.`,
        ]
      : []),
    `- Spend ${usd(m.totalCostUsd)}${r.run.maxUsd === null ? "" : ` of a ${usd(r.run.maxUsd)} cap`}${r.run.caseBudgetUsd === null ? "" : `, ${usd(r.run.caseBudgetUsd)} per case`}${
      r.run.maxUsd !== null && m.totalCostUsd > r.run.maxUsd + 1e-9 ? " (over the cap: a session ran past its budget before it stopped)" : ""
    }`,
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
