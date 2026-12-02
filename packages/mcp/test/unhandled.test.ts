// An uncaught error is a fixed 500, never Cloudflare's 1101, and its log line carries only the error's class name.
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { productionDeps, safeHandle } from "../src/index.js";
import { makeEnv, makeWorld, ORIGIN } from "./helpers.js";

const brokenState = () => {
  const { env } = makeEnv();
  env.STATE = { idFromName: (n) => n, get: () => ({ fetch: () => Promise.reject(new TypeError("boom https://x/?code=secret")) }) };
  return env;
};

describe("uncaught errors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a browser page gets a 500 error page, and the structured log has no message text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = makeWorld();
    const res = await safeHandle(new Request(`${ORIGIN}/setup`), brokenState(), world.deps);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Something went wrong");
    expect(world.logs).toContainEqual({ event: "unhandled", outcome: "error", reason: "TypeError" });
    expect(JSON.stringify(world.logs)).not.toContain("secret");
  });

  it("an API caller gets JSON", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = makeWorld();
    const res = await safeHandle(
      new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token&refresh_token=x&client_id=claude-ai" }),
      brokenState(),
      world.deps,
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "server_error" });
  });

  it("logs the class name of the factory's own errors, and 'unknown' for a thrown non-Error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { GitHubError } = await import("../src/github.js");
    for (const [thrown, reason] of [[new GitHubError("/user", 500), "GitHubError"], ["a string", "unknown"]] as const) {
      const { env } = makeEnv();
      env.STATE = { idFromName: (n) => n, get: () => ({ fetch: () => Promise.reject(thrown) }) };
      const world = makeWorld();
      expect((await safeHandle(new Request(`${ORIGIN}/setup`), env, world.deps)).status).toBe(500);
      expect(world.logs).toContainEqual({ event: "unhandled", outcome: "error", reason });
    }
  });

  it("GETs to /mcp and /.well-known get JSON, not a page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await safeHandle(new Request(`${ORIGIN}/mcp`), brokenState(), makeWorld().deps);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("the Worker's entry point uses safeHandle and the redirect-refusing fetch", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await worker.fetch(new Request(`${ORIGIN}/setup`), brokenState(), { waitUntil: () => {} });
    expect(res.status).toBe(500);
    expect(err).toHaveBeenCalled();
    const seen: (RequestInit | undefined)[] = [];
    const deps = productionDeps({ waitUntil: () => {} }, async (_i, init) => {
      seen.push(init);
      return new Response(null, { status: 302 });
    });
    await deps.fetch("https://api.github.com/user", { redirect: "follow" });
    expect(seen[0]?.redirect).toBe("manual");
  });
});
