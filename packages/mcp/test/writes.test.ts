// The write tools (P25-03, ADR-0021 §4, §7, §8), adversarially: pause fails closed, only products, only factory
// items, a shared write budget, strict input, and no untrusted text in any result.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { githubRoutes, INJECTION, REPO } from "./fixtures/github.js";
import { callTool, connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, mcp, registerOwnerPasskey, type World } from "./helpers.js";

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
    expect(Object.keys(byName)).toEqual(["products", "inbox", "item", "status", "file_idea", "plan", "build", "steer", "discard"]);
    for (const w of ["file_idea", "plan", "build", "steer", "discard"]) expect(byName[w]!.readOnlyHint).toBe(false);
    expect(byName.discard!.destructiveHint).toBe(true);
    expect(byName.steer!.destructiveHint).toBe(false);
    expect(byName.ship).toBeUndefined();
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

  it("steer comments on a factory PR and on a factory issue", async () => {
    expect((await callTool(env, world, access, "steer", { repo: REPO, number: 12, body: "Make it bigger." })).isError).toBe(false);
    expect((await callTool(env, world, access, "steer", { repo: REPO, number: 9, body: "Answer: yes." })).isError).toBe(false);
    expect(writes.map((w) => w.path)).toEqual([`/repos/${REPO}/issues/12/comments`, `/repos/${REPO}/issues/9/comments`]);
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
    // factory.yaml, the issue, the PR, the comment.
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
