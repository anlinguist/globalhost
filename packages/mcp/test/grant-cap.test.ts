// A client's hard grant cap (`max_grant_s`, ADR-0030 §3): enforced here on the server, so a copy of the client's
// tokens can't be refreshed past it, no token outlives it, and a grant the client dropped lapses at it instead of
// keeping the owner's GitHub sign-in alive for a rolling 7 days.
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { ACCESS_TTL_S, REFRESH_TTL_S, StateLogic } from "../src/state.js";
import { sealTokens } from "../src/tokenbox.js";
import { makeEnv, MemoryStorage } from "./helpers.js";

const KEY = new Uint8Array(Buffer.alloc(32, 7));
const CAP = 8 * 3600;
const T0 = 1_000_000_000_000;

async function setup() {
  const now = { t: T0 };
  const st = new MemoryStorage();
  const logic = new StateLogic(st, () => now.t);
  await logic.putGitHubToken(await sealTokens(KEY, { token: "a", exp: T0 / 1000 + 10, login: "o", refresh: { token: "r", exp: T0 / 1000 + 1e7 } }));
  const advance = (s: number) => (now.t += s * 1000);
  return { now, st, logic, advance };
}

const grantOf = (st: MemoryStorage, client: string) => st.map.get(`grant:${client}`) as { accessExp: number; refreshExp: number; endsAt?: number } | undefined;

describe("state: a capped grant", () => {
  it("refreshes until the cap, never past it, and the last tokens end at the cap", async () => {
    const { st, logic, advance } = await setup();
    const first = await logic.issueGrant("ghost-app", CAP);
    expect(first.expiresIn).toBe(ACCESS_TTL_S);
    expect(grantOf(st, "ghost-app")).toMatchObject({ endsAt: T0 / 1000 + CAP, refreshExp: T0 / 1000 + CAP });
    let rt = first.refreshToken;
    for (let hour = 1; hour < 8; hour++) {
      advance(3600 - 30);
      const r = await logic.refresh("ghost-app", rt);
      expect(r.ok, `hour ${hour}`).toBe(true);
      if (!r.ok) return;
      rt = r.tokens.refreshToken;
      // Each rotation keeps the same end: refreshing doesn't extend the grant.
      expect(grantOf(st, "ghost-app")!.refreshExp).toBe(T0 / 1000 + CAP);
      expect(grantOf(st, "ghost-app")!.accessExp).toBeLessThanOrEqual(T0 / 1000 + CAP);
    }
    // A refresh half an hour before the cap: its access token runs only to the cap, and says so.
    advance(CAP - 1800 - 7 * (3600 - 30));
    const last = await logic.refresh("ghost-app", rt);
    expect(last.ok).toBe(true);
    if (!last.ok) return;
    expect(grantOf(st, "ghost-app")!.accessExp).toBe(T0 / 1000 + CAP);
    expect(last.tokens.expiresIn).toBe(1800);
    expect(await logic.checkAccess(last.tokens.accessToken)).toBeDefined();
    // At the cap the access token stops working and a refresh ends the grant.
    advance(1800);
    expect(await logic.checkAccess(last.tokens.accessToken)).toBeUndefined();
    expect(await logic.refresh("ghost-app", last.tokens.refreshToken)).toMatchObject({ ok: false, reason: "expired" });
    expect(st.map.has("grant:ghost-app")).toBe(false);
  });

  it("a refresh 8 hours after the exchange is refused, however recently the grant rotated", async () => {
    const { st, logic, advance } = await setup();
    const first = await logic.issueGrant("ghost-app", CAP);
    advance(CAP - 1);
    const r = await logic.refresh("ghost-app", first.refreshToken);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    advance(1);
    expect(await logic.refresh("ghost-app", r.tokens.refreshToken)).toMatchObject({ ok: false, reason: "expired" });
    // No other grant was live: the GitHub sign-in ends with it (ADR-0021 §3, 2026-12-03).
    expect(st.map.has("ghtoken")).toBe(false);
    expect(st.map.get("ghwipe")).toMatchObject({ reason: "grant_expired" });
  });

  it("an orphaned capped grant stops counting as live at the cap, so it can't hold the GitHub sign-in for 7 days", async () => {
    const { st, logic, advance } = await setup();
    await logic.issueGrant("claude-ai");
    advance(3600);
    await logic.issueGrant("ghost-app", CAP);
    // The capped grant's alarm comes first.
    expect(st.alarm).toBe((T0 / 1000 + 3600 + CAP + 1) * 1000);
    // Claude's grant lapses (7 days, unrefreshed); the app's was dropped by the app long ago and never refreshed.
    advance(REFRESH_TTL_S);
    await logic.onAlarm();
    expect(st.map.has("grant:ghost-app")).toBe(false);
    expect(st.map.has("grant:claude-ai")).toBe(false);
    expect(st.map.has("ghtoken")).toBe(false);
  });

  it("an orphaned capped grant is dropped by the alarm at its cap; Claude's live grant keeps the sign-in", async () => {
    const { st, logic, advance } = await setup();
    await logic.issueGrant("claude-ai");
    await logic.issueGrant("ghost-app", CAP);
    advance(CAP + 2);
    await logic.onAlarm();
    expect(st.map.has("grant:ghost-app")).toBe(false);
    expect(st.map.has("grant:claude-ai")).toBe(true);
    expect(st.map.has("ghtoken")).toBe(true);
    expect(st.alarm).toBe((T0 / 1000 + REFRESH_TTL_S + 1) * 1000);
  });

  it("without a cap a grant is unchanged: 1-hour access, 7-day rolling refresh", async () => {
    const { st, logic, advance } = await setup();
    const first = await logic.issueGrant("claude-ai");
    expect(grantOf(st, "claude-ai")).toEqual(expect.not.objectContaining({ endsAt: expect.anything() }));
    advance(CAP + 3600);
    const r = await logic.refresh("claude-ai", first.refreshToken);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tokens.expiresIn).toBe(ACCESS_TTL_S);
    expect(grantOf(st, "claude-ai")!.refreshExp).toBe(T0 / 1000 + CAP + 3600 + REFRESH_TTL_S);
  });
});

describe("config: max_grant_s", () => {
  const clients = (c: Record<string, unknown>) => JSON.stringify({ "ghost-app": { name: "G.Host app", redirect_uris: ["https://app.globalhost.ai/oauth/callback"], ...c } });

  it("accepts whole seconds from 10 minutes to 7 days", () => {
    for (const v of [600, CAP, REFRESH_TTL_S]) {
      const cfg = loadConfig(makeEnv({ MCP_CLIENTS: clients({ max_grant_s: v }) }).env);
      expect(cfg.clients.get("ghost-app")!.max_grant_s).toBe(v);
    }
    expect(loadConfig(makeEnv({ MCP_CLIENTS: clients({}) }).env).clients.get("ghost-app")!.max_grant_s).toBeUndefined();
  });

  it("refuses anything else (fails closed)", () => {
    for (const v of [0, -1, 599, REFRESH_TTL_S + 1, 3600.5, "28800", null, true, 1e308]) {
      expect(() => loadConfig(makeEnv({ MCP_CLIENTS: clients({ max_grant_s: v }) }).env), String(v)).toThrow("MCP_CLIENTS");
    }
  });
});

describe("wrangler.jsonc: MCP_CLIENTS", () => {
  it("loads, and registers the G.Host chat backend with no grant cap and no push devices (ADR-0024)", async () => {
    const { readFileSync } = await import("node:fs");
    const w = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    const raw = /"MCP_CLIENTS": "((?:[^"\\]|\\.)*)"/.exec(w)![1]!;
    const cfg = loadConfig(makeEnv({ MCP_CLIENTS: JSON.parse(`"${raw}"`) as string }).env);
    expect([...cfg.clients.keys()].sort()).toEqual(["claude-ai", "ghost-app", "globalhost-ghost"]);
    const ghost = cfg.clients.get("globalhost-ghost")!;
    expect(ghost).toEqual({ id: "globalhost-ghost", name: "G.Host chat", redirect_uris: ["https://app.globalhost.ai/api/ghost/oauth/callback"] });
    expect(cfg.clients.get("ghost-app")).toMatchObject({ max_grant_s: CAP, push_devices: true });
  });
});
