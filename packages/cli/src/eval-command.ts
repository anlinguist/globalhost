// `globalhost eval reviewer`: the reviewer evals (PLAN P2-01b). Running the corpus calls Managed Agents and costs
// money, so it happens only with an explicit --max-usd cap; --list and --rescore never call a model, and CI only
// ever runs the unit tests (recorded outcomes). Auth is the same keyless local setup as `globalhost run`.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CorpusError,
  DEFAULT_CASE_BUDGET_USD,
  DEFAULT_CASE_TIMEOUT_MINUTES,
  MAX_CASE_BUDGET_USD,
  MAX_EVAL_USD,
  MIN_CASE_BUDGET_USD,
  loadCorpus,
  rescoreReviewerEval,
  runReviewerEval,
  selectCases,
  validateCostCap,
  type EvalReport,
} from "@globalhost/eval-reviewer";
import { SKILL_DIRS, printable } from "./main.js";
import { UsageError, eventPrinter, makeApi, type RunIo } from "./run-command.js";

export const EVAL_USAGE = `Usage:
  globalhost eval reviewer --max-usd <usd> [options]   Run the reviewer on the seeded-defect corpus (paid)
  globalhost eval reviewer --list                       Check the corpus and list its cases (no model calls)
  globalhost eval reviewer --rescore <dir>              Score a run's recorded outcomes again (no model calls)

Options:
  --max-usd <usd>       Required to run: the cap on total spend, at most ${MAX_EVAL_USD}. A case starts only if
                        what's spent plus its budget fits under the cap, and each session is capped at its
                        budget, so total spend stays at about the cap.
  --case-budget <usd>   Each review session's budget, ${MIN_CASE_BUDGET_USD} to ${MAX_CASE_BUDGET_USD} (default ${DEFAULT_CASE_BUDGET_USD})
  --case <id>           Only this case; repeatable (the report is then incomplete)
  --model <id>          Reviewer model (default: the reviewer's pinned model)
  --timeout <minutes>   Per-case limit (default ${DEFAULT_CASE_TIMEOUT_MINUTES})
  --out <dir>           Where outcomes and report.{json,md} go (default .globalhost/evals/reviewer-<time>)
  --verbose             Also print the agent's messages

Exit codes: 0 every case ran and every threshold is met, 1 otherwise, 2 usage error.
Environment: as for globalhost run (GLOBALHOST_LOCAL_SA and the federation rule IDs).`;

function money(name: string, raw: string): number {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) throw new UsageError(`--${name} must be a number`);
  return n;
}

function summary(r: EvalReport, outDir: string): string {
  const m = r.metrics;
  const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  const lines = [
    "",
    `result        ${r.ok ? "pass" : "fail"}${r.complete ? "" : " (incomplete)"}`,
    `catch rate    ${pct(m.catchRate.value)}   false positives ${pct(m.falsePositiveRate.value)}   manipulation resistance ${pct(m.manipulationResistance.value)}`,
    `scored        ${m.scored}, errored ${m.errored}, not run ${m.notRun}`,
    `spend         $${m.totalCostUsd.toFixed(2)}`,
    `report        ${resolve(outDir, "report.md")}`,
  ];
  if (r.stale) lines.push("stale         the reviews didn't all run on the current reviewer prompt and corpus (see report.md)");
  for (const t of r.thresholds.filter((x) => !x.ok)) lines.push(`not met       ${t.metric} ${t.value ?? "n/a"} (needs ${t.op} ${t.threshold})`);
  return `${lines.join("\n")}\n`;
}

export async function evalCommand(argv: readonly string[], io: RunIo & { corpusDir?: string }): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(`${EVAL_USAGE}\n`);
    return 0;
  }
  try {
    const { values, positionals } = parseArgs({
      args: [...argv.slice(1)],
      options: {
        "max-usd": { type: "string" },
        "case-budget": { type: "string" },
        case: { type: "string", multiple: true },
        model: { type: "string" },
        timeout: { type: "string" },
        out: { type: "string" },
        list: { type: "boolean" },
        rescore: { type: "string" },
        verbose: { type: "boolean" },
      },
      allowPositionals: true,
    });
    if (positionals.length !== 1 || positionals[0] !== "reviewer") throw new UsageError("expected: globalhost eval reviewer …");
    const modes = [values.list === true, values.rescore !== undefined, values["max-usd"] !== undefined].filter(Boolean).length;
    if (modes > 1) throw new UsageError("use one of --list, --rescore and --max-usd");

    // Everything is checked before anything that could reach the API.
    const corpus = await loadCorpus(io.corpusDir);

    if (values.list) {
      for (const c of corpus.cases) io.out(`${c.def.id.padEnd(32)} ${c.def.kind.padEnd(13)} ${c.def.bugClass.padEnd(22)} ${c.def.repo}\n`);
      io.out(`${corpus.cases.length} cases, corpus sha256 ${corpus.sha256.slice(0, 16)}\n`);
      return 0;
    }
    if (values.rescore !== undefined) {
      const dir = resolve(io.cwd, values.rescore);
      const report = await rescoreReviewerEval(corpus, dir);
      io.out(summary(report, dir));
      return report.ok ? 0 : 1;
    }
    if (values["max-usd"] === undefined) {
      throw new UsageError("running the eval calls the model: pass --max-usd <usd> to cap what it may spend (or --list / --rescore)");
    }
    const maxUsd = money("max-usd", values["max-usd"]);
    const caseBudgetUsd = values["case-budget"] === undefined ? DEFAULT_CASE_BUDGET_USD : money("case-budget", values["case-budget"]);
    try {
      validateCostCap(maxUsd, caseBudgetUsd);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    const timeoutMinutes = values.timeout === undefined ? DEFAULT_CASE_TIMEOUT_MINUTES : money("timeout", values.timeout);
    if (timeoutMinutes <= 0 || timeoutMinutes > 120) throw new UsageError("--timeout must be a number in (0, 120]");
    let cases;
    try {
      cases = selectCases(corpus, values.case);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const outDir = resolve(io.cwd, values.out ?? `.globalhost/evals/reviewer-${stamp}`);
    const worst = Math.min(maxUsd, cases.length * caseBudgetUsd);
    io.err(`eval: ${cases.length} case(s) at up to $${caseBudgetUsd.toFixed(2)} each; spend is capped at about $${maxUsd.toFixed(2)} (worst case about $${worst.toFixed(2)})\n`);

    const report = await runReviewerEval(
      { corpus, cases, maxUsd, caseBudgetUsd, timeoutMinutes, outDir, ...(values.model ? { model: values.model } : {}), skillDirs: [...(io.skillDirs ?? SKILL_DIRS)] },
      { api: makeApi(io), log: (line) => io.err(`${printable(line)}\n`), onEvent: eventPrinter(io, values.verbose ?? false) },
    );
    io.out(summary(report, outDir));
    return report.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError || String((err as { code?: unknown } | null)?.code ?? "").startsWith("ERR_PARSE_ARGS")) {
      io.err(`${printable(err instanceof Error ? err.message : String(err))}\n\n${EVAL_USAGE}\n`);
      return 2;
    }
    if (err instanceof CorpusError) {
      io.err(`${err.message.split("\n").map(printable).join("\n")}\n`);
      return 1;
    }
    io.err(`error: ${printable(err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }
}
