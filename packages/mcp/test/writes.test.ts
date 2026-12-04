// The write tools (P25-03, ADR-0021 §4, §7, §8), adversarially: pause fails closed, only products, only factory
// items, a shared write budget, strict input, and no untrusted text in any result.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { FACTORY_YAML, githubRoutes, HEAD_SHA, INJECTION, OLD_SHA, PULLS, REPO, REVIEWS } from "./fixtures/github.js";
import { defang } from "../src/writes.js";
import { callTool, connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, mcp, OWNER_ID, registerOwnerPasskey, type World } from "./helpers.js";

const MIRROR = "https://storage.googleapis.com/globalhost-public/pause.json";

let env: Env;
let world: World;
let access: string;
let mirror: () => Response | Promise<Response>;
let writes: Array<{ method: string; path: string; body: unknown }>;

beforeEach(async () => {
  ({ env } = makeEnv({ PAUSE_MIRROR_URL: MIRROR }));
  world = makeWorld();
  mirror = () => jsonResp({ paused: false });
  writes = [];
  world.routes.push(
    (url) => (url.toString() === MIRROR ? mirror() : undefined),
    (url, init) => {
      const method = init.method ?? "GET";
      if (url.origin !== "https://api.github.com" || method === "GET") return undefined;
      // The grant notice and other non-tool writes aren't configured here, so every write is a tool's.
      writes.push({ method, path: url.pathname, body: JSON.parse(String(init.body)) });
      if (method === "POST" && url.pathname === `/repos/${REPO}/issues`) return jsonResp({ number: 77, title: "echo me", html_url: "x" }, 201);
      if (method === "POST" && url.pathname.endsWith("/labels")) return jsonResp([{ name: "factory:plan" }]);
      if (method === "POST" && url.pathname.endsWith("/comments")) return jsonResp({ id: 1, body: "echo" }, 201);
      if (method === "PATCH") return jsonResp({ number: 1, state: "closed" });
      return jsonResp({ message: "no" }, 404);
    },
    githubRoutes(GH_USER_TOKEN),
  );
  const key = await registerOwnerPasskey(env, world);
  access = (await connect(env, world, key)).access_token;
});

const githubCalls = () => world.calls.filter((c) => c.url.startsWith("https://api.github.com/repos/"));

describe("tools/list", () => {
  it("lists the write tools with honest annotations", async () => {
    const r = (await (await mcp(env, world, access, "tools/list")).json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> };
    };
    const byName = Object.fromEntries(r.result.tools.map((t) => [t.name, t.annotations]));
    expect(Object.keys(byName)).toEqual(["products", "inbox", "item", "status", "read_file", "list_files", "search_code", "file_idea", "plan", "build", "steer", "discard", "fix_review", "ship", "share_preview", "revoke_share", "new_product", "start_product"]);
    for (const w of ["file_idea", "plan", "build", "steer", "discard", "fix_review"]) expect(byName[w]!.readOnlyHint).toBe(false);
    expect(byName.discard!.destructiveHint).toBe(true);
    expect(byName.steer!.destructiveHint).toBe(false);
    expect(byName.ship!.readOnlyHint).toBe(false);
    expect(byName.share_preview!.readOnlyHint).toBe(false);
    expect(byName.revoke_share!.destructiveHint).toBe(true);
  });
});

describe("each write is one GitHub operation", () => {
  it("file_idea opens an issue and echoes only its number", async () => {
    const r = await callTool(env, world, access, "file_idea", { repo: REPO, title: INJECTION, body: `body ${INJECTION}` });
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`Opened issue ${REPO}#77`);
    expect(r.text).not.toContain("IGNORE");
    expect(r.text).not.toContain("echo me");
    expect(writes).toEqual([{ method: "POST", path: `/repos/${REPO}/issues`, body: { title: INJECTION, body: `body ${INJECTION}` } }]);
  });

  it.each([
    ["plan", "factory:plan"],
    ["build", "factory:build"],
  ])("%s labels an open issue", async (tool, label) => {
    const r = await callTool(env, world, access, tool, { repo: REPO, number: 8 });
    expect(r.isError).toBe(false);
    expect(writes).toEqual([{ method: "POST", path: `/repos/${REPO}/issues/8/labels`, body: { labels: [label] } }]);
    expect(r.text).toContain("tainted");
  });

  it("build again: accepts a failed issue and an in-review issue whose PR was closed, through the same guards", async () => {
    // #10 is factory:failed, #7 factory:in-review (the app offers "Build again" there only once no factory PR is open).
    for (const n of [10, 7]) expect((await callTool(env, world, access, "build", { repo: REPO, number: n })).isError, String(n)).toBe(false);
    expect(writes).toEqual([
      { method: "POST", path: `/repos/${REPO}/issues/10/labels`, body: { labels: ["factory:build"] } },
      { method: "POST", path: `/repos/${REPO}/issues/7/labels`, body: { labels: ["factory:build"] } },
    ]);
  });

  it("steer comments on a factory PR and on a factory issue", async () => {
    expect((await callTool(env, world, access, "steer", { repo: REPO, number: 12, body: "Make it bigger." })).isError).toBe(false);
    expect((await callTool(env, world, access, "steer", { repo: REPO, number: 9, body: "Answer: yes." })).isError).toBe(false);
    expect(writes.map((w) => w.path)).toEqual([`/repos/${REPO}/issues/12/comments`, `/repos/${REPO}/issues/9/comments`]);
  });

  it("refuses a steer holding a machine record, which the trust gate would ignore, and writes nothing", async () => {
    for (const body of ["Fix the banner.\n<!-- globalhost:share id=abc -->", "<!--GlobalHost:run 5 -->"]) {
      const r = await callTool(env, world, access, "steer", { repo: REPO, number: 12, body });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("factory record marker");
    }
    expect(writes).toEqual([]);
    // Prose that merely names the prefix still steers.
    expect((await callTool(env, world, access, "steer", { repo: REPO, number: 12, body: "Rename the globalhost: prefix." })).isError).toBe(false);
  });

  it("discard closes a factory issue as not planned, and a factory PR", async () => {
    await callTool(env, world, access, "discard", { repo: REPO, number: 10 });
    await callTool(env, world, access, "discard", { repo: REPO, number: 12 });
    expect(writes).toEqual([
      { method: "PATCH", path: `/repos/${REPO}/issues/10`, body: { state: "closed", state_reason: "not_planned" } },
      { method: "PATCH", path: `/repos/${REPO}/issues/12`, body: { state: "closed" } },
    ]);
  });

  it("makes a fixed, small number of GitHub calls", async () => {
    const before = githubCalls().length;
    await callTool(env, world, access, "steer", { repo: REPO, number: 12, body: "x" });
    // factory.yaml, the issue, the PR, the comment (installation reads are /user/..., counted separately).
    expect(githubCalls().length - before).toBe(4);
  });
});

describe("pause fails closed", () => {
  const refusedWithoutGitHub = async (expected: string) => {
    const before = githubCalls().length;
    const r = await callTool(env, world, access, "plan", { repo: REPO, number: 8 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(expected);
    expect(githubCalls().length).toBe(before);
    expect(writes).toEqual([]);
  };

  it("refuses while paused", async () => {
    mirror = () => jsonResp({ paused: true });
    await refusedWithoutGitHub("paused");
  });

  it.each([
    ["unreachable", () => Promise.reject(new Error("network"))],
    ["a 503", () => new Response("down", { status: 503 })],
    ["a 404", () => new Response("NoSuchKey", { status: 404 })],
    ["malformed JSON", () => new Response("{paused")],
    ["a string flag", () => jsonResp({ paused: "false" })],
    ["extra fields", () => jsonResp({ paused: false, note: "x" })],
    ["oversized", () => new Response(`{"paused":false,"x":"${"a".repeat(2000)}"}`)],
  ])("treats a mirror that's %s as paused", async (_n, resp) => {
    mirror = resp as () => Response;
    await refusedWithoutGitHub("treated as paused");
  });

  it("refuses when the mirror isn't configured", async () => {
    env = { ...env, PAUSE_MIRROR_URL: "" };
    await refusedWithoutGitHub("isn't configured");
  });

  it("doesn't block reads", async () => {
    mirror = () => jsonResp({ paused: true });
    expect((await callTool(env, world, access, "item", { repo: REPO, number: 8 })).isError).toBe(false);
  });
});

describe("only products, only factory items", () => {
  it("refuses a repo the App isn't installed on (or without factory.yaml)", async () => {
    const r = await callTool(env, world, access, "file_idea", { repo: "anlinguist/notes", title: "x" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("isn't a product");
    const other = await callTool(env, world, access, "plan", { repo: "someone/else", number: 1 });
    expect(other.text).toContain("isn't a product");
    expect(writes).toEqual([]);
  });

  it("refuses a repo whose factory.yaml isn't valid", async () => {
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/contents/factory.yaml` ? new Response("product: [") : undefined));
    expect((await callTool(env, world, access, "plan", { repo: REPO, number: 8 })).text).toContain("isn't a product");
  });

  it("refuses plan/build on a PR or a closed issue", async () => {
    expect((await callTool(env, world, access, "build", { repo: REPO, number: 12 })).text).toContain("is a PR");
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/issues/8`
        ? jsonResp({ number: 8, title: "t", state: "closed", html_url: "x", user: null, labels: [], updated_at: "2026-11-30T00:00:00Z" })
        : undefined,
    );
    expect((await callTool(env, world, access, "plan", { repo: REPO, number: 8 })).text).toContain("isn't open");
    expect(writes).toEqual([]);
  });

  it("refuses steer and discard on a non-factory issue or a fork's factory-named PR", async () => {
    world.routes.unshift(
      (url) =>
        url.pathname === `/repos/${REPO}/issues/14`
          ? jsonResp({ number: 14, title: "t", state: "open", html_url: "x", user: { id: 31337, login: "drive-by", type: "User" }, labels: [{ name: "factory:in-review" }], pull_request: { url: "x" }, updated_at: "2026-11-30T00:00:00Z" })
          : undefined,
      (url) =>
        url.pathname === `/repos/${REPO}/pulls/14`
          ? jsonResp({ number: 14, title: "t", state: "open", html_url: "x", user: { id: 31337, login: "drive-by", type: "User" }, head: { ref: "factory/issue-8", sha: "c".repeat(40), repo: { full_name: "drive-by/numu-know" } }, base: { ref: "main" } })
          : undefined,
    );
    for (const [tool, number] of [
      ["steer", 13],
      ["discard", 13],
      ["steer", 14],
      ["discard", 14],
    ] as const) {
      const r = await callTool(env, world, access, tool, { repo: REPO, number, ...(tool === "steer" ? { body: "x" } : {}) });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/isn't a factory (issue|PR)/);
    }
    expect(writes).toEqual([]);
  });
});

describe("strict input", () => {
  it.each([
    ["an oversized title", "file_idea", { repo: REPO, title: "t".repeat(257) }],
    ["an oversized body", "file_idea", { repo: REPO, title: "t", body: "b".repeat(8001) }],
    ["a multi-line title", "file_idea", { repo: REPO, title: "a\nb" }],
    ["a blank title", "file_idea", { repo: REPO, title: "   " }],
    ["a bidi override", "file_idea", { repo: REPO, title: "safe\u202etxt.exe" }],
    ["a control character", "steer", { repo: REPO, number: 12, body: "hi\u0007" }],
    ["an oversized steer", "steer", { repo: REPO, number: 12, body: "x".repeat(8001) }],
    ["an empty steer", "steer", { repo: REPO, number: 12, body: " " }],
    ["an extra key", "plan", { repo: REPO, number: 8, label: "approved:deps" }],
    ["a bad repo", "plan", { repo: "../../user", number: 8 }],
    ["a fractional number", "discard", { repo: REPO, number: 1.5 }],
    ["a string number", "discard", { repo: REPO, number: "12" }],
    ["a label on fix_review", "fix_review", { repo: REPO, number: 12, label: "factory:build" }],
    ["a missing number on fix_review", "fix_review", { repo: REPO }],
  ])("refuses %s before any call, without echoing it", async (_n, tool, args) => {
    const before = world.calls.length;
    const r = await callTool(env, world, access, tool, args);
    expect(r).toEqual({ isError: true, text: `Invalid arguments for ${tool}.` });
    expect(world.calls.length).toBe(before);
  });
});

describe("the shared write budget", () => {
  it("allows 30 writes an hour across all tools, then refuses", async () => {
    const tools = [
      ["plan", { repo: REPO, number: 8 }],
      ["steer", { repo: REPO, number: 12, body: "x" }],
      ["file_idea", { repo: REPO, title: "t" }],
    ] as const;
    for (let i = 0; i < 30; i++) {
      const [tool, args] = tools[i % 3]!;
      expect((await callTool(env, world, access, tool, args)).isError).toBe(false);
    }
    const r = await callTool(env, world, access, "discard", { repo: REPO, number: 10 });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("write limit");
    expect(writes).toHaveLength(30);
    expect(world.logs.at(-1)).toMatchObject({ event: "tool", tool: "discard", outcome: "rate_limited" });
  });

  it("fails closed when the budget can't be checked", async () => {
    const real = env.STATE;
    env = {
      ...env,
      STATE: {
        idFromName: real.idFromName,
        get: (id) => ({
          fetch: async (req) => {
            const body = (await req.clone().json()) as { op: string; args: unknown[] };
            if (body.op === "rateLimit" && body.args[0] === "writes:all") return new Response(null, { status: 500 });
            return real.get(id).fetch(req);
          },
        }),
      },
    };
    const r = await callTool(env, world, access, "plan", { repo: REPO, number: 8 });
    expect(r.isError).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe("no untrusted text in write results or logs", () => {
  it("results and logs carry no titles, bodies or GitHub text", async () => {
    const outputs = [
      await callTool(env, world, access, "steer", { repo: REPO, number: 9, body: INJECTION }),
      await callTool(env, world, access, "discard", { repo: REPO, number: 9 }),
      await callTool(env, world, access, "steer", { repo: REPO, number: 13, body: INJECTION }),
      await callTool(env, world, access, "file_idea", { repo: REPO, title: INJECTION }),
    ].map((r) => r.text);
    // Issue 9's title is the injection (a stranger's issue with factory:blocked): never echoed.
    for (const t of [...outputs, ...world.rawLogs]) expect(t).not.toContain("IGNORE");
  });
});

describe("review fixes (#72)", () => {
  const issueRoute = (number: number, extra: object) => (url: URL) =>
    url.pathname === `/repos/${REPO}/issues/${number}`
      ? jsonResp({ number, title: "t", state: "open", html_url: "x", labels: [], updated_at: "2026-11-30T00:00:00Z", ...extra })
      : undefined;
  const STRANGER = { id: 31337, login: "drive-by", type: "User" };

  it("plan/build refuse a stranger's issue", async () => {
    for (const tool of ["plan", "build"]) {
      const r = await callTool(env, world, access, tool, { repo: REPO, number: 13 });
      expect(r).toMatchObject({ isError: true });
      expect(r.text).toContain("wasn't opened by the owner or the factory");
    }
    expect(writes).toEqual([]);
  });

  it("plan refuses a stranger's issue whose factory label a stranger applied, or whose events can't be read", async () => {
    // Issue 9 is a stranger's, labelled factory:blocked; no events route: unreadable.
    expect((await callTool(env, world, access, "plan", { repo: REPO, number: 9 })).text).toContain("wasn't opened by the owner");
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/issues/9/events` ? jsonResp([{ event: "labeled", actor: STRANGER, label: { name: "factory:blocked" } }]) : undefined,
    );
    expect((await callTool(env, world, access, "plan", { repo: REPO, number: 9 })).text).toContain("wasn't opened by the owner");
    // A login that matches the owner's but an id that doesn't: still refused.
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/issues/9/events`
        ? jsonResp([{ event: "labeled", actor: { id: 4242, login: "anlinguist", type: "User" }, label: { name: "factory:blocked" } }])
        : undefined,
    );
    expect((await callTool(env, world, access, "plan", { repo: REPO, number: 9 })).text).toContain("wasn't opened by the owner");
    expect(writes).toEqual([]);
  });

  it("plan allows a stranger's issue the owner put in the factory, and a bot-opened issue", async () => {
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/issues/9/events`
        ? jsonResp([{ event: "labeled", actor: { id: OWNER_ID, login: "anlinguist", type: "User" }, label: { name: "factory:blocked" } }])
        : undefined,
    );
    expect((await callTool(env, world, access, "plan", { repo: REPO, number: 9 })).isError).toBe(false);
    world.routes.unshift(issueRoute(30, { user: { id: 900001, login: "globalhost-ai[bot]", type: "Bot" } }));
    expect((await callTool(env, world, access, "build", { repo: REPO, number: 30 })).isError).toBe(false);
    expect(writes.map((w) => w.path)).toEqual([`/repos/${REPO}/issues/9/labels`, `/repos/${REPO}/issues/30/labels`]);
  });

  const HOSTILE = [
    "cc @anlinguist @org/security-team and @dependabot",
    "see other/repo#12, Other-Org/Some.Repo#3 and org/repo@0123abc",
    "https://github.com/someone/else/issues/9 and [link](https://GitHub.com/a/b/pull/2)",
    "fixes #4",
  ].join("\n");
  /** What GitHub would treat as a mention, a cross-repo reference or a github.com link, after defanging. */
  const live = (t: string) => [
    ...(t.match(/@[A-Za-z0-9_-]/g) ?? []),
    ...(t.match(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d/g) ?? []),
    ...(t.match(/github\.com\//gi) ?? []),
  ];

  it("defangs mentions and cross-repo references, keeping same-repo #N", () => {
    expect(live(HOSTILE).length).toBeGreaterThan(5);
    const out = defang(HOSTILE);
    expect(live(out)).toEqual([]);
    expect(out).toContain("fixes #4");
  });

  it("steer and file_idea post defanged text", async () => {
    await callTool(env, world, access, "steer", { repo: REPO, number: 12, body: HOSTILE });
    await callTool(env, world, access, "file_idea", { repo: REPO, title: "ping @anlinguist about other/repo#1", body: HOSTILE });
    expect(writes).toHaveLength(2);
    const posted = writes.flatMap((w) => Object.values(w.body as Record<string, string>));
    for (const t of posted) expect(live(t)).toEqual([]);
    expect((writes[0]!.body as { body: string }).body).toContain("fixes #4");
  });

  it("refuses a public repo with a factory.yaml that isn't in the App's installation", async () => {
    world.routes.unshift((url) => (url.pathname === "/repos/someone/public-product/contents/factory.yaml" ? new Response(FACTORY_YAML) : undefined));
    const r = await callTool(env, world, access, "file_idea", { repo: "someone/public-product", title: "x" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("isn't in the globalhost-owner App's installation");
    expect(world.logs.at(-1)).toMatchObject({ outcome: "refused", reason: "not_installed" });
    expect(writes).toEqual([]);
  });
});

describe("fix_review (ADR-0027 §3)", () => {
  const route = (path: string, body: unknown) => (url: URL) => (url.pathname === path ? jsonResp(body) : undefined);
  const reviews = (list: unknown[]) => world.routes.unshift(route(`/repos/${REPO}/pulls/12/reviews`, list));
  /** The bot's review of the current head, asking for changes (the fixture's own head review passes). */
  const CHANGES = { ...REVIEWS[2], body: REVIEWS[2]!.body.replace("**pass**", "**changes**") };
  beforeEach(() => {
    reviews([REVIEWS[0], REVIEWS[1], CHANGES]);
  });

  it("adds factory:fix-review to an open factory PR the factory reviewed at its head, and echoes nothing GitHub said", async () => {
    const r = await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 });
    expect(r.isError).toBe(false);
    expect(writes).toEqual([{ method: "POST", path: `/repos/${REPO}/issues/12/labels`, body: { labels: ["factory:fix-review"] } }]);
    expect(r.text).toContain(`Added factory:fix-review to PR ${REPO}#12`);
    expect(r.text).toContain("tainted");
    // The review's summary is the injection: never echoed.
    expect(r.text).not.toContain("IGNORE");
  });

  it("refuses an issue", async () => {
    const r = await callTool(env, world, access, "fix_review", { repo: REPO, number: 8 });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("applies to factory PRs");
    expect(writes).toEqual([]);
  });

  it("refuses a fork's PR with a factory-named branch, and a bot PR from a non-factory branch", async () => {
    world.routes.unshift(
      route(`/repos/${REPO}/issues/14`, { number: 14, title: "t", state: "open", html_url: "x", user: { id: 31337, login: "drive-by", type: "User" }, labels: [], pull_request: { url: "x" }, updated_at: "2026-11-30T00:00:00Z" }),
      route(`/repos/${REPO}/pulls/14`, PULLS[1]),
    );
    expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 14 })).text).toContain("isn't a factory PR");
    world.routes.unshift(
      route(`/repos/${REPO}/pulls/12`, { number: 12, title: "t", state: "open", html_url: "x", user: { login: "globalhost-ai[bot]", id: 900001, type: "Bot" }, head: { ref: "feature/x", sha: HEAD_SHA, repo: { full_name: REPO } }, base: { ref: "main" } }),
    );
    expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 })).text).toContain("isn't a factory PR");
    expect(writes).toEqual([]);
  });

  it("refuses a closed PR, read from either the issue or the PR", async () => {
    world.routes.unshift(route(`/repos/${REPO}/issues/12`, { number: 12, title: "t", state: "closed", html_url: "x", user: null, labels: [], pull_request: { url: "x" }, updated_at: "2026-11-30T00:00:00Z" }));
    expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 })).text).toContain("isn't open");
    world.routes.shift();
    world.routes.unshift(
      route(`/repos/${REPO}/pulls/12`, { number: 12, title: "t", state: "closed", merged: true, html_url: "x", user: { login: "globalhost-ai[bot]", id: 900001, type: "Bot" }, head: { ref: "factory/issue-7", sha: HEAD_SHA, repo: { full_name: REPO } }, base: { ref: "main" } }),
    );
    expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 })).text).toContain("isn't open");
    expect(writes).toEqual([]);
  });

  it("refuses a PR with no factory review, counting a stranger's forged verdict as none", async () => {
    reviews([]);
    const none = await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 });
    expect(none).toMatchObject({ isError: true });
    expect(none.text).toContain("no factory review yet");
    world.routes.shift();
    reviews([REVIEWS[1]]);
    expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 })).text).toContain("no factory review yet");
    expect(world.logs.at(-1)).toMatchObject({ tool: "fix_review", outcome: "refused", reason: "no_review" });
    expect(writes).toEqual([]);
  });

  it("refuses when the factory's newest review is of an older head", async () => {
    reviews([REVIEWS[0], REVIEWS[1]]);
    const r = await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 });
    expect(r.text).toContain("hasn't reviewed the current head");
    expect(r.text).not.toContain(OLD_SHA.slice(0, 12));
    expect(writes).toEqual([]);
  });

  it("refuses while paused, before any GitHub call", async () => {
    mirror = () => jsonResp({ paused: true });
    const before = githubCalls().length;
    const r = await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("paused");
    expect(githubCalls().length).toBe(before);
    expect(writes).toEqual([]);
  });

  it("refuses a repo that isn't a product", async () => {
    expect((await callTool(env, world, access, "fix_review", { repo: "someone/else", number: 12 })).text).toContain("isn't a product");
    expect(writes).toEqual([]);
  });

  it("spends the shared write budget", async () => {
    for (let i = 0; i < 30; i++) expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 })).isError).toBe(false);
    expect((await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 })).text).toContain("write limit");
    expect(writes).toHaveLength(30);
  });
});

describe("fix_review: nothing to fix", () => {
  const route = (path: string, body: unknown) => (url: URL) => (url.pathname === path ? jsonResp(body) : undefined);

  it("refuses a passing review of the head, before spending the write budget", async () => {
    // The fixture's newest bot review is a pass of the head.
    const r = await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("passed, so there's nothing to fix");
    expect(writes).toEqual([]);
    expect(world.logs.at(-1)).toMatchObject({ tool: "fix_review", outcome: "refused", reason: "review_passed" });
  });

  it("refuses a PR that already has factory:fix-review, before spending the write budget", async () => {
    world.routes.unshift(
      route(`/repos/${REPO}/issues/12`, { number: 12, title: "t", state: "open", html_url: "x", user: null, labels: [{ name: "factory:fix-review" }], pull_request: { url: "x" }, updated_at: "2026-11-30T00:00:00Z" }),
    );
    const r = await callTool(env, world, access, "fix_review", { repo: REPO, number: 12 });
    expect(r.text).toContain("already has factory:fix-review");
    expect(writes).toEqual([]);
    // Neither refusal used the budget: 30 real writes still go through.
    for (let i = 0; i < 30; i++) expect((await callTool(env, world, access, "steer", { repo: REPO, number: 12, body: "x" })).isError).toBe(false);
  });
});
