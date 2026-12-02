// Outbound fetches never follow a redirect: a token or client secret must not be replayed to wherever GitHub (or a
// spoofed response) points. Workers rejects redirect: "error" without a compatibility flag (it threw on the live
// /github/callback), so the source uses "manual" and every caller treats the 3xx it gets back as a failure.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { exchangeCode, GitHubError, GitHubReader, postComment, revokeToken } from "../src/github.js";
import { noRedirectFetch } from "../src/index.js";
import type { FetchLike } from "../src/util.js";

const redirecting = (calls: RequestInit[]): FetchLike => async (_url, init) => {
  calls.push(init ?? {});
  return new Response(null, { status: 302, headers: { location: "https://attacker.example/" } });
};

describe("outbound fetches don't follow redirects", () => {
  it('the source never uses redirect: "error" or "follow"', () => {
    const dir = join(import.meta.dirname, "..", "src");
    const src = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    expect(src).not.toMatch(/redirect:\s*"(error|follow)"/);
  });

  it("a redirected code exchange fails", async () => {
    const calls: RequestInit[] = [];
    const out = await exchangeCode(redirecting(calls), { clientId: "c", clientSecret: "s", code: "x", redirectUri: "https://mcp.example/cb", verifier: "v" });
    expect(out).toBeUndefined();
    expect(calls[0]?.redirect).toBe("manual");
  });

  it("a redirected API read or write throws, and revoke and comment report failure", async () => {
    const calls: RequestInit[] = [];
    const gh = new GitHubReader("t", redirecting(calls));
    await expect(gh.get("/user", z.object({}))).rejects.toBeInstanceOf(GitHubError);
    await expect(gh.send("POST", "/repos/o/r/issues", {}, z.object({}))).rejects.toBeInstanceOf(GitHubError);
    expect(await revokeToken(redirecting(calls), "c", "s", "t")).toBe(false);
    expect(await postComment(redirecting(calls), "t", "o/r", 1, "hi")).toBe(false);
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
  });

  it("the production fetch forces manual even when a call site asks to follow or passes a Request", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const f = noRedirectFetch(async (_i, init) => {
      seen.push(init);
      return new Response(null, { status: 302 });
    });
    await f("https://api.github.com/user", { redirect: "follow", headers: { authorization: "Bearer t" } });
    await f(new Request("https://api.github.com/user", { redirect: "follow" }));
    await f("https://api.github.com/user");
    expect(seen.map((i) => i?.redirect)).toEqual(["manual", "manual", "manual"]);
    expect(new Headers(seen[0]?.headers).get("authorization")).toBe("Bearer t");
  });
});
