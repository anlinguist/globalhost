import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ghostRoleDefinition } from "@globalhost/roles";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { definitionHash, readSkillFiles, sdkGhostApi, toEvent } from "../src/agents.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { collectRepos, Directory, parseArgs, Taint, toolDefinitions, UNKNOWN } from "../src/policy.js";
import { REPOS } from "./fakes.js";

const ENV = {
  GHOST_APP_ORIGIN: "https://app.globalhost.ai",
  GHOST_MCP_ORIGIN: "https://mcp.globalhost.ai",
  OWNER_EMAILS: "Owner@Example.com",
  GHOST_PROJECT: "globalhost-factory",
  GHOST_OAUTH_CLIENT_ID: "globalhost-ghost",
  ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
  ACCESS_AUD: "a".repeat(64),
  GHOST_GRANT_SECRET: "projects/globalhost-factory/secrets/globalhost-ghost-mcp-grant",
  GHOST_KMS_KEY: "projects/globalhost-factory/locations/us-central1/keyRings/globalhost-ghost/cryptoKeys/mcp-grant",
  GHOST_CONTROL_BUCKET: "globalhost-control",
  ANTHROPIC_ORGANIZATION_ID: "org",
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl",
  ANTHROPIC_SERVICE_ACCOUNT_ID: "svac",
  ANTHROPIC_WORKSPACE_ID: "wrkspc",
};

describe("config", () => {
  it("loads with defaults: $2 a day, 15-minute idle, connectors off", () => {
    const c = loadConfig(ENV);
    expect(c.limits).toMatchObject({ ghostDailyUsd: 2, idleMinutes: 15 });
    expect(c.connectors).toEqual({ cloudflare: "off", gcp: "off", sentry: "off", posthog: "off" });
    expect(c.owners.has("owner@example.com")).toBe(true);
    expect(c.redirectUri).toBe("https://app.globalhost.ai/api/ghost/oauth/callback");
    expect(c.model).toBe("claude-opus-5-5");
  });

  it("refuses to start on anything malformed", () => {
    for (const [k, v] of [
      ["GHOST_APP_ORIGIN", "http://app.globalhost.ai"],
      ["GHOST_MCP_ORIGIN", "https://app.globalhost.ai"],
      ["ACCESS_AUD", "short"],
      ["GHOST_DAILY_USD", "-1"],
      ["GHOST_REPOS", '[{"name":"a/b","id":"1","visibility":"secret"}]'],
      ["GHOST_REPOS", '[{"name":"a/b","id":"1","visibility":"public"},{"name":"A/B","id":"2","visibility":"public"}]'],
      ["GHOST_CONNECTORS", '{"slack":"read"}'],
      ["GHOST_CONNECTORS", '{"sentry":"write"}'],
    ] as const) {
      expect(() => loadConfig({ ...ENV, [k]: v }), `${k}=${v}`).toThrow(ConfigError);
    }
  });

  it("a session can't be allowed more than the day", () => {
    expect(loadConfig({ ...ENV, GHOST_DAILY_USD: "0.5", GHOST_SESSION_USD: "3" }).limits.sessionUsd).toBe(0.5);
  });
});

describe("policy", () => {
  it("has no tool that builds, runs code or creates products", () => {
    const names = toolDefinitions({ cloudflare: "off", gcp: "off", sentry: "off", posthog: "off" }).map((t) => t.name);
    for (const banned of ["new_product", "start_product", "bash", "merge", "deploy"]) expect(names).not.toContain(banned);
  });

  it("validates arguments with the MCP server's patterns", () => {
    expect(parseArgs("item", { repo: "owner/.github", number: 1 }).ok).toBe(false);
    expect(parseArgs("item", { repo: "owner/a..b", number: 1 }).ok).toBe(false);
    expect(parseArgs("item", { repo: "owner/app", number: 0 }).ok).toBe(false);
    expect(parseArgs("inbox", { repo: "owner/app", structured: false }).ok).toBe(false);
    expect(parseArgs("share_preview", { repo: "owner/app", number: 1, email: "not an email" }).ok).toBe(false);
    expect(parseArgs("steer", { repo: "owner/app", number: 1, body: "   " }).ok).toBe(false);
    expect(parseArgs("ship", { repo: "owner/app", pr: 3 }).ok).toBe(true);
    expect(parseArgs("__proto__", {}).ok).toBe(false);
  });

  it("collects every repo in structured content, marking malformed ones unknown", () => {
    expect([...collectRepos({ items: [{ repo: "a/b" }, { nested: { repo: "c/d" } }, { repo: "not a repo" }] })].sort()).toEqual([UNKNOWN, "a/b", "c/d"].sort());
  });

  it("taint: an unscoped inbox with no structured copy blocks writes", () => {
    const t = new Taint(new Directory(REPOS));
    t.noteRead("inbox", {});
    expect(t.checkWrite("owner/pub-app").ok).toBe(false);
  });

  it("taint: repo names compare case-insensitively", () => {
    const t = new Taint(new Directory(REPOS));
    t.noteRead("item", { repo: "Owner/Secret-App" });
    expect(t.checkWrite("owner/secret-app").ok).toBe(true);
    expect(t.checkWrite("owner/pub-app").ok).toBe(false);
  });
});

describe("Managed Agents requests", () => {
  function client(environments: unknown[] = [], agents: unknown[] = []) {
    const seen: { method: string; path: string; body: unknown }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ method: init?.method ?? "GET", path: url.pathname, body });
      const reply = init?.method === "POST" && url.pathname === "/v1/environments" ? { id: "env_1", name: "globalhost-ghost" } : url.pathname === "/v1/sessions" ? { id: "sesn_1" } : url.pathname === "/v1/environments" ? { data: environments, next_page: null } : url.pathname === "/v1/agents" && (init?.method ?? "GET") === "GET" ? { data: agents, next_page: null } : url.pathname.startsWith("/v1/agents") ? { id: "agent_1", version: 2 } : { data: [], next_page: null };
      return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { api: sdkGhostApi(new Anthropic({ apiKey: "test-key", baseURL: "https://api.anthropic.com", fetch: fetchImpl, maxRetries: 0 })), seen };
  }

  it("creates the environment with no egress and the session with no vaults or resources", async () => {
    const { api, seen } = client();
    expect(await api.ensureEnvironment()).toBe("env_1");
    expect(seen.at(-1)!.body).toEqual({ name: "globalhost-ghost", config: { type: "cloud", networking: { type: "limited", allow_package_managers: false, allowed_hosts: [] } } });
    await api.createSession({ agent: { id: "agent_1", version: 2 }, environmentId: "env_1", budgetUsd: 0.75, title: "G.Host chat", metadata: { globalhost_ghost: "1" } });
    const body = seen.at(-1)!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["agent", "budget", "environment_id", "metadata", "title"]);
    expect(body.budget).toEqual({ type: "limit", max_list_cost: { amount: "75", currency: "USD" } });
  });

  it("reuses an existing environment only if it is still locked down", async () => {
    const locked = { type: "cloud", networking: { type: "limited", allow_package_managers: false, allowed_hosts: [] } };
    const env = (config: unknown) => ({ id: "env_old", name: "globalhost-ghost", type: "environment", config });
    expect(await client([env(locked)]).api.ensureEnvironment()).toBe("env_old");
    for (const config of [
      { type: "cloud", networking: { type: "unrestricted" } },
      { ...locked, networking: { ...locked.networking, allowed_hosts: ["evil.example"] } },
      { ...locked, networking: { ...locked.networking, allow_package_managers: true } },
      { ...locked, networking: { ...locked.networking, allow_mcp_servers: true } },
      { type: "cloud" },
      null,
    ]) {
      const { api, seen } = client([env(config)]);
      await expect(api.ensureEnvironment()).rejects.toThrow("not limited");
      expect(seen.some((x) => x.method === "POST")).toBe(false);
    }
  });

  const SKILL_DIR = fileURLToPath(new URL("../../../skills/ghost", import.meta.url));
  const TOOLS = toolDefinitions({ cloudflare: "off", gcp: "off", sentry: "off", posthog: "off" });
  type AgentBody = { tools: { type: string }[]; skills?: unknown[]; system: string };

  it("creates the agent with only custom tools, no skills and the skill inlined in its system prompt", async () => {
    const { api, seen } = client();
    seen.length = 0;
    await api.ensureAgent({ def: ghostRoleDefinition("claude-opus-5-5", readSkillFiles(SKILL_DIR)), tools: TOOLS });
    const create = seen.find((s) => s.method === "POST" && s.path === "/v1/agents");
    expect(create).toBeDefined();
    const body = create!.body as AgentBody;
    expect(body.tools.length).toBeGreaterThan(0);
    expect(body.tools.every((t) => t.type === "custom")).toBe(true);
    expect(body.tools.some((t) => t.type === "agent_toolset_20260401")).toBe(false);
    expect(body).not.toHaveProperty("skills");
    const skill = readFileSync(`${SKILL_DIR}/SKILL.md`, "utf8").trimEnd();
    expect(body.system).toContain(ghostRoleDefinition().system);
    expect(body.system).toContain(`<skill_file path="ghost/SKILL.md">\n${skill}\n</skill_file>`);
  });

  it("updates an agent from an older definition by clearing its skills", async () => {
    const def = ghostRoleDefinition("claude-opus-5-5", readSkillFiles(SKILL_DIR));
    expect(definitionHash({ def, tools: TOOLS })).not.toBe(definitionHash({ def: ghostRoleDefinition(), tools: TOOLS }));
    const old = { id: "agent_1", name: "globalhost-ghost", version: 1, metadata: { globalhost_definition: "0000000000000000" } };
    const { api, seen } = client([], [old]);
    expect(await api.ensureAgent({ def, tools: TOOLS })).toEqual({ id: "agent_1", version: 2 });
    const update = seen.find((s) => s.method === "POST" && s.path === "/v1/agents/agent_1");
    expect(update).toBeDefined();
    const body = update!.body as AgentBody;
    expect(body.skills).toEqual([]);
    expect(body.tools.every((t) => t.type === "custom")).toBe(true);
    expect(body.system).toBe(def.system);
  });

  it("reads the skill's files in path order, so the prompt is deterministic", () => {
    const files = readSkillFiles(SKILL_DIR);
    expect(files.map((f) => f.path)).toContain("ghost/SKILL.md");
    expect(ghostRoleDefinition(undefined, [...files].reverse()).system).toBe(ghostRoleDefinition(undefined, files).system);
  });

  it("maps session events", () => {
    expect(toEvent({ type: "agent.custom_tool_use", id: "e1", name: "ship", input: { repo: "a/b", pr: 1 } })).toEqual({ id: "e1", type: "tool_use", name: "ship", input: { repo: "a/b", pr: 1 } });
    expect(toEvent({ type: "session.status_idle", id: "e2", stop_reason: { type: "requires_action", event_ids: ["e1"] } })).toEqual({ id: "e2", type: "idle", stopReason: "requires_action", eventIds: ["e1"] });
    expect(toEvent({ type: "agent.tool_use", id: "e3" })).toEqual({ id: "e3", type: "other" });
  });
});
