// `globalhost dispatch verify-owner-merge` (ADR-0022 §1) against GitHub's recorded response shapes. Every refusal
// must throw (the CLI exits non-zero), and nothing in the message may name the repo.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NO_PR_RETRY_DELAYS_MS, OwnerMergeError, parseOwnerIds, verifyOwnerMergeStep } from "../src/verify-owner-merge.js";

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../core/test/fixtures/owner-merge/${name}`, import.meta.url), "utf8"));

const REPO = "example-owner/example-app";
const SHA = "3f2c9a1b7d4e5f60718293a4b5c6d7e8f9012345";
const TOKEN = "ghs_jobtoken";
const ENV = {
  GITHUB_REPOSITORY: REPO,
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_TOKEN: TOKEN,
  GLOBALHOST_OWNER_IDS: "47403803",
};

type Answer = { status: number; body?: unknown };
interface Routes {
  repo?: Answer;
  /** One answer, or one per listing (the step retries an empty list). */
  pulls?: Answer | ((attempt: number) => Answer);
  pull?: (n: number) => Answer;
}

function github(routes: Routes = {}) {
  const calls: { method: string; url: string; auth: string | null }[] = [];
  let listings = 0;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, auth: new Headers(init?.headers).get("authorization") });
    const path = url.replace("https://api.github.com", "");
    let answer: Answer = { status: 404, body: { message: "Not Found" } };
    if (path === `/repos/${REPO}`) answer = routes.repo ?? { status: 200, body: { full_name: REPO, default_branch: "main", private: true } };
    else if (path === `/repos/${REPO}/commits/${SHA}/pulls?per_page=100`) {
      const p = routes.pulls ?? { status: 200, body: fixture("commit-pulls.json") };
      answer = typeof p === "function" ? p(listings) : p;
      listings++;
    }
    else {
      const m = new RegExp(`^/repos/${REPO}/pulls/(\\d+)$`).exec(path);
      if (m) answer = routes.pull ? routes.pull(Number(m[1])) : { status: 200, body: fixture("pull-42.json") };
    }
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const run = (env: Record<string, string | undefined>, routes?: Routes) => {
  const gh = github(routes);
  const lines: string[] = [];
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);
  return { gh, lines, sleeps, result: verifyOwnerMergeStep({ env, log: (l) => lines.push(l), fetchImpl: gh.fetchImpl, sleep }) };
};

const refusedWith = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OwnerMergeError);
  expect((err as OwnerMergeError).code).toBe(code);
  // Public log: fixed text only, never the (possibly private) repo.
  expect((err as Error).message).not.toContain(REPO);
  expect((err as Error).message).not.toContain("example-app");
  return err as OwnerMergeError;
};

const pull42 = (over: Record<string, unknown>) => ({ ...(fixture("pull-42.json") as Record<string, unknown>), ...over });

describe("verifyOwnerMergeStep", () => {
  it("passes an owner-merged commit, using only GET requests with the job token", async () => {
    const { gh, lines, result } = run(ENV);
    await expect(result).resolves.toEqual({ pr: 42, sha: SHA });
    expect(gh.calls.map((c) => c.method)).toEqual(["GET", "GET", "GET"]);
    expect(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(gh.calls.map((c) => c.url)).toEqual([
      `https://api.github.com/repos/${REPO}`,
      `https://api.github.com/repos/${REPO}/commits/${SHA}/pulls?per_page=100`,
      `https://api.github.com/repos/${REPO}/pulls/42`,
    ]);
    expect(lines.join("\n")).not.toContain(REPO);
  });

  it("refuses a direct push (no PR for the commit), after asking again twice", async () => {
    const { gh, sleeps, result } = run(ENV, { pulls: { status: 200, body: [] } });
    await refusedWith(result, "no-pull-request");
    expect(gh.calls.filter((c) => c.url.includes("/commits/"))).toHaveLength(3);
    expect(sleeps).toEqual([...NO_PR_RETRY_DELAYS_MS]);
  });

  it("passes when GitHub lists the merge's PR only on a retry", async () => {
    const { sleeps, result } = run(ENV, { pulls: (n) => (n < 2 ? { status: 200, body: [] } : { status: 200, body: fixture("commit-pulls.json") }) });
    await expect(result).resolves.toEqual({ pr: 42, sha: SHA });
    expect(sleeps).toHaveLength(2);
  });

  it("doesn't retry any other refusal", async () => {
    const open = (fixture("commit-pulls.json") as Record<string, unknown>[]).map((p) => ({ ...p, state: "open", merged_at: null }));
    const { gh, sleeps, result } = run(ENV, { pulls: { status: 200, body: open } });
    await refusedWith(result, "not-merged");
    expect(sleeps).toEqual([]);
    expect(gh.calls.filter((c) => c.url.includes("/commits/"))).toHaveLength(1);
  });

  it.each([["workflow_dispatch"], ["workflow_run"], ["pull_request_target"], ["schedule"], [undefined]])("refuses a job started by %s, not a push", async (event) => {
    const { gh, result } = run({ ...ENV, GITHUB_EVENT_NAME: event });
    await refusedWith(result, "not-push");
    expect(gh.calls.filter((c) => c.url.includes("/pulls"))).toEqual([]);
  });

  it("refuses a push on top of a merged commit (its merge commit is the parent)", async () => {
    const parentMerge = (fixture("commit-pulls.json") as Record<string, unknown>[]).map((p) => ({ ...p, merge_commit_sha: "1".repeat(40) }));
    await refusedWith(run(ENV, { pulls: { status: 200, body: parentMerge } }).result, "merge-commit-mismatch");
  });

  it("refuses an unmerged PR", async () => {
    const open = (fixture("commit-pulls.json") as Record<string, unknown>[]).map((p) => ({ ...p, state: "open", merged_at: null }));
    await refusedWith(run(ENV, { pulls: { status: 200, body: open } }).result, "not-merged");
  });

  it("refuses a PR the list calls merged but the full PR doesn't", async () => {
    await refusedWith(run(ENV, { pull: () => ({ status: 200, body: pull42({ merged: false }) }) }).result, "not-merged");
  });

  it.each([
    ["the factory's bot", { id: 200000001, type: "Bot", login: "globalhost-ai[bot]" }],
    ["another user", { id: 12345, type: "User", login: "someone" }],
    ["a bot that carries the owner's ID", { id: 47403803, type: "Bot", login: "x[bot]" }],
  ])("refuses a merge by %s", async (_n, mergedBy) => {
    await refusedWith(run(ENV, { pull: () => ({ status: 200, body: pull42({ merged_by: mergedBy }) }) }).result, "not-merged-by-owner");
  });

  it("refuses when the full PR's merge commit disagrees with the list", async () => {
    await refusedWith(run(ENV, { pull: () => ({ status: 200, body: pull42({ merge_commit_sha: "2".repeat(40) }) }) }).result, "merge-commit-mismatch");
  });

  it("passes when one of several candidates was merged by the owner", async () => {
    const two = [...(fixture("commit-pulls.json") as Record<string, unknown>[]), { ...(fixture("commit-pulls.json") as Record<string, unknown>[])[0]!, number: 43 }];
    const { result } = run(ENV, {
      pulls: { status: 200, body: two },
      pull: (n) => ({ status: 200, body: n === 42 ? pull42({ merged_by: { id: 1, type: "User" } }) : pull42({ number: 43 }) }),
    });
    await expect(result).resolves.toEqual({ pr: 43, sha: SHA });
  });

  it.each([
    ["reading the repo", { repo: { status: 500 } }],
    ["listing the commit's PRs", { pulls: { status: 403 } }],
    ["reading the PR", { pull: () => ({ status: 404 }) }],
  ] as [string, Routes][])("fails closed when GitHub errors while %s", async (_n, routes) => {
    const err = await refusedWith(run(ENV, routes).result, "github-error");
    expect(err.message).toMatch(/HTTP \d{3}/);
  });

  it.each([
    ["a list that isn't one", { pulls: { status: 200, body: { message: "weird" } } }],
    ["a list entry without a base", { pulls: { status: 200, body: [{ number: 42, state: "closed", merged_at: "x", merge_commit_sha: SHA }] } }],
    ["a repo without a default branch", { repo: { status: 200, body: { full_name: REPO } } }],
    ["a full PR about another number", { pull: () => ({ status: 200, body: pull42({ number: 99 }) }) }],
  ] as [string, Routes][])("fails closed on a malformed answer: %s", async (_n, routes) => {
    await refusedWith(run(ENV, routes).result, "malformed-response");
  });

  it("refuses a full page of PRs rather than paging", async () => {
    const one = (fixture("commit-pulls.json") as Record<string, unknown>[])[0]!;
    const page = Array.from({ length: 100 }, (_, i) => ({ ...one, number: i + 1 }));
    await refusedWith(run(ENV, { pulls: { status: 200, body: page } }).result, "too-many-pull-requests");
  });

  it("refuses a job that isn't on the default branch", async () => {
    await refusedWith(run({ ...ENV, GITHUB_REF: "refs/heads/factory/issue-41" }).result, "not-default-branch");
    await refusedWith(run({ ...ENV, GITHUB_REF: "refs/pull/42/merge" }).result, "not-default-branch");
    await refusedWith(run({ ...ENV, GITHUB_REF: undefined }).result, "not-default-branch");
  });

  it.each([
    ["no owner IDs", { GLOBALHOST_OWNER_IDS: "" }],
    ["an owner login instead of an ID", { GLOBALHOST_OWNER_IDS: "anlinguist" }],
    ["an owner ID list with a gap", { GLOBALHOST_OWNER_IDS: "47403803,,1" }],
    ["a negative owner ID", { GLOBALHOST_OWNER_IDS: "-47403803" }],
    ["no token", { GITHUB_TOKEN: undefined }],
    ["a short SHA", { GITHUB_SHA: SHA.slice(0, 7) }],
    ["no SHA", { GITHUB_SHA: undefined }],
    ["a repo with a path in it", { GITHUB_REPOSITORY: "example-owner/example-app/../x" }],
  ])("refuses bad input before calling GitHub: %s", async (_n, over) => {
    const { gh, result } = run({ ...ENV, ...over });
    await refusedWith(result, "bad-input");
    expect(gh.calls).toEqual([]);
  });
});

describe("parseOwnerIds", () => {
  it("reads one or several IDs", () => {
    expect(parseOwnerIds("47403803")).toEqual([47403803]);
    expect(parseOwnerIds("47403803, 5")).toEqual([47403803, 5]);
  });
  it.each(["", " ", "0", "1e3", "12345678901234567", "1;2"])("refuses %j", (raw) => {
    expect(() => parseOwnerIds(raw)).toThrow(OwnerMergeError);
  });
});
