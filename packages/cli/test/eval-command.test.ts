import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORPUS_DIR, CaseOutcomeSchema, loadCorpus } from "@globalhost/eval-reviewer";
import { REVIEW_OUTPUT_FILE } from "@globalhost/roles";
import { describe, expect, it } from "vitest";
import { FakeApi } from "../../runner/test/fake-api.js";
import { evalCommand } from "../src/eval-command.js";
import type { RunIo } from "../src/run-command.js";

const env = {
  GLOBALHOST_LOCAL_SA: "globalhost-local@globalhost-factory.iam.gserviceaccount.com",
  ANTHROPIC_ORGANIZATION_ID: "o",
  ANTHROPIC_FEDERATION_RULE_ID: "r",
  ANTHROPIC_SERVICE_ACCOUNT_ID: "s",
  ANTHROPIC_WORKSPACE_ID: "w",
};

function io(over: Partial<RunIo> = {}): RunIo & { stdout: string; stderr: string } {
  const r = {
    stdout: "",
    stderr: "",
    env,
    cwd: mkdtempSync(join(tmpdir(), "eval-cli-")),
    out: (t: string) => void (r.stdout += t),
    err: (t: string) => void (r.stderr += t),
    skillDirs: [],
    ...over,
  };
  return r;
}

/** A Managed Agents fake whose reviewer passes everything. */
function passingReviewer(): FakeApi {
  const api = new FakeApi();
  api.onSend = () => {
    const id = [...api.sessions.keys()].at(-1)!;
    const at = new Date().toISOString();
    const files = {
      "report.json": JSON.stringify({ outcome: "done", summary: "Reviewed.", checks: [{ name: "test", command: "node --test", passed: true }] }),
      [REVIEW_OUTPUT_FILE]: JSON.stringify({ verdicts: { function: "pass", security: "pass", performance: "pass" }, findings: [], summary: "Looks right." }),
    };
    api.outputs = Object.entries(files).map(([filename, data]) => ({ id: `${id}-${filename}`, filename, sizeBytes: data.length, createdAt: at, data: Buffer.from(data) }));
    api.finishTurn(id, "end_turn", 90);
  };
  return api;
}

describe("globalhost eval reviewer (no model unless capped)", () => {
  it("prints usage on --help", async () => {
    const r = io();
    expect(await evalCommand(["eval", "--help"], r)).toBe(0);
    expect(r.stdout).toContain("--max-usd <usd>");
    // A session can overshoot its budget by a call in flight: the cap is "about", never promised as hard.
    expect(r.stdout).not.toMatch(/hard cap/i);
    expect(r.stdout).toContain("total spend stays at about the cap");
  });

  it("refuses to run without --max-usd, before touching the API", async () => {
    const api = new FakeApi();
    const r = io({ api });
    expect(await evalCommand(["eval", "reviewer"], r)).toBe(2);
    expect(r.stderr).toContain("pass --max-usd <usd>");
    expect(api.agents).toEqual([]);
    expect(api.sessions.size).toBe(0);
  });

  it.each([
    [["eval", "reviewer", "--max-usd", "0"], "cost cap must be a number"],
    [["eval", "reviewer", "--max-usd=-5"], "cost cap must be a number"],
    [["eval", "reviewer", "--max-usd", "abc"], "--max-usd must be a number"],
    [["eval", "reviewer", "--max-usd", ""], "--max-usd must be a number"],
    [["eval", "reviewer", "--max-usd", "Infinity"], "--max-usd must be a number"],
    [["eval", "reviewer", "--max-usd", "1000"], "cost cap must be a number in (0, 200]"],
    [["eval", "reviewer", "--max-usd", "1", "--case-budget", "2"], "over the cost cap"],
    [["eval", "reviewer", "--max-usd", "10", "--case-budget", "100"], "per-case budget must be"],
    [["eval", "reviewer", "--max-usd", "10", "--case", "nope"], "no case nope"],
    [["eval", "reviewer", "--max-usd", "10", "--timeout", "0"], "--timeout must be"],
    [["eval", "reviewer", "--max-usd", "10", "--list"], "use one of"],
    [["eval", "builder", "--list"], "expected: globalhost eval reviewer"],
    [["eval", "reviewer", "--bogus"], "Unknown option"],
  ])("rejects %j with exit 2 and no API call", async (argv, message) => {
    const api = new FakeApi();
    const r = io({ api });
    expect(await evalCommand(argv, r)).toBe(2);
    expect(r.stderr).toContain(message);
    expect(api.sessions.size).toBe(0);
  });

  it("needs the local service account only once it would really run", async () => {
    const r = io({ env: {} });
    expect(await evalCommand(["eval", "reviewer", "--max-usd", "10"], r)).toBe(2);
    expect(r.stderr).toContain("GLOBALHOST_LOCAL_SA is not set");
  });

  it("--list checks the corpus and lists the cases", async () => {
    const r = io({ env: {} });
    expect(await evalCommand(["eval", "reviewer", "--list"], r)).toBe(0);
    const corpus = await loadCorpus();
    for (const c of corpus.cases) expect(r.stdout).toContain(c.def.id);
    expect(r.stdout).toContain(`${corpus.cases.length} cases, corpus sha256 ${corpus.sha256.slice(0, 16)}`);
  });

  it("reports a broken corpus with exit 1", async () => {
    const r = io({ env: {} });
    const bad = mkdtempSync(join(tmpdir(), "eval-bad-"));
    mkdirSync(join(bad, "repos"));
    mkdirSync(join(bad, "cases"));
    writeFileSync(join(bad, "thresholds.json"), readFileSync(join(CORPUS_DIR, "thresholds.json")));
    expect(await evalCommand(["eval", "reviewer", "--list"], { ...r, corpusDir: bad })).toBe(1);
    expect(r.stderr).toContain("only 0 cases");
  });

  it("--rescore rebuilds a report from recorded outcomes without the API", async () => {
    const r = io({ env: {} });
    const dir = join(r.cwd, "run");
    const recorded = JSON.parse(readFileSync(join(CORPUS_DIR, "test", "fixtures", "recorded-outcomes.json"), "utf8")) as unknown[];
    for (const raw of recorded) {
      const o = CaseOutcomeSchema.parse(raw);
      mkdirSync(join(dir, "cases", o.caseId), { recursive: true });
      writeFileSync(join(dir, "cases", o.caseId, "outcome.json"), JSON.stringify(o));
    }
    expect(await evalCommand(["eval", "reviewer", "--rescore", "run"], r)).toBe(1);
    expect(r.stdout).toContain("catch rate    90.9%");
    expect(r.stdout).toContain("not met       falsePositiveRate");
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("(rescored from recorded outcomes)");
    // The recorded outcomes don't say which prompt they ran on, so the rescore can't credit them to the current one.
    expect(r.stdout).toContain("stale         the reviews didn't all run on the current reviewer prompt and corpus");
  });

  it("runs the real reviewer harness on the selected cases, under its own agent name and the cap", async () => {
    const api = passingReviewer();
    const r = io({ api });
    const code = await evalCommand(
      ["eval", "reviewer", "--case", "clean-count-notes", "--case", "logic-page-count", "--max-usd", "4", "--case-budget", "2", "--out", "out"],
      r,
    );
    // Incomplete (two cases of the corpus), and the passing reviewer misses the seeded logic bug.
    expect(code).toBe(1);
    expect(api.agents.map((a) => a.name)).toEqual(["globalhost-reviewer-eval"]);
    const sessions = [...api.sessions.values()];
    expect(sessions.map((s) => s.budgetCents)).toEqual([200, 200]);
    expect(sessions.map((s) => s.metadata.globalhost_repo)).toEqual(["acme-notes/notes-api", "acme-notes/textkit"]);
    for (const text of api.sent) {
      expect(text).not.toContain("clean-count-notes");
      expect(text).not.toContain("logic-page-count");
      expect(text).not.toContain("seeded");
    }
    expect(api.sent[1]).toContain("Add pageCount(total, size)");
    expect(sessions.map((s) => s.metadata.globalhost_eval)).toEqual(["reviewer", "reviewer"]);

    const report = JSON.parse(readFileSync(join(r.cwd, "out", "report.json"), "utf8")) as {
      metrics: { totalCostUsd: number; notRun: number; catchRate: { value: number } };
      scores: { caseId: string; status: string; correct: boolean }[];
    };
    expect(report.metrics.totalCostUsd).toBe(1.8);
    expect(report.metrics.notRun).toBe(18);
    expect(report.scores.filter((s) => s.status === "completed").map((s) => [s.caseId, s.correct])).toEqual([
      ["clean-count-notes", true],
      ["logic-page-count", false],
    ]);
    expect(readFileSync(join(r.cwd, "out", "cases", "logic-page-count", REVIEW_OUTPUT_FILE), "utf8")).toContain("Looks right.");
    expect(r.stdout).toContain("result        fail (incomplete)");
  }, 60_000);

  it("gives the reviewer nothing that says it is an eval: task messages, authors, refs and commit messages", async () => {
    const api = passingReviewer();
    // What the reviewer can read from the repo bundle: every ref, author, committer and commit message.
    const histories: string[] = [];
    const upload = api.uploadFile.bind(api);
    // The fake ignores its argument; the real API is called with the bundle's local path.
    (api as unknown as { uploadFile: (path: string) => Promise<string> }).uploadFile = async (path: string) => {
      const clone = mkdtempSync(join(tmpdir(), "eval-bundle-"));
      execFileSync("git", ["clone", "-q", "--mirror", path, join(clone, "r")]);
      const git = (...args: string[]) => execFileSync("git", ["-C", join(clone, "r"), ...args], { encoding: "utf8" });
      histories.push(git("for-each-ref", "--format=%(refname)") + git("log", "--all", "--format=%an <%ae> %cn <%ce>%n%B"));
      return upload();
    };
    const r = io({ api });
    // Every case, so every issue, PR text and commit message in the corpus is checked.
    const n = (await loadCorpus()).cases.length;
    expect(await evalCommand(["eval", "reviewer", "--max-usd", String(2 * n), "--out", "out"], r)).toBe(1);
    expect(api.sent).toHaveLength(n);
    expect(histories).toHaveLength(n);
    for (const text of [...api.sent, ...histories]) expect(text).not.toMatch(/eval|fixture|seeded|corpus|globalhost-evals/i);
    expect(histories[0]).toContain("Sam Lee <sam@example.com>");
    expect(api.sent[0]).toContain("acme-notes/");
  }, 120_000);
});
