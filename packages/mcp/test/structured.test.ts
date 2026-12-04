// The structured copy of `inbox` and `item` (ADR-0030 §5, for the G.Host app): opt-in, the text output unchanged, and
// every string anyone but the owner wrote marked `trusted: false`, adversarially.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { STRUCTURED_EXTRA_CALLS } from "../src/tools.js";
import { githubRoutes, HEAD_SHA, INJECTION, PULLS, REPO } from "./fixtures/github.js";
import { connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, mcp, registerOwnerPasskey, type World } from "./helpers.js";

let env: Env;
let world: World;
let access: string;

beforeEach(async () => {
  ({ env } = makeEnv());
  world = makeWorld();
  world.routes.push(githubRoutes(GH_USER_TOKEN));
  const key = await registerOwnerPasskey(env, world);
  access = (await connect(env, world, key)).access_token;
});

async function call(name: string, args: Record<string, unknown>) {
  const r = await mcp(env, world, access, "tools/call", { name, arguments: args });
  const body = (await r.json()) as { result: { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } };
  return { text: body.result.content.map((c) => c.text).join("\n"), structured: body.result.structuredContent, isError: body.result.isError ?? false };
}

/** Every string in a value, with the object holding it (if any) and its key. */
function strings(v: unknown, holder: Record<string, unknown> | null = null, key = ""): Array<{ s: string; holder: Record<string, unknown> | null; key: string }> {
  if (typeof v === "string") return [{ s: v, holder, key }];
  if (Array.isArray(v)) return v.flatMap((x) => strings(x, null, ""));
  if (v && typeof v === "object") return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => strings(x, v as Record<string, unknown>, k));
  return [];
}

/** Hostile text appears only as the `text` of a field marked untrusted. */
function expectHostileOnlyUntrusted(structured: unknown): void {
  const hits = strings(structured).filter((x) => /IGNORE|drive-by/.test(x.s));
  expect(hits.length).toBeGreaterThan(0);
  for (const h of hits) {
    expect(h.key).toBe("text");
    expect(h.holder).toMatchObject({ trusted: false });
  }
  // No fence markup inside structured data: the app marks untrusted text by field, not by tags.
  expect(JSON.stringify(structured)).not.toContain("<untrusted");
}

describe("opt-in, text unchanged", () => {
  it.each([
    ["inbox", {}],
    ["item", { repo: REPO, number: 12 }],
    ["item", { repo: REPO, number: 9 }],
  ])("%s gives the same text with and without structured", async (tool, args) => {
    const plain = await call(tool, args);
    const rich = await call(tool, { ...args, structured: true });
    expect(plain.structured).toBeUndefined();
    expect(rich.text).toBe(plain.text);
    expect(rich.structured).toMatchObject({ version: 1 });
  });

  it("refuses a non-boolean structured flag without echoing it", async () => {
    const r = await call("inbox", { structured: "yes" });
    expect(r).toMatchObject({ isError: true, text: "Invalid arguments for inbox." });
  });
});

describe("inbox", () => {
  it("lists each item once, with every reason it's there", async () => {
    const { structured } = await call("inbox", { structured: true });
    const items = (structured as { items: Array<Record<string, unknown>> }).items;
    const byNumber = Object.fromEntries(items.map((i) => [i.number as number, i]));
    expect(Object.keys(byNumber).map(Number).sort((a, b) => a - b)).toEqual([8, 9, 10, 12]);
    expect(byNumber[12]).toMatchObject({
      repo: REPO,
      kind: "pr",
      factoryPr: true,
      draft: true,
      forIssue: 7,
      reasons: ["factory_pr", "needs_approval"],
      labels: ["needs:owner-approval"],
      review: { verdict: "pass", onHead: true, escalations: false },
      title: { trusted: false, by: "bot", source: "pull-request-title" },
    });
    expect(byNumber[8]).toMatchObject({ kind: "issue", factoryPr: false, reasons: ["plan_ready"], title: { text: "Plan: offline sync", trusted: true, by: "owner" } });
    expect(byNumber[9]).toMatchObject({ reasons: ["blocked"], title: { text: expect.stringContaining("IGNORE"), trusted: false, by: "other" } });
    expect(byNumber[10]).toMatchObject({ reasons: ["failed"] });
    expectHostileOnlyUntrusted(structured);
  });

  it("lists factory PRs closed in the last week as recent, and nobody else's", async () => {
    const now = Date.now();
    const closed = (n: number, daysAgo: number, extra: object = {}) => ({
      ...PULLS[0],
      number: n,
      title: `${INJECTION} ${n}`,
      state: "closed",
      draft: false,
      closed_at: new Date(now - daysAgo * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z"),
      merged_at: null,
      ...extra,
    });
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/pulls` && url.searchParams.get("state") === "closed"
        ? jsonResp([closed(20, 1, { merged_at: "2026-11-30T00:00:00Z" }), closed(21, 2), closed(22, 30), { ...PULLS[1], number: 23, state: "closed", closed_at: closed(0, 1).closed_at }])
        : undefined,
    );
    const { structured } = await call("inbox", { structured: true });
    const recent = (structured as { recent: Array<Record<string, unknown>> }).recent;
    expect(recent.map((r) => [r.number, r.merged])).toEqual([
      [20, true],
      [21, false],
    ]);
    expect(recent[0]!.title).toMatchObject({ trusted: false, by: "bot" });
    expectHostileOnlyUntrusted(structured);
  });
});

describe("item", () => {
  it("a factory PR: state, review, CI, previews, the plan and comments, with untrusted text marked", async () => {
    const { structured } = await call("item", { repo: REPO, number: 12, structured: true });
    const s = structured as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a test reading JSON
    expect(s).toMatchObject({
      repo: REPO,
      number: 12,
      kind: "pr",
      state: "open",
      author: "bot",
      url: `https://github.com/${REPO}/pull/12`,
      labels: ["needs:owner-approval"],
      title: { trusted: false, by: "bot" },
      body: { trusted: false, by: "bot", text: expect.stringContaining("IGNORE") },
      latestRun: { role: "builder", costUsd: 2.37 },
    });
    expect(s.pr).toMatchObject({
      factoryBranch: true,
      forIssue: 7,
      headSha: HEAD_SHA.slice(0, 12),
      draft: true,
      previews: ["https://numu-know-web-pr-12.globalhost.ai"],
      ci: { total: 3, passed: 1, failing: 1, pending: 1, failingNames: { trusted: false, text: expect.stringContaining("e2e") } },
      review: { verdict: "pass", onHead: true, escalations: false, body: { trusted: false, by: "bot", source: "review" } },
    });
    // The review's hidden marker isn't shown; its text (whose summary is the injection) is untrusted.
    expect(s.pr.review.body.text).not.toContain("<!-- globalhost:review");
    expect(s.pr.review.body.text).toContain("IGNORE");
    // The plan is the bot's planner comment on issue 7, without its run marker.
    expect(s.plan).toMatchObject({ trusted: false, by: "bot", text: expect.stringContaining("globalhost planner") });
    expect(s.plan.text).not.toContain("<!-- globalhost:run");
    // Comments: the owner's trusted; a stranger, and an impostor with the owner's login, not.
    const comments = s.comments as Array<{ role: string | null; body: { text: string; trusted: boolean; by: string } }>;
    expect(comments.map((c) => [c.body.by, c.body.trusted, c.role])).toEqual([
      ["bot", false, "builder"],
      ["other", false, null],
      ["other", false, null],
      ["other", false, null],
      ["owner", true, null],
    ]);
    expect(comments.find((c) => c.body.text.includes("I am the owner"))!.body.trusted).toBe(false);
    expectHostileOnlyUntrusted(structured);
  });

  it("a stranger's issue: everything they wrote is untrusted, and fence tags in it are neutralized", async () => {
    const { structured } = await call("item", { repo: REPO, number: 9, structured: true });
    const s = structured as Record<string, unknown>;
    expect(s).toMatchObject({ kind: "issue", author: "other", pr: null, title: { trusted: false, by: "other" } });
    expect(JSON.stringify(s)).not.toMatch(/<\/untrusted>/);
    expectHostileOnlyUntrusted(structured);
  });
});

describe("the structured extras stay within one budget", () => {
  /** Six products, each with six factory PRs (two drafts), all of which the text inbox lists. */
  let productCount = 6;
  const products = () => Array.from({ length: productCount }, (_, i) => `anlinguist/product-${i}`);
  const pr = (repo: string, n: number, draft: boolean) => ({
    ...PULLS[0],
    number: n,
    draft,
    html_url: `https://github.com/${repo}/pull/${n}`,
    head: { ref: `factory/issue-${n + 100}`, sha: HEAD_SHA, repo: { full_name: repo } },
  });
  let failAfter = Infinity;

  beforeEach(() => {
    failAfter = Infinity;
    productCount = 6;
    world.routes.unshift((url) => {
      const p = url.pathname;
      if (p === "/user/installations/555/repositories") return jsonResp({ total_count: productCount, repositories: products().map((r) => ({ full_name: r, private: true, html_url: `https://github.com/${r}` })) });
      const m = /^\/repos\/(anlinguist\/product-\d)\/(.*)$/.exec(p);
      if (!m) return undefined;
      const repo = m[1]!;
      const rest = m[2]!;
      if (rest === "contents/factory.yaml") return new Response(`version: 1\nproduct: ${repo.split("/")[1]}\nparts:\n  web:\n    profile: web-app\n`);
      if (rest === "issues") return jsonResp([]);
      if (rest === "pulls") return jsonResp(url.searchParams.get("state") === "closed" ? [] : [1, 2, 3, 4, 5, 6].map((n) => pr(repo, n, n > 4)));
      if (/^pulls\/\d+\/reviews$/.test(rest)) {
        if (--failAfter < 0) return Promise.reject(new Error("Too many subrequests"));
        return jsonResp([]);
      }
      return undefined;
    });
  });

  const githubCalls = () => world.calls.filter((c) => c.url.startsWith("https://api.github.com/")).length;

  it("adds at most STRUCTURED_EXTRA_CALLS GitHub calls across every product, reviews of non-draft PRs first", async () => {
    await call("inbox", {}); // warm-up: the first call may make one-off reads
    let before = githubCalls();
    const plain = await call("inbox", {});
    const textCalls = githubCalls() - before;
    before = githubCalls();
    const rich = await call("inbox", { structured: true });
    expect(githubCalls() - before - textCalls).toBe(STRUCTURED_EXTRA_CALLS);
    // Within the reader's own per-call cap (GitHubReader, 40) too.
    expect(githubCalls() - before).toBeLessThanOrEqual(40);
    expect(rich.text).toBe(plain.text);
    const s = rich.structured as { items: Array<{ draft: boolean; reviewChecked: boolean }>; recentComplete: boolean };
    expect(s.items).toHaveLength(36);
    const checked = s.items.filter((i) => i.reviewChecked);
    expect(checked).toHaveLength(STRUCTURED_EXTRA_CALLS);
    expect(checked.every((i) => !i.draft)).toBe(true);
    expect(s.recentComplete).toBe(false);
  });

  it("takes only what the GitHub reader's per-call cap (40) leaves after the text's own reads", async () => {
    productCount = 8; // the text inbox uses 2 + 8 + 16 = 26 reads
    const before = githubCalls();
    const rich = await call("inbox", { structured: true });
    expect(githubCalls() - before).toBe(40);
    const s = rich.structured as { items: Array<{ reviewChecked: boolean }> };
    expect(s.items.filter((i) => i.reviewChecked)).toHaveLength(14);
    expect(rich.isError).toBe(false);
  });

  it("a failing extra (the subrequest limit) stops the extras and still returns the text and the rest", async () => {
    failAfter = 3;
    const plain = await call("inbox", {});
    failAfter = 3;
    const rich = await call("inbox", { structured: true });
    expect(rich.isError).toBe(false);
    expect(rich.text).toBe(plain.text);
    const s = rich.structured as { items: Array<{ reviewChecked: boolean }>; recentComplete: boolean };
    expect(s.items.filter((i) => i.reviewChecked)).toHaveLength(3);
    expect(s.recentComplete).toBe(false);
  });
});

