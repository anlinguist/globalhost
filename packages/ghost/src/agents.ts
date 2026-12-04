/**
 * Managed Agents for G.Host (ADR-0011, ADR-0024 §6). The SDK sits behind GhostAgentsApi so the harness is tested
 * against a fake.
 *
 * What a G.Host session is given, and nothing more:
 * - an agent whose only tools are the backend's custom tools (no agent toolset: no bash, files, web or code), its
 *   versioned system prompt (packages/roles prompts/ghost.md) and its skill (skills/ghost);
 * - an environment with `limited` networking, no allowed hosts and no package managers;
 * - no resources, vaults or MCP servers. The session holds no credential of any kind; every tool call comes back to
 *   the backend as `agent.custom_tool_use`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { oidcFederationProvider } from "@anthropic-ai/sdk/lib/credentials/oidc-federation";
import type { GhostRoleDefinition } from "@globalhost/roles";
import type { ToolDef } from "./policy.js";

export const ANTHROPIC_AUDIENCE = "https://api.anthropic.com";
export const GHOST_ENVIRONMENT = "globalhost-ghost";

export interface AgentSpec {
  def: GhostRoleDefinition;
  tools: ToolDef[];
}

export interface SessionSpec {
  agent: { id: string; version: number };
  environmentId: string;
  budgetUsd: number;
  title: string;
  metadata: Record<string, string>;
}

export type GhostEvent =
  | { id: string; type: "message"; text: string }
  | { id: string; type: "tool_use"; name: string; input: Record<string, unknown> }
  | { id: string; type: "idle"; stopReason: string; eventIds: string[] }
  | { id: string; type: "terminated" }
  | { id: string; type: "other" };

export interface SessionUsage {
  status: "rescheduling" | "running" | "idle" | "terminated";
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface GhostAgentsApi {
  ensureSkill(dir: string): Promise<{ skillId: string; version: string }>;
  ensureAgent(spec: AgentSpec): Promise<{ id: string; version: number }>;
  ensureEnvironment(): Promise<string>;
  createSession(spec: SessionSpec): Promise<string>;
  setBudget(id: string, usd: number): Promise<void>;
  retrieve(id: string): Promise<SessionUsage>;
  /** Live events from now on; may end or fail at any time without the session stopping. */
  stream(id: string): Promise<AsyncIterable<GhostEvent>>;
  /** The full event history, oldest first (reconciling after a dropped stream). */
  list(id: string): AsyncIterable<GhostEvent>;
  sendMessage(id: string, text: string): Promise<void>;
  sendToolResult(id: string, toolUseId: string, text: string, isError: boolean): Promise<void>;
  interrupt(id: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
}

/** The SDK client over Workload Identity Federation (ADR-0014): no API key exists anywhere. */
export function anthropicClient(ids: { organizationId: string; federationRuleId: string; serviceAccountId: string; workspaceId: string }, identityToken: () => Promise<string>): Anthropic {
  return new Anthropic({
    credentials: oidcFederationProvider({ identityTokenProvider: identityToken, ...ids, baseURL: "https://api.anthropic.com", fetch }),
  });
}

const HASH_KEY = "globalhost_definition";

export function definitionHash(spec: AgentSpec): string {
  const material = JSON.stringify({ model: spec.def.model, system: spec.def.system, tools: spec.tools, skills: spec.def.skills });
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export function toEvent(raw: { type: string; id?: unknown } & Record<string, unknown>): GhostEvent {
  const id = typeof raw.id === "string" ? raw.id : "";
  switch (raw.type) {
    case "agent.message": {
      const text = Array.isArray(raw.content)
        ? (raw.content as { type?: string; text?: string }[])
            .filter((b) => b.type === "text")
            .map((b) => b.text ?? "")
            .join("\n")
        : "";
      return { id, type: "message", text };
    }
    case "agent.custom_tool_use": {
      const input = typeof raw.input === "object" && raw.input !== null && !Array.isArray(raw.input) ? (raw.input as Record<string, unknown>) : {};
      return { id, type: "tool_use", name: String(raw.name ?? ""), input };
    }
    case "session.status_idle": {
      const reason = (raw.stop_reason ?? {}) as { type?: unknown; event_ids?: unknown };
      const eventIds = Array.isArray(reason.event_ids) ? reason.event_ids.filter((x): x is string => typeof x === "string") : [];
      return { id, type: "idle", stopReason: typeof reason.type === "string" ? reason.type : "unknown", eventIds };
    }
    case "session.status_terminated":
      return { id, type: "terminated" };
    default:
      return { id, type: "other" };
  }
}

/** Limited networking, no allowed hosts, no package managers, no MCP servers. */
export function isLockedDown(config: unknown): boolean {
  const c = config as { type?: unknown; networking?: { type?: unknown; allowed_hosts?: unknown; allow_package_managers?: unknown; allow_mcp_servers?: unknown } } | null;
  const n = c?.networking;
  return (
    c?.type === "cloud" &&
    n?.type === "limited" &&
    Array.isArray(n.allowed_hosts) &&
    n.allowed_hosts.length === 0 &&
    n.allow_package_managers === false &&
    n.allow_mcp_servers !== true
  );
}

function readSkillDir(dir: string): { path: string; data: Buffer }[] {
  const name = basename(dir);
  const files: { path: string; data: Buffer }[] = [];
  let total = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        total += statSync(full).size;
        if (total > 1024 * 1024) throw new Error("skill too large");
        files.push({ path: `${name}/${relative(dir, full).split(sep).join("/")}`, data: readFileSync(full) });
      } else throw new Error("skill holds a non-regular file");
    }
  };
  walk(dir);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

export function sdkGhostApi(client: Anthropic): GhostAgentsApi {
  const beta = client.beta;
  const toolsOf = (spec: AgentSpec) => spec.tools.map((t) => ({ type: "custom" as const, name: t.name, description: t.description, input_schema: t.input_schema }));
  const skillsOf = (spec: AgentSpec) => spec.def.skills.map((s) => ({ type: "custom" as const, skill_id: s.skillId, version: s.version }));
  return {
    async ensureSkill(dir) {
      const files = readSkillDir(dir);
      const hash = createHash("sha256");
      for (const f of files) hash.update(f.path).update("\0").update(f.data).update("\0");
      const displayName = `globalhost-ghost ${hash.digest("hex").slice(0, 12)}`;
      for await (const sk of client.skills.list({ source: "custom" })) {
        if (sk.display_name === displayName) return { skillId: sk.id, version: sk.latest_version_id };
      }
      const sk = await client.skills.create({ display_name: displayName, files: await Promise.all(files.map((f) => toFile(f.data, f.path))) });
      return { skillId: sk.id, version: sk.latest_version_id };
    },
    async ensureAgent(spec) {
      const hash = definitionHash(spec);
      const metadata = { globalhost_role: "ghost", [HASH_KEY]: hash };
      for await (const a of beta.agents.list()) {
        if (a.name !== spec.def.agentName) continue;
        if (a.metadata[HASH_KEY] === hash) return { id: a.id, version: a.version };
        const u = await beta.agents.update(a.id, { model: spec.def.model, system: spec.def.system, tools: toolsOf(spec), skills: skillsOf(spec), metadata });
        return { id: u.id, version: u.version };
      }
      const c = await beta.agents.create({ name: spec.def.agentName, model: spec.def.model, system: spec.def.system, tools: toolsOf(spec), skills: skillsOf(spec), metadata });
      return { id: c.id, version: c.version };
    },
    async ensureEnvironment() {
      for await (const e of beta.environments.list()) {
        if (e.name !== GHOST_ENVIRONMENT) continue;
        // Reuse it only if it is exactly as this code makes it; anything else (changed in the Console, say) is refused.
        if (!isLockedDown(e.config)) throw new Error("environment globalhost-ghost is not limited with no allowed hosts");
        return e.id;
      }
      const e = await beta.environments.create({
        name: GHOST_ENVIRONMENT,
        // Always explicit: omitting networking means unrestricted egress (ADR-0011). G.Host's agent has no tool that
        // could use the network anyway.
        config: { type: "cloud", networking: { type: "limited", allow_package_managers: false, allowed_hosts: [] } },
      });
      return e.id;
    },
    async createSession(spec) {
      const s = await beta.sessions.create({
        agent: { type: "agent", id: spec.agent.id, version: spec.agent.version },
        environment_id: spec.environmentId,
        title: spec.title,
        metadata: spec.metadata,
        budget: { type: "limit", max_list_cost: { amount: String(Math.max(1, Math.round(spec.budgetUsd * 100))), currency: "USD" } },
      });
      return s.id;
    },
    async setBudget(id, value) {
      await beta.sessions.update(id, { budget: { type: "limit", max_list_cost: { amount: String(Math.max(1, Math.round(value * 100))), currency: "USD" } } });
    },
    async retrieve(id) {
      const s = await beta.sessions.retrieve(id);
      return {
        status: s.status,
        costUsd: Number(s.usage.list_cost?.amount ?? 0) / 100,
        inputTokens: (s.usage.input_tokens ?? 0) + (s.usage.cache_read_input_tokens ?? 0),
        outputTokens: s.usage.output_tokens ?? 0,
      };
    },
    async stream(id) {
      const stream = await beta.sessions.events.stream(id);
      return (async function* () {
        for await (const e of stream) yield toEvent(e as unknown as { type: string } & Record<string, unknown>);
      })();
    },
    async *list(id) {
      for await (const e of beta.sessions.events.list(id, { order: "asc" })) yield toEvent(e as unknown as { type: string } & Record<string, unknown>);
    },
    async sendMessage(id, text) {
      await beta.sessions.events.send(id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
    },
    async sendToolResult(id, toolUseId, text, isError) {
      await beta.sessions.events.send(id, { events: [{ type: "user.custom_tool_result", custom_tool_use_id: toolUseId, content: [{ type: "text", text }], is_error: isError }] });
    },
    async interrupt(id) {
      await beta.sessions.events.send(id, { events: [{ type: "user.interrupt" }] });
    },
    async deleteSession(id) {
      await beta.sessions.delete(id);
    },
  };
}
