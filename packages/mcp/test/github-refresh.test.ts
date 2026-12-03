// The owner's GitHub token refresh (ADR-0021 §3, amended 2026-12-03), against recorded-style token-endpoint answers:
// refresh before expiry and after a 401, single-flight across concurrent calls, rotation, theft detection when GitHub
// rejects the refresh token, lifetime binding to the MCP grants and the admin call, AAD separation, and no tokens in logs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { revokeGrantUnlessNewer } from "../src/ghsession.js";
import { refreshUserToken } from "../src/github.js";
import { McpState, StateLogic, stateClient, type EncryptedToken } from "../src/state.js";
import { open, seal, sealTokens } from "../src/tokenbox.js";
import { githubRoutes } from "./fixtures/github.js";
import {
  ADMIN_SECRET,
  Browser,
  callTool,
  connect,
  GH_USER_TOKEN,
  githubState,
  jsonResp,
  makeEnv,
  makeWorld,
  MemoryStorage,
  registerOwnerPasskey,
  tokenRequest,
  type SoftPasskey,
  type World,
} from "./helpers.js";

const KEY = new Uint8Array(Buffer.alloc(32, 7));
const FIRST_REFRESH = "ghr_TESTREFRESH000000000000000000000000";
const NEW_TOKEN = "ghu_TESTTOKENrefresh0000000000000000000";
const NEW_REFRESH = "ghr_TESTREFRESHnext00000000000000000000";
const pair = (access = NEW_TOKEN, refresh = NEW_REFRESH) =>
  jsonResp({ access_token: access, token_type: "bearer", expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600 });

let env: Env;
let storage: MemoryStorage;
let world: World;
let access: string;
let mcpRefresh: string;
/** The user token the fake GitHub API accepts. */
let valid: string;
let pending: Array<Promise<unknown>>;
let passkey: SoftPasskey;

beforeEach(async () => {
  ({ env, storage } = makeEnv());
  world = makeWorld();
  valid = GH_USER_TOKEN;
  pending = [];
  world.deps.waitUntil = (p) => void pending.push(p);
  world.routes.push((url, init) => githubRoutes(valid)(url, init));
  passkey = await registerOwnerPasskey(env, world);
  const t = await connect(env, world, passkey);
  access = t.access_token;
  mcpRefresh = t.refresh_token;
});

afterEach(() => {
  vi.useRealTimers();
});

const sealed = () => storage.map.get("ghtoken") as EncryptedToken | undefined;
const apiCalls = () => world.calls.filter((c) => c.url.startsWith("https://api.github.com"));

/** Moves the clock on, keeping the MCP grant alive (its access token lasts 1 hour). */
async function later(seconds: number): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + seconds * 1000);
  const r = await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: mcpRefresh });
  const t = (await r.json()) as { access_token: string; refresh_token: string };
  access = t.access_token;
  mcpRefresh = t.refresh_token;
}

describe("refresh", () => {
  it("refreshes a user token within 5 minutes of expiry, stores the rotated pair, and uses the new token", async () => {
    world.onRefresh = () => pair();
    valid = NEW_TOKEN;
    await later(8 * 3600 - 240);
    const gen = sealed()!.gen!;
    const r = await callTool(env, world, access, "products");
    expect(r.isError).toBe(false);
    expect(world.refreshCalls).toEqual([FIRST_REFRESH]);
    const s = sealed()!;
    expect(s.gen).toBe(gen + 1);
    expect(await open(KEY, "access", s)).toBe(NEW_TOKEN);
    expect(await open(KEY, "refresh", s.refresh!)).toBe(NEW_REFRESH);
    expect(s.exp - Math.floor(Date.now() / 1000)).toBe(28800);
    expect(apiCalls().every((c) => c.auth === `Bearer ${NEW_TOKEN}` || c.url.endsWith("/user"))).toBe(true);
    // The request that refreshed sent the client id and secret and the old refresh token, nothing else.
    const body = new URLSearchParams(world.calls.find((c) => c.body?.includes("grant_type=refresh_token"))!.body!);
    expect([...body.keys()].sort()).toEqual(["client_id", "client_secret", "grant_type", "refresh_token"]);
  });

  it("doesn't refresh a token with more than 5 minutes left", async () => {
    await later(8 * 3600 - 600);
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
    expect(world.refreshCalls).toEqual([]);
  });

  it("uses each rotated refresh token exactly once, in order", async () => {
    await later(8 * 3600 + 10);
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
    await later(8 * 3600 + 10);
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
    expect(world.refreshCalls).toEqual([FIRST_REFRESH, "ghr_TESTROTATED1".padEnd(40, "0")]);
    expect(await open(KEY, "refresh", sealed()!.refresh!)).toBe("ghr_TESTROTATED2".padEnd(40, "0"));
  });

  it("on a 401, refreshes once and retries the call once", async () => {
    // GitHub stopped accepting the stored token early (say it was revoked); the refresh token still works.
    valid = NEW_TOKEN;
    world.onRefresh = () => pair();
    const before = apiCalls().length;
    const r = await callTool(env, world, access, "products");
    expect(r.isError).toBe(false);
    expect(world.refreshCalls).toEqual([FIRST_REFRESH]);
    const calls = apiCalls().slice(before);
    expect(calls[0]!.auth).toBe(`Bearer ${GH_USER_TOKEN}`);
    expect(calls.slice(1).every((c) => c.auth === `Bearer ${NEW_TOKEN}`)).toBe(true);
  });

  it("a 401 the refresh doesn't fix drops only the user token, keeping the fresh refresh token, with no loop (review L6)", async () => {
    world.routes.unshift((url) => (url.origin === "https://api.github.com" ? jsonResp({ message: "Bad credentials" }, 401) : undefined));
    const before = apiCalls().length;
    const r = await callTool(env, world, access, "products");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("GitHub refused the server's sign-in token");
    expect(r.text).toContain("/signin");
    expect(apiCalls().length - before).toBe(2);
    expect(world.refreshCalls).toHaveLength(1);
    const s = sealed()!;
    expect(s.exp).toBe(0);
    expect(await open(KEY, "refresh", s.refresh!)).toBe("ghr_TESTROTATED1".padEnd(40, "0"));
    // The next call renews from the kept refresh token (one refresh per call, never a loop within one).
    world.routes.shift();
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
    expect(world.refreshCalls).toEqual([FIRST_REFRESH, "ghr_TESTROTATED1".padEnd(40, "0")]);
  });

  it("a 401 with no live refresh token ends the sign-in", async () => {
    const s = sealed()!;
    delete s.refresh;
    storage.map.set("ghtoken", s);
    world.routes.unshift((url) => (url.origin === "https://api.github.com" ? jsonResp({ message: "Bad credentials" }, 401) : undefined));
    const r = await callTool(env, world, access, "products");
    expect(r.text).toContain("GitHub no longer accepts the server's sign-in");
    expect(sealed()).toBeUndefined();
    expect(world.refreshCalls).toEqual([]);
  });

  it("the refresh runs under waitUntil, so a client disconnect can't cut it off mid-rotation (review M1)", async () => {
    await later(8 * 3600 + 10);
    const before = pending.length;
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
    expect(pending.length).toBeGreaterThan(before);
    await expect(Promise.all(pending.slice(before))).resolves.toBeDefined();
  });

  it("an answer lost after the request was sent marks the record uncertain; a rejection then is a broken chain, not theft (review M1)", async () => {
    world.onRefresh = () => Promise.reject(new TypeError("network connection lost"));
    await later(8 * 3600 + 10);
    expect((await callTool(env, world, access, "products")).text).toContain("couldn't renew");
    expect(sealed()!.uncertain).toBe(true);
    world.onRefresh = () => jsonResp({ error: "bad_refresh_token" });
    const r = await callTool(env, world, access, "products");
    expect(r.text).toContain("an earlier renewal's answer from GitHub was lost");
    expect(r.text).not.toContain("authorizations");
    expect(storage.map.get("ghwipe")).toMatchObject({ reason: "chain_broken" });
    await Promise.all(pending);
    expect(world.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    expect((await callTool(env, world, access, "status")).text).toContain("answer from GitHub was lost");
  });

  it("an answer that says the token wasn't used (bad client credentials, a bare 401) isn't uncertain and isn't theft (review L4)", async () => {
    for (const answer of [() => jsonResp({ error: "incorrect_client_credentials" }), () => jsonResp({ message: "Bad credentials" }, 401)]) {
      world.onRefresh = answer;
      await later(8 * 3600 + 10);
      expect((await callTool(env, world, access, "products")).text).toContain("couldn't renew");
      expect(sealed()!.uncertain).toBeUndefined();
      world.onRefresh = undefined;
      expect((await callTool(env, world, access, "products")).isError).toBe(false);
    }
  });

  it("single-flight: two concurrent calls with an expired token refresh once and both succeed", async () => {
    valid = NEW_TOKEN;
    world.onRefresh = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return pair();
    };
    await later(8 * 3600 + 10);
    const [a, b] = await Promise.all([callTool(env, world, access, "products"), callTool(env, world, access, "inbox")]);
    expect(a.isError).toBe(false);
    expect(b.isError).toBe(false);
    expect(world.refreshCalls).toEqual([FIRST_REFRESH]);
    expect(await open(KEY, "refresh", sealed()!.refresh!)).toBe(NEW_REFRESH);
  });

  it("single-flight: concurrent 401s refresh once", async () => {
    valid = NEW_TOKEN;
    world.onRefresh = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return pair();
    };
    const results = await Promise.all([1, 2, 3].map(() => callTool(env, world, access, "products")));
    expect(results.map((r) => r.isError)).toEqual([false, false, false]);
    expect(world.refreshCalls).toHaveLength(1);
  });

  it("a transient token-endpoint failure keeps the tokens, releases the lease, and says to try again", async () => {
    world.onRefresh = () => new Response("bad gateway", { status: 502 });
    await later(8 * 3600 + 10);
    const r = await callTool(env, world, access, "products");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("couldn't renew its GitHub sign-in just now");
    expect(sealed()).toBeDefined();
    expect(storage.map.has("ghlease")).toBe(false);
    world.onRefresh = undefined;
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
    expect(world.refreshCalls).toHaveLength(2);
  });
});

describe("theft detection: GitHub rejects the refresh token", () => {
  const REJECTED_ANSWERS: Array<[string, () => Response]> = [
    ["bad_refresh_token", () => jsonResp({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." })],
    ["invalid_grant", () => jsonResp({ error: "invalid_grant" })],
    ["bad_refresh_token with HTTP 400", () => jsonResp({ error: "bad_refresh_token" }, 400)],
  ];

  for (const [name, answer] of REJECTED_ANSWERS) {
    it(`${name}: wipes both tokens, records why, and every call says so without retrying`, async () => {
      world.onRefresh = answer;
      await later(8 * 3600 + 10);
      const before = apiCalls().length;
      const r = await callTool(env, world, access, "products");
      expect(r.isError).toBe(true);
      expect(r.text).toContain("GitHub rejected the server's refresh token");
      expect(r.text).toContain("the globalhost-owner App's authorization was revoked at GitHub, or the token was used elsewhere");
      expect(r.text).toContain("If you didn't revoke it, revoke it now at https://github.com/settings/apps/authorizations");
      expect(r.text).not.toContain("another device");
      expect(r.text).toContain("https://mcp.globalhost.ai/signin");
      expect(sealed()).toBeUndefined();
      expect(storage.map.get("ghwipe")).toMatchObject({ reason: "refresh_rejected" });
      expect(world.logs).toContainEqual(expect.objectContaining({ step: "github_refresh", outcome: "refused", reason: "refresh_rejected" }));
      // No retry loop: the next calls don't touch GitHub at all and say the same thing.
      const again = await callTool(env, world, access, "inbox");
      expect(again.text).toBe(r.text);
      expect(world.refreshCalls).toHaveLength(1);
      expect(apiCalls().length).toBe(before);
      expect((await callTool(env, world, access, "status")).text).toContain("GitHub rejected the server's refresh token");
    });
  }

  it("after a 401: one API call, one refresh attempt, then the fixed message; our still-live user token deletes the authorization, ending a thief's chain (review M2)", async () => {
    valid = NEW_TOKEN;
    world.onRefresh = () => jsonResp({ error: "bad_refresh_token" });
    const before = apiCalls().length;
    const r = await callTool(env, world, access, "products");
    expect(r.text).toContain("GitHub rejected the server's refresh token");
    expect(apiCalls().length - before).toBe(1);
    expect(world.refreshCalls).toHaveLength(1);
    expect(sealed()).toBeUndefined();
    await Promise.all(pending);
    expect(world.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/grant") && c.body?.includes(GH_USER_TOKEN))).toHaveLength(1);
    expect(world.logs).toContainEqual(expect.objectContaining({ step: "refresh_rejected_github", outcome: "ok", reason: "github_token_revoked" }));
  });

  it("a rejection with our user token already expired can't revoke at GitHub (the owner must)", async () => {
    world.onRefresh = () => jsonResp({ error: "bad_refresh_token" });
    await later(8 * 3600 + 10);
    await callTool(env, world, access, "products");
    await Promise.all(pending);
    expect(world.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/grant"))).toEqual([]);
  });

  it("a fresh /signin replaces both tokens and clears the warning", async () => {
    world.onRefresh = () => jsonResp({ error: "bad_refresh_token" });
    await later(8 * 3600 + 10);
    await callTool(env, world, access, "products");
    world.onRefresh = undefined;
    const b = new Browser(env, world);
    const s = await b.request("/signin");
    expect((await b.request(`/github/callback?code=ok&state=${githubState(s)}`)).status).toBe(200);
    expect(storage.map.has("ghwipe")).toBe(false);
    expect(await open(KEY, "refresh", sealed()!.refresh!)).toBe(FIRST_REFRESH);
    expect((await callTool(env, world, access, "products")).isError).toBe(false);
  });

  it("an expired refresh token asks for a fresh sign-in without calling GitHub", async () => {
    const s = sealed()!;
    s.refresh!.exp = Math.floor(Date.now() / 1000) + 60;
    storage.map.set("ghtoken", s);
    await later(8 * 3600 + 10);
    const r = await callTool(env, world, access, "products");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("The server's GitHub sign-in has expired");
    expect(r.text).not.toContain("8 hours");
    expect(r.text).toContain("/signin");
    expect(world.refreshCalls).toEqual([]);
  });

  it("no tokens at all asks for a sign-in", async () => {
    storage.map.delete("ghtoken");
    const r = await callTool(env, world, access, "products");
    expect(r.text).toContain("The server isn't signed in to GitHub");
  });
});

describe("lifetime binding", () => {
  it("revoke-all with an expired user token refreshes once to get a live one, then deletes the whole authorization at GitHub", async () => {
    world.onRefresh = () => pair();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 9 * 3600_000);
    const r = await new Browser(env, world, "203.0.113.50").request("/admin/revoke-all", { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
    expect(await r.json()).toMatchObject({ githubToken: "revoked", grantsRevoked: 1 });
    expect(sealed()).toBeUndefined();
    expect(world.refreshCalls).toEqual([FIRST_REFRESH]);
    const del = world.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/grant"));
    expect(del).toHaveLength(1);
    expect(del[0]!.body).toContain(NEW_TOKEN);
  });

  it("revoke-all ends a refresh in flight: its result isn't stored", async () => {
    const logic = new StateLogic(storage);
    const gen = sealed()!.gen!;
    const go = await logic.beginGitHubRefresh(gen, "lease-a");
    expect(go.status).toBe("go");
    await logic.revokeAll();
    const next = await sealTokens(KEY, { token: NEW_TOKEN, exp: 1, login: "x", refresh: { token: NEW_REFRESH, exp: 2 } });
    expect(await logic.finishGitHubRefresh("lease-a", next)).toBe(false);
    expect(sealed()).toBeUndefined();
  });

  it("replaying a rotated MCP refresh token revokes the grant, wipes the GitHub tokens and revokes them at GitHub", async () => {
    const old = mcpRefresh;
    await later(60);
    const r = await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: old });
    expect(r.status).toBe(400);
    expect(sealed()).toBeUndefined();
    expect(storage.map.get("ghwipe")).toMatchObject({ reason: "grant_reused" });
    await Promise.all(pending);
    expect(world.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/grant") && c.body?.includes(GH_USER_TOKEN))).toHaveLength(1);
    expect(world.logs).toContainEqual(expect.objectContaining({ step: "grant_end_github", outcome: "ok" }));
  });

  it("the last MCP grant expiring takes the GitHub tokens with it", async () => {
    // The Durable Object keeps the real clock, so the grant's 7 days are moved instead.
    const g = storage.map.get("grant:claude-ai") as { refreshExp: number };
    g.refreshExp = Math.floor(Date.now() / 1000) - 1;
    const r = await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: mcpRefresh });
    expect(r.status).toBe(400);
    expect(sealed()).toBeUndefined();
    expect(storage.map.get("ghwipe")).toMatchObject({ reason: "grant_expired" });
  });

  it("a background revoke for a dropped grant is skipped when a newer sign-in already exists (review L5)", async () => {
    const old = sealed()!;
    const b = new Browser(env, world);
    const s = await b.request("/signin");
    await b.request(`/github/callback?code=ok&state=${githubState(s)}`);
    const ctx = { cfg: loadConfig(env), state: stateClient(env.STATE), deps: world.deps };
    expect(await revokeGrantUnlessNewer(ctx, old, "grant_end")).toBe("skipped");
    expect(world.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/grant"))).toEqual([]);
    // Without a newer sign-in, the same record is revoked.
    storage.map.delete("ghtoken");
    expect(await revokeGrantUnlessNewer(ctx, old, "grant_end")).toBe("revoked");
  });

  it("a refresh that lands after the admin revoke deletes the authorization with its new token; the response says one was in flight (review L7/L8)", async () => {
    await later(8 * 3600 + 10);
    let adminBody: Record<string, unknown> | undefined;
    world.onRefresh = async () => {
      if (world.refreshCalls.length === 1) {
        const r = await new Browser(env, world, "203.0.113.50").request("/admin/revoke-all", { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
        adminBody = (await r.json()) as Record<string, unknown>;
        return pair();
      }
      // The admin call's own refresh: GitHub already rotated the token for the call above.
      return jsonResp({ error: "bad_refresh_token" });
    };
    const res = await callTool(env, world, access, "products");
    expect(res.isError).toBe(true);
    expect(adminBody).toMatchObject({ refreshInFlight: true });
    await Promise.all(pending);
    expect(sealed()).toBeUndefined();
    expect(world.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/grant") && c.body?.includes(NEW_TOKEN))).toHaveLength(1);
  });

  it("a new grant replacing the old one keeps the fresh GitHub sign-in it came with", async () => {
    // connect() signs in to GitHub again and replaces the client's grant.
    await connect(env, world, passkey);
    expect(sealed()).toBeDefined();
    expect(storage.map.has("ghwipe")).toBe(false);
  });
});

describe("state: the grant alarm (review M3)", () => {
  async function setup(now: { t: number }) {
    const st = new MemoryStorage();
    const logic = new StateLogic(st, () => now.t);
    await logic.putGitHubToken(await sealTokens(KEY, { token: "a", exp: now.t / 1000 + 10, login: "o", refresh: { token: "r", exp: now.t / 1000 + 1e7 } }));
    await logic.issueGrant("claude-ai");
    return { st, logic };
  }

  it("minting a grant sets the alarm for when its refresh token lapses", async () => {
    const now = { t: 1_000_000_000_000 };
    const { st } = await setup(now);
    expect(st.alarm).toBe((now.t / 1000 + 7 * 24 * 3600 + 1) * 1000);
  });

  it("once no grant is live, the alarm drops the lapsed grants and deletes the GitHub tokens", async () => {
    const now = { t: 1_000_000_000_000 };
    const { st, logic } = await setup(now);
    now.t += 7 * 24 * 3600_000 + 2000;
    await logic.onAlarm();
    expect(st.map.has("grant:claude-ai")).toBe(false);
    expect(st.map.has("ghtoken")).toBe(false);
    expect(st.map.get("ghwipe")).toMatchObject({ reason: "grant_expired" });
  });

  it("with another grant still live, it reschedules instead", async () => {
    const now = { t: 1_000_000_000_000 };
    const { st, logic } = await setup(now);
    now.t += 3 * 24 * 3600_000;
    await logic.issueGrant("other-client");
    now.t += 4 * 24 * 3600_000 + 2000;
    await logic.onAlarm();
    expect(st.map.has("grant:claude-ai")).toBe(false);
    expect(st.map.has("ghtoken")).toBe(true);
    expect(st.alarm).toBe((1_000_000_000 + 3 * 24 * 3600 + 7 * 24 * 3600 + 1) * 1000);
  });

  it("keeps a sign-in made after the last grant lapsed (a /signin, or a connection in progress)", async () => {
    const now = { t: 1_000_000_000_000 };
    const { st, logic } = await setup(now);
    now.t += 8 * 24 * 3600_000;
    await logic.putGitHubToken(await sealTokens(KEY, { token: "b", exp: now.t / 1000 + 10, login: "o" }));
    await logic.onAlarm();
    expect(st.map.has("ghtoken")).toBe(true);
  });

  it("McpState.alarm runs it", async () => {
    const st = new MemoryStorage();
    const dobj = new McpState({ storage: st });
    await expect(dobj.alarm()).resolves.toBeUndefined();
  });
});

describe("state: the refresh lease", () => {
  it("one holder at a time; a stale generation is told to re-read; an abandoned lease is taken over after 30 s", async () => {
    let now = 1_000_000_000_000;
    const st = new MemoryStorage();
    const logic = new StateLogic(st, () => now);
    const t = await sealTokens(KEY, { token: "a", exp: now / 1000 + 10, login: "o", refresh: { token: "r", exp: now / 1000 + 1000 } });
    await logic.putGitHubToken(t);
    expect((await logic.beginGitHubRefresh(1, "A")).status).toBe("go");
    expect((await logic.beginGitHubRefresh(1, "B")).status).toBe("busy");
    expect((await logic.beginGitHubRefresh(0, "B")).status).toBe("changed");
    now += 31_000;
    expect((await logic.beginGitHubRefresh(1, "B")).status).toBe("go");
    // A's late result is refused; B's is stored as the next generation.
    expect(await logic.finishGitHubRefresh("A", t)).toBe(false);
    expect(await logic.finishGitHubRefresh("B", t)).toBe(2);
    expect((await logic.getGitHubToken())!.gen).toBe(2);
    expect((await logic.beginGitHubRefresh(1, "C")).status).toBe("changed");
  });

  it("begin marks the record uncertain until the outcome is known; a known 'not used' clears it, a lost answer keeps it (review M1)", async () => {
    const st = new MemoryStorage();
    const logic = new StateLogic(st, () => 1_000_000_000_000);
    await logic.putGitHubToken(await sealTokens(KEY, { token: "a", exp: 1_000_000_010, login: "o", refresh: { token: "r", exp: 1_000_001_000 } }));
    const go = await logic.beginGitHubRefresh(1, "A");
    expect(go.status === "go" && go.token.uncertain).toBeFalsy();
    // A Worker that dies here (or whose store fails) leaves this mark behind.
    expect((await logic.getGitHubToken())!.uncertain).toBe(true);
    await logic.finishGitHubRefresh("A", null, undefined, false);
    expect((await logic.getGitHubToken())!.uncertain).toBeUndefined();
    await logic.beginGitHubRefresh(1, "B");
    await logic.finishGitHubRefresh("B", null, undefined, true);
    const go2 = await logic.beginGitHubRefresh(1, "C");
    expect(go2.status === "go" && go2.token.uncertain).toBe(true);
  });

  it("generations keep rising across a wipe, so a sign-in after one is always newer", async () => {
    const st = new MemoryStorage();
    const logic = new StateLogic(st);
    const t = await sealTokens(KEY, { token: "a", exp: 1, login: "o" });
    await logic.putGitHubToken(t);
    await logic.putGitHubToken(t);
    await logic.wipeGitHubToken("grant_reused");
    await logic.putGitHubToken(t);
    expect((await logic.getGitHubToken())!.gen).toBe(3);
  });

  it("a lapsed refresh token can't be leased", async () => {
    const st = new MemoryStorage();
    const logic = new StateLogic(st, () => 2_000_000_000_000);
    await logic.putGitHubToken(await sealTokens(KEY, { token: "a", exp: 1, login: "o", refresh: { token: "r", exp: 2 } }));
    expect((await logic.beginGitHubRefresh(1, "A")).status).toBe("gone");
  });
});

describe("tokenbox: AAD separation", () => {
  it("an access-token ciphertext doesn't open as a refresh token, nor the reverse", async () => {
    const a = await seal(KEY, "access", "ghu_secret");
    const r = await seal(KEY, "refresh", "ghr_secret");
    expect(await open(KEY, "access", a)).toBe("ghu_secret");
    expect(await open(KEY, "refresh", r)).toBe("ghr_secret");
    expect(await open(KEY, "refresh", a)).toBeUndefined();
    expect(await open(KEY, "access", r)).toBeUndefined();
  });

  it("a stored record with its boxes swapped is wiped as undecryptable, without a call to GitHub", async () => {
    const s = sealed()!;
    storage.map.set("ghtoken", { ...s, refresh: { iv: s.iv, ct: s.ct, exp: s.refresh!.exp } });
    await later(8 * 3600 + 10);
    const r = await callTool(env, world, access, "products");
    expect(r.isError).toBe(true);
    expect(world.refreshCalls).toEqual([]);
    expect(storage.map.get("ghwipe")).toMatchObject({ reason: "undecryptable" });
  });
});

describe("the token endpoint's answers are validated", () => {
  const call = (resp: Response | Error) =>
    refreshUserToken(async () => (resp instanceof Error ? Promise.reject(resp) : resp), { clientId: "c", clientSecret: "s", refreshToken: "r" });

  it("accepts only a full pair", async () => {
    expect(await call(pair())).toMatchObject({ ok: true, tokens: { token: NEW_TOKEN, expiresIn: 28800, refresh: { token: NEW_REFRESH, expiresIn: 15897600 } } });
    expect(await call(jsonResp({ access_token: NEW_TOKEN, token_type: "bearer", expires_in: 28800 }))).toEqual({ ok: false, kind: "uncertain" });
    expect(await call(jsonResp({ access_token: 5 }))).toEqual({ ok: false, kind: "uncertain" });
    expect(await call(new Response("<html>", { status: 200 }))).toEqual({ ok: false, kind: "uncertain" });
  });

  it("caps lifetimes at GitHub's own (8 hours, 6 months), whatever the answer says", async () => {
    const r = await call(jsonResp({ access_token: "a", token_type: "bearer", expires_in: 10 ** 9, refresh_token: "b", refresh_token_expires_in: 10 ** 9 }));
    expect(r).toMatchObject({ ok: true, tokens: { expiresIn: 28800, refresh: { expiresIn: 15897600 } } });
  });

  it("classifies errors: rejected only on GitHub's error field, never a bare status (review L4)", async () => {
    expect(await call(jsonResp({ error: "bad_refresh_token" }))).toEqual({ ok: false, kind: "rejected" });
    expect(await call(jsonResp({ error: "invalid_grant" }))).toEqual({ ok: false, kind: "rejected" });
    expect(await call(jsonResp({ error: "bad_refresh_token" }, 401))).toEqual({ ok: false, kind: "rejected" });
    expect(await call(jsonResp({ message: "Bad credentials" }, 401))).toEqual({ ok: false, kind: "refused" });
    expect(await call(jsonResp({ error: "incorrect_client_credentials" }))).toEqual({ ok: false, kind: "refused" });
    expect(await call(jsonResp({}, 503))).toEqual({ ok: false, kind: "uncertain" });
    expect(await call(new TypeError("network"))).toEqual({ ok: false, kind: "uncertain" });
  });
});

describe("no tokens in logs or tool output", () => {
  it("across refresh, a 401 retry, a rejection and the admin call", async () => {
    world.onRefresh = () => pair();
    valid = NEW_TOKEN;
    await later(8 * 3600 + 10);
    const outputs: string[] = [];
    outputs.push((await callTool(env, world, access, "products")).text);
    outputs.push((await callTool(env, world, access, "status")).text);
    valid = "ghu_TESTTOKENelse000000000000000000000";
    world.onRefresh = () => jsonResp({ error: "bad_refresh_token" });
    outputs.push((await callTool(env, world, access, "products")).text);
    await new Browser(env, world, "203.0.113.50").request("/admin/revoke-all", { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
    const text = world.rawLogs.join("\n") + outputs.join("\n");
    for (const secret of [GH_USER_TOKEN, NEW_TOKEN, FIRST_REFRESH, NEW_REFRESH, "ghr_", "ghu_"]) expect(text).not.toContain(secret);
    expect(world.logs).toContainEqual(expect.objectContaining({ event: "oauth", step: "github_refresh", outcome: "ok" }));
  });
});
