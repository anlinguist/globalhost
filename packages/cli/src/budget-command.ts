// `globalhost budget` (P2-05, ADR-0032): today's spend against the limits, globally and per repo, from the same
// ledgers the dispatcher and reviewer admit against; and `globalhost budget set-global <usd>`, the owner's global
// daily budget. Runs with the owner's own gcloud login (like pause), which can list the control bucket.
import { parseArgs } from "node:util";
import { DEFAULT_MAX_CONCURRENT_RUNS, MAX_GLOBAL_DAILY_USD, effectiveMaxConcurrentRuns, globalCommittedUsd, type Registry } from "@globalhost/core";
import { ControlPlane, GitHubClient, ObjectStore, gcloudAccessToken, loadConfig, type AccessToken, type RepoDaySpend } from "@globalhost/dispatch";
import { defaultDeps, printable } from "./main.js";

export const BUDGET_USAGE = `Usage:
  globalhost budget [--day YYYY-MM-DD] [--json]   Spend against the limits: the factory's and each repo's
  globalhost budget set-global <usd>              Set the factory-wide daily budget (default $60 until set)

Reads gs://globalhost-control with your gcloud login. Per-repo limits come from each repo's factory.yaml on its
default branch, read with GITHUB_TOKEN when it's set (needed for private repos).`;

export interface BudgetDeps {
  out: (t: string) => void;
  err: (t: string) => void;
  env: NodeJS.ProcessEnv;
  /** Test seams. */
  token?: AccessToken;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  registry?: Registry;
}

interface RepoRow extends RepoDaySpend {
  dailyUsd: number | null;
  maxConcurrentRuns: number | null;
}

export interface BudgetReport {
  day: string;
  global: { limitUsd: number | null; source: string; settledUsd: number; heldUsd: number; committedUsd: number; sessions: number; open: number; corrupt: boolean };
  repos: RepoRow[];
}

const money = (v: number | null) => (v === null ? "?" : `$${v.toFixed(2)}`);

export async function budgetCommand(argv: readonly string[], deps: BudgetDeps): Promise<number> {
  const now = deps.now ?? (() => new Date());
  const control = new ControlPlane(new ObjectStore(deps.token ?? gcloudAccessToken, deps.fetchImpl), now);

  if (argv[1] === "set-global") {
    const raw = argv[2];
    const usd = raw !== undefined && /^\d{1,4}(\.\d{1,2})?$/.test(raw) ? Number(raw) : Number.NaN;
    if (argv.length !== 3 || !(usd >= 0.01 && usd <= MAX_GLOBAL_DAILY_USD)) {
      deps.err(`globalhost budget set-global: give a dollar amount from 0.01 to ${MAX_GLOBAL_DAILY_USD}, at most 2 decimals\n\n${BUDGET_USAGE}\n`);
      return 2;
    }
    try {
      await control.setGlobalDailyUsd(usd);
    } catch (e) {
      deps.err(`${printable(`globalhost budget set-global: ${(e as Error).message}`)}\n`);
      return 1;
    }
    deps.out(`The factory's daily budget is now $${usd.toFixed(2)}, across all repos, from the next session admitted.\n`);
    return 0;
  }

  let values;
  try {
    ({ values } = parseArgs({ args: argv.slice(1), options: { day: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } }, allowPositionals: false }));
  } catch (e) {
    deps.err(`${printable((e as Error).message)}\n\n${BUDGET_USAGE}\n`);
    return 2;
  }
  if (values.help) {
    deps.out(`${BUDGET_USAGE}\n`);
    return 0;
  }
  const day = values.day ?? now().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    deps.err(`--day must be a date, YYYY-MM-DD\n\n${BUDGET_USAGE}\n`);
    return 2;
  }

  let report: BudgetReport;
  try {
    report = await buildReport(control, day, deps);
  } catch (e) {
    deps.err(`${printable(`globalhost budget: ${(e as Error).message}`)}\n`);
    return 1;
  }
  if (values.json) deps.out(`${printable(JSON.stringify(report))}\n`);
  else deps.out(render(report));
  // Corrupt records refuse runs (fail closed), so the owner should see a failing exit, not just a line.
  return report.global.corrupt || report.repos.some((r) => r.corrupt) ? 1 : 0;
}

async function buildReport(control: ControlPlane, day: string, deps: BudgetDeps): Promise<BudgetReport> {
  const limits = await control.globalBudget();
  let globalDay = null;
  let corrupt = false;
  try {
    globalDay = await control.globalDay(day);
  } catch (e) {
    if (!(e as Error).message.includes("not a valid global ledger")) throw e;
    corrupt = true;
  }
  const entries = globalDay?.entries ?? [];
  const settled = entries.filter((e) => e.settledUsd !== undefined);
  const global = {
    limitUsd: limits.enforced ? limits.dailyUsd : null,
    source: limits.enforced ? limits.source : "not readable",
    settledUsd: round(settled.reduce((a, e) => a + e.settledUsd!, 0)),
    heldUsd: round(entries.filter((e) => e.settledUsd === undefined).reduce((a, e) => a + e.heldUsd, 0)),
    committedUsd: globalDay ? globalCommittedUsd(globalDay) : 0,
    sessions: entries.length,
    open: entries.length - settled.length,
    corrupt,
  };

  const registry = deps.registry ?? defaultDeps().registry;
  const gh = new GitHubClient(deps.env.GITHUB_TOKEN || undefined, deps.fetchImpl);
  const repos: RepoRow[] = [];
  for (const spend of await control.daySpend(day)) {
    let dailyUsd: number | null = null;
    let maxConcurrentRuns: number | null = null;
    try {
      const config = await loadConfig(gh, spend.repo, registry);
      dailyUsd = config.limits.dailyUsd;
      maxConcurrentRuns = effectiveMaxConcurrentRuns(config.limits);
    } catch {
      // Unreadable (private without a token, or invalid): shown as "?", never guessed.
    }
    repos.push({ ...spend, dailyUsd, maxConcurrentRuns });
  }
  return { day, global, repos };
}

const round = (v: number) => Math.round(v * 100) / 100;

function render(r: BudgetReport): string {
  const g = r.global;
  const lines = [`Factory budget, ${r.day} (UTC)`];
  lines.push(
    g.corrupt
      ? `  all repos: the global ledger is corrupt, so every session is refused until it's fixed (gs://globalhost-control/budget/days/${r.day}.json)`
      : `  all repos: ${money(g.committedUsd)} of ${money(g.limitUsd)} (${g.source}): ${money(g.settledUsd)} spent, ${money(g.heldUsd)} held by ${g.open} open session(s), ${g.sessions} admitted`,
  );
  if (r.repos.length === 0) {
    lines.push("  No repo has spent anything this day.");
  } else {
    const width = Math.max(4, ...r.repos.map((x) => x.repo.length));
    lines.push(`  ${"repo".padEnd(width)}  ${"spent".padStart(8)}  ${"held".padStart(8)}  ${"limit".padStart(8)}  running`);
    for (const x of r.repos) {
      if (x.corrupt) {
        lines.push(`  ${x.repo.padEnd(width)}  corrupt spend record: this repo's runs are refused until it's fixed`);
        continue;
      }
      const running = `${x.liveRuns}/${x.maxConcurrentRuns ?? `${DEFAULT_MAX_CONCURRENT_RUNS}?`}`;
      lines.push(`  ${x.repo.padEnd(width)}  ${money(x.settledUsd).padStart(8)}  ${money(x.heldUsd).padStart(8)}  ${money(x.dailyUsd).padStart(8)}  ${running}`);
    }
  }
  lines.push("  Held: a session's cap, counted until it settles. A job that died leaves its hold for the day (the nightly watcher reports it).");
  return `${lines.map(printable).join("\n")}\n`;
}
