// `globalhost dispatch tests-first-report` (ADR-0029, amended 2026-12-04): the report job posts globalhost/tests-first,
// success or neutral and never failure, from a hand-off written where PR code ran, adversarially.
import { TESTS_FIRST_CHECK, testsFirstOutput } from "@globalhost/core";
import { describe, expect, it } from "vitest";
import { testsFirstReportStep } from "../src/tests-first-report-step.js";

const SHA = "a".repeat(40);

function harness(env: Record<string, string | undefined>) {
  const posted: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const lines: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    posted.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ id: 7 }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const run = () =>
    testsFirstReportStep({
      env: { GITHUB_TOKEN: "ghs_checks", GITHUB_REPOSITORY: "anlinguist/numu-know", GITHUB_RUN_ID: "47338648898", GLOBALHOST_PR_HEAD_SHA: SHA, ...env },
      log: (l) => lines.push(l),
      fetchImpl,
    });
  return { posted, lines, run };
}

describe("tests-first report step", () => {
  it("posts a finding as a neutral check on the head, with the summary and a link to the run", async () => {
    const h = harness({ GLOBALHOST_TESTS_FIRST_REPORT: testsFirstOutput({ code: "runner-changed", paths: ["playwright.config.ts"] }), GLOBALHOST_TESTS_FIRST_RESULT: "failure" });
    const out = await h.run();
    expect(out.reported).toBe(true);
    expect(h.posted).toHaveLength(1);
    const p = h.posted[0]!;
    expect(p.url).toBe("https://api.github.com/repos/anlinguist/numu-know/check-runs");
    expect(p.auth).toBe("Bearer ghs_checks");
    expect(p.body).toMatchObject({ name: TESTS_FIRST_CHECK, head_sha: SHA, status: "completed", conclusion: "neutral", details_url: "https://github.com/anlinguist/numu-know/actions/runs/47338648898" });
    const output = p.body.output as { title: string; summary: string };
    expect(output.title).toBe("Finding: runner-changed (report-only)");
    expect(output.summary).toContain("- `playwright.config.ts`");
    expect(output.summary).toContain("doesn't block merging");
  });

  it("posts a pass as success", async () => {
    const h = harness({ GLOBALHOST_TESTS_FIRST_REPORT: testsFirstOutput({ code: "pass" }), GLOBALHOST_TESTS_FIRST_RESULT: "success" });
    await h.run();
    expect(h.posted[0]!.body).toMatchObject({ conclusion: "success" });
  });

  it("explains a run job that left no report (an error before it judged), neutral", async () => {
    const h = harness({ GLOBALHOST_TESTS_FIRST_REPORT: "", GLOBALHOST_TESTS_FIRST_RESULT: "failure" });
    const out = await h.run();
    expect(out.reported).toBe(false);
    expect(h.posted[0]!.body).toMatchObject({ conclusion: "neutral", output: { title: "No result (report-only)" } });
    expect((h.posted[0]!.body.output as { summary: string }).summary).toContain("errored before it could judge");
  });

  it("reads a forged or malformed hand-off as no report, never as a pass or as markup", async () => {
    for (const forged of [
      JSON.stringify({ v: 1, code: "pass", extra: "<script>" }),
      JSON.stringify({ v: 1, code: "pass\n::set-output" }),
      "report=pass",
    ]) {
      const h = harness({ GLOBALHOST_TESTS_FIRST_REPORT: forged, GLOBALHOST_TESTS_FIRST_RESULT: "success" });
      await h.run();
      expect(h.posted[0]!.body.conclusion, forged).toBe("neutral");
      expect(JSON.stringify(h.posted[0]!.body), forged).not.toContain("<script>");
    }
  });

  it("refuses without a token, a repo or a head SHA, and posts nothing", async () => {
    for (const bad of [{ GITHUB_TOKEN: undefined }, { GITHUB_REPOSITORY: "../x" }, { GLOBALHOST_PR_HEAD_SHA: "main" }]) {
      const h = harness(bad);
      await expect(h.run()).rejects.toThrow();
      expect(h.posted).toEqual([]);
    }
  });

  it("leaves out the run link when the run ID isn't a number", async () => {
    const h = harness({ GITHUB_RUN_ID: "1/../../evil" });
    await h.run();
    expect(h.posted[0]!.body).not.toHaveProperty("details_url");
  });
});
