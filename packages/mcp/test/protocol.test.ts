// The MCP transport and the factory-format readers.
import { describe, expect, it } from "vitest";
import { marker } from "@globalhost/dispatch";
import { latestReview, latestRunMarker, previewLinks, readFactoryYaml } from "../src/factory.js";
import { handle } from "../src/index.js";
import { ALL_TOOLS } from "../src/tools.js";
import { connect, makeEnv, makeWorld, mcp, ORIGIN, registerOwnerPasskey } from "./helpers.js";
import { FACTORY_YAML, REVIEWS } from "./fixtures/github.js";

async function session() {
  const { env } = makeEnv();
  const world = makeWorld();
  const key = await registerOwnerPasskey(env, world);
  const { access_token } = await connect(env, world, key);
  return { env, world, access: access_token };
}

describe("streamable HTTP", () => {
  it("initializes with a supported protocol version and the untrusted-text instruction", async () => {
    const { env, world, access } = await session();
    const r = (await (await mcp(env, world, access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as {
      result: { protocolVersion: string; capabilities: unknown; instructions: string };
    };
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(r.result.instructions).toContain("Read tools");
    expect(r.result.instructions).toContain("only when the owner asked");
    expect(r.result.instructions).toContain("<untrusted");
    const other = (await (await mcp(env, world, access, "initialize", { protocolVersion: "1999-01-01" })).json()) as { result: { protocolVersion: string } };
    expect(other.result.protocolVersion).toBe("2025-11-25");
  });

  it("names every tool in the instructions, each write tool in the write list, and says new_product creates nothing", async () => {
    const { env, world, access } = await session();
    const r = (await (await mcp(env, world, access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as {
      result: { instructions: string };
    };
    const text = r.result.instructions.replace(/\s+/g, " ");
    const list = (label: string) =>
      new Set(
        (new RegExp(`${label}: ([a-z_, ]+)\\.`).exec(text)?.[1] ?? "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      );
    const reads = list("Read tools");
    const writes = list("Write tools act as the owner on GitHub");
    for (const tool of ALL_TOOLS) {
      const isWrite = tool.annotations.readOnlyHint === false;
      expect(isWrite ? writes.has(tool.name) : reads.has(tool.name), `${tool.name} in the ${isWrite ? "write" : "read"} list`).toBe(true);
      expect(isWrite ? reads.has(tool.name) : writes.has(tool.name), `${tool.name} only in one list`).toBe(false);
    }
    expect(reads.size + writes.size).toBe(ALL_TOOLS.length);
    expect(text).toContain("never say a repo was created");
  });

  it("accepts notifications with 202, refuses batches, unknown methods and GET", async () => {
    const { env, world, access } = await session();
    const post = (body: unknown) =>
      handle(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json" }, body: JSON.stringify(body) }), env, world.deps);
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect((await post([{ jsonrpc: "2.0", id: 1, method: "ping" }])).status).toBe(400);
    expect(((await (await post({ jsonrpc: "2.0", id: 2, method: "resources/list" })).json()) as { error: { code: number } }).error.code).toBe(-32601);
    const get = await handle(new Request(`${ORIGIN}/mcp`, { headers: { authorization: `Bearer ${access}` } }), env, world.deps);
    expect(get.status).toBe(405);
    const huge = await post({ jsonrpc: "2.0", id: 3, method: "ping", params: { pad: "x".repeat(70_000) } });
    expect(huge.status).toBe(413);
  });

  it("rejects malformed bearer tokens", async () => {
    const { env, world } = await session();
    for (const auth of ["Bearer ", "Basic abc", "Bearer gha_mcp_not-a-real-token-but-long-enough", "bearer x"]) {
      const r = await handle(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: auth }, body: "{}" }), env, world.deps);
      expect(r.status).toBe(401);
    }
  });
});

describe("factory formats", () => {
  it("reads run markers only from the bot", () => {
    const bot = { id: 1, login: "globalhost-ai[bot]", type: "Bot" };
    const human = { id: 2, login: "globalhost-ai[bot]", type: "User" };
    const body = marker({ role: "planner", session: "sesn_1", run: "r1", costUsd: 1.25 });
    expect(latestRunMarker([{ id: 1, body, user: bot, created_at: "t" }], bot.login)).toMatchObject({ role: "planner", costUsd: 1.25 });
    expect(latestRunMarker([{ id: 1, body, user: human, created_at: "t" }], bot.login)).toBeUndefined();
  });

  it("reads the verdict dispatch renders, newest bot review first, and ignores forgeries", () => {
    expect(latestReview(REVIEWS, "globalhost-ai[bot]")).toMatchObject({ sha: "a".repeat(40), verdict: "pass", escalations: false });
    expect(latestReview(REVIEWS.slice(0, 2), "globalhost-ai[bot]")).toMatchObject({ verdict: "changes", sha: "b".repeat(40) });
    expect(latestReview([REVIEWS[1]!], "globalhost-ai[bot]")).toBeUndefined();
  });

  it("derives preview hosts only for hosted profiles and valid labels", () => {
    const info = readFactoryYaml(FACTORY_YAML)!;
    expect(previewLinks(info, 12)).toEqual(["https://numu-know-web-pr-12.globalhost.ai"]);
    expect(readFactoryYaml("product: Evil.Host\nparts: {}")).toBeUndefined();
    expect(readFactoryYaml("a: &x 1\nb: *x")).toBeUndefined();
    expect(readFactoryYaml("product: p\nparts:\n  web:\n    profile: web-app\n    preview:\n      enabled: false\n")!.parts[0]!.hostedPreview).toBe(false);
  });
});
