/**
 * The backend's configuration (ADR-0024): environment variables set by Pulumi (infra/factory src/ghost.ts), checked
 * once at startup. Anything missing or malformed refuses to start. Nothing here is a secret: the MCP grant lives
 * KMS-sealed in Secret Manager, and Anthropic is reached through Workload Identity Federation (ADR-0014), so the
 * service holds no API key.
 */
import { z } from "zod";
import { DEFAULT_MODEL } from "@globalhost/roles";
import { PreviewBucketsSchema } from "./shots.js";

export class ConfigError extends Error {
  override name = "ConfigError";
}

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** One product G.Host may read and act on. `id` is GitHub's immutable repository ID (the memory prefix). */
export const GhostRepoSchema = z.strictObject({
  name: z.string().regex(REPO),
  id: z.string().regex(/^[1-9][0-9]{0,19}$/),
  visibility: z.enum(["public", "private"]),
});
export type GhostRepo = z.infer<typeof GhostRepoSchema>;

/**
 * Connectors beyond GitHub (ADR-0024 §6): read-only and named per connector. Stubbed in this slice: every one is off
 * by default, and one turned on is offered to the model as `connector_read`, which answers "not available yet" until a
 * later change builds it. Writes through a connector are never offered here (a per-product owner switch, later).
 */
export const CONNECTOR_NAMES = ["cloudflare", "gcp", "sentry", "posthog"] as const;
export type ConnectorName = (typeof CONNECTOR_NAMES)[number];
const connectorMode = z.enum(["off", "read"]).default("off");
export const ConnectorsSchema = z.strictObject({ cloudflare: connectorMode, gcp: connectorMode, sentry: connectorMode, posthog: connectorMode });
export type Connectors = Record<ConnectorName, "off" | "read">;

const httpsOrigin = z.string().regex(/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/, "an https origin with no path or port");

export interface Limits {
  /** `limits.ghostDailyUsd` (ADR-0024 §8): all G.Host sessions together, per UTC day. Default $2. */
  ghostDailyUsd: number;
  /** One session's server-enforced cap (Managed Agents `budget`). */
  sessionUsd: number;
  /** Owner messages per session. */
  sessionMaxTurns: number;
  /** Input + output tokens per session. */
  sessionMaxTokens: number;
  /** A session ends after this long without an owner message (ADR-0024 §8: 15 minutes). */
  idleMinutes: number;
  /** Tool calls the model may make in one turn. */
  toolCallsPerTurn: number;
  /** Wall clock for one turn. */
  turnSeconds: number;
  /** Conversations open at once; a new one past this ends the oldest. */
  maxConversations: number;
}

export interface GhostConfig {
  port: number;
  /** https://app.globalhost.ai: the only Origin allowed on writes, and where the OAuth callback lands. */
  appOrigin: string;
  mcpOrigin: string;
  /** This backend's client on the MCP server (an `MCP_CLIENTS` entry). */
  clientId: string;
  redirectUri: string;
  resource: string;
  accessTeam: string;
  accessAud: string;
  owners: ReadonlySet<string>;
  project: string;
  /** `projects/<p>/secrets/<id>`: the sealed grant's secret. */
  grantSecret: string;
  /** `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`: seals the grant (only sa:globalhost-ghost may use it). */
  kmsKey: string;
  controlBucket: string;
  anthropic: { organizationId: string; federationRuleId: string; serviceAccountId: string; workspaceId: string };
  model: string;
  limits: Limits;
  repos: readonly GhostRepo[];
  /** Repository ID → its public preview-screenshot bucket (`GHOST_PREVIEW_BUCKETS`, from Pulumi's `previews`). */
  previewBuckets: ReadonlyMap<string, string>;
  connectors: Connectors;
  /** The role's skill directory in the image (skills/ghost), inlined into the system prompt; empty: none. */
  skillDir: string | null;
}

/** Callback path on the app's origin; the app Worker forwards `/api/ghost/*` here unchanged. */
export const CALLBACK_PATH = "/api/ghost/oauth/callback";

export const DEFAULT_LIMITS: Limits = {
  ghostDailyUsd: 2,
  sessionUsd: 0.75,
  sessionMaxTurns: 20,
  sessionMaxTokens: 600_000,
  idleMinutes: 15,
  toolCallsPerTurn: 20,
  turnSeconds: 240,
  maxConversations: 3,
};

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

function num(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(name);
  return n;
}

function json<T>(env: NodeJS.ProcessEnv, name: string, schema: z.ZodType<T>, fallback: unknown): T {
  let raw: unknown = fallback;
  if (env[name] !== undefined && env[name] !== "") {
    try {
      raw = JSON.parse(env[name] as string);
    } catch {
      throw new ConfigError(name);
    }
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ConfigError(name);
  return r.data;
}

export function loadConfig(env: NodeJS.ProcessEnv): GhostConfig {
  const field = <T>(name: string, schema: z.ZodType<T>): T => {
    const r = schema.safeParse(env[name]);
    if (!r.success) throw new ConfigError(name);
    return r.data;
  };
  const appOrigin = field("GHOST_APP_ORIGIN", httpsOrigin);
  const mcpOrigin = field("GHOST_MCP_ORIGIN", httpsOrigin);
  if (appOrigin === mcpOrigin) throw new ConfigError("GHOST_MCP_ORIGIN");
  const owners = field(
    "OWNER_EMAILS",
    z
      .string()
      .max(1000)
      .transform((s) => s.split(",").map((e) => asciiLower(e.trim())).filter(Boolean))
      .pipe(z.array(z.email()).min(1).max(5)),
  );
  const project = field("GHOST_PROJECT", z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/));
  const limits: Limits = {
    ghostDailyUsd: num(env, "GHOST_DAILY_USD", DEFAULT_LIMITS.ghostDailyUsd, 0.01, 100),
    sessionUsd: num(env, "GHOST_SESSION_USD", DEFAULT_LIMITS.sessionUsd, 0.01, 20),
    sessionMaxTurns: num(env, "GHOST_SESSION_MAX_TURNS", DEFAULT_LIMITS.sessionMaxTurns, 1, 200),
    sessionMaxTokens: num(env, "GHOST_SESSION_MAX_TOKENS", DEFAULT_LIMITS.sessionMaxTokens, 10_000, 5_000_000),
    idleMinutes: num(env, "GHOST_IDLE_MINUTES", DEFAULT_LIMITS.idleMinutes, 1, 60),
    toolCallsPerTurn: num(env, "GHOST_TOOL_CALLS_PER_TURN", DEFAULT_LIMITS.toolCallsPerTurn, 1, 50),
    turnSeconds: num(env, "GHOST_TURN_SECONDS", DEFAULT_LIMITS.turnSeconds, 30, 3000),
    maxConversations: num(env, "GHOST_MAX_CONVERSATIONS", DEFAULT_LIMITS.maxConversations, 1, 10),
  };
  // A session can't be allowed more than the day.
  if (limits.sessionUsd > limits.ghostDailyUsd) limits.sessionUsd = limits.ghostDailyUsd;
  const repos = json(env, "GHOST_REPOS", z.array(GhostRepoSchema).max(50), []);
  const lower = repos.map((r) => asciiLower(r.name));
  if (new Set(lower).size !== lower.length || new Set(repos.map((r) => r.id)).size !== repos.length) throw new ConfigError("GHOST_REPOS");
  const skillDir = env.GHOST_SKILL_DIR ? env.GHOST_SKILL_DIR : null;
  return {
    port: num(env, "PORT", 8080, 1, 65535),
    appOrigin,
    mcpOrigin,
    clientId: field("GHOST_OAUTH_CLIENT_ID", z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)),
    redirectUri: `${appOrigin}${CALLBACK_PATH}`,
    resource: `${mcpOrigin}/mcp`,
    accessTeam: field("ACCESS_TEAM_DOMAIN", z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/)),
    accessAud: field("ACCESS_AUD", z.string().regex(/^[a-f0-9]{64}$/)),
    owners: new Set(owners),
    project,
    grantSecret: field("GHOST_GRANT_SECRET", z.string().regex(/^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]{1,255}$/)),
    kmsKey: field("GHOST_KMS_KEY", z.string().regex(/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]+\/cryptoKeys\/[A-Za-z0-9_-]+$/)),
    controlBucket: field("GHOST_CONTROL_BUCKET", z.string().regex(/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/)),
    anthropic: {
      organizationId: field("ANTHROPIC_ORGANIZATION_ID", z.string().min(1).max(200)),
      federationRuleId: field("ANTHROPIC_FEDERATION_RULE_ID", z.string().min(1).max(200)),
      serviceAccountId: field("ANTHROPIC_SERVICE_ACCOUNT_ID", z.string().min(1).max(200)),
      workspaceId: field("ANTHROPIC_WORKSPACE_ID", z.string().min(1).max(200)),
    },
    model: env.GHOST_MODEL ? field("GHOST_MODEL", z.string().regex(/^claude-[a-z0-9-]{1,60}$/)) : DEFAULT_MODEL,
    limits,
    repos,
    previewBuckets: new Map(Object.entries(json(env, "GHOST_PREVIEW_BUCKETS", PreviewBucketsSchema, {}))),
    connectors: json(env, "GHOST_CONNECTORS", ConnectorsSchema, {}),
    skillDir,
  };
}
