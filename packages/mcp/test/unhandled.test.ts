// An uncaught error is a fixed 500, never Cloudflare's 1101, and its log line carries only the error's class name.
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeHandle } from "../src/index.js";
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
});
