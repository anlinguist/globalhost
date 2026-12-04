// The browser side of the app Worker's /api (same origin only: the CSP's connect-src is 'self'). The browser never
// holds an MCP or GitHub token; the Worker's Durable Object does.

export type ToolName = "products" | "inbox" | "item" | "status" | "plan" | "build" | "steer" | "fix_review" | "discard" | "ship" | "share_preview" | "revoke_share";

export type ToolResult =
  | { ok: true; text: string; isError: boolean; structured?: unknown }
  | { ok: false; error: "not_connected"; reason: string }
  | { ok: false; error: "access_expired" | "offline" | "upstream" | "refused" };

export interface Session {
  connected: boolean;
  connectedAt?: number;
  endsAt?: number;
}

/** The MCP server's authorize endpoint: the only place /api/connect may send the browser. */
export const MCP_AUTHORIZE = "https://mcp.globalhost.ai/authorize?";

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * A same-origin request. `redirect: "manual"`: when the Cloudflare Access session has expired, Access answers with a
 * redirect to its login page, which shows up here as an opaque redirect instead of a CORS failure.
 */
async function request(path: string, init: RequestInit): Promise<Response | "access_expired" | "offline"> {
  let resp: Response;
  try {
    resp = await fetch(path, { ...init, credentials: "same-origin", redirect: "manual", cache: "no-store" });
  } catch {
    return "offline";
  }
  if (resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400) || resp.status === 403) return "access_expired";
  return resp;
}

export async function getSession(): Promise<Session | "access_expired" | "offline" | "error"> {
  const r = await request("/api/session", { method: "GET" });
  if (typeof r === "string") return r;
  if (!r.ok) return "error";
  const body: unknown = await r.json().catch(() => null);
  if (!isObject(body) || typeof body.connected !== "boolean") return "error";
  return {
    connected: body.connected,
    ...(typeof body.connectedAt === "number" ? { connectedAt: body.connectedAt } : {}),
    ...(typeof body.endsAt === "number" ? { endsAt: body.endsAt } : {}),
  };
}

/** Starts connecting: the Worker answers with the MCP server's authorize URL, which must be exactly that server's. */
export async function startConnect(): Promise<string | null> {
  const r = await request("/api/connect", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (typeof r === "string" || !r.ok) return null;
  const body: unknown = await r.json().catch(() => null);
  if (!isObject(body) || typeof body.authorizeUrl !== "string" || !body.authorizeUrl.startsWith(MCP_AUTHORIZE)) return null;
  return body.authorizeUrl;
}

export async function disconnect(): Promise<boolean> {
  const r = await request("/api/disconnect", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  return typeof r !== "string" && r.ok;
}

export async function callTool(name: ToolName, args: Record<string, unknown>): Promise<ToolResult> {
  const r = await request("/api/tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, arguments: args }) });
  if (r === "offline" || r === "access_expired") return { ok: false, error: r };
  const body: unknown = await r.json().catch(() => null);
  if (!isObject(body)) return { ok: false, error: "upstream" };
  // `structured` stays unknown here: model.ts checks it field by field before a screen uses it.
  if (body.ok === true && typeof body.text === "string") return { ok: true, text: body.text, isError: body.isError === true, structured: body.structured };
  if (body.error === "not_connected") return { ok: false, error: "not_connected", reason: typeof body.reason === "string" ? body.reason : "none" };
  if (body.error === "tool_not_allowed") return { ok: false, error: "refused" };
  return { ok: false, error: "upstream" };
}

// ---- push notifications (ADR-0031) ------------------------------------------------------------------------------------

export type PushProblem = "not_connected" | "access_expired" | "offline" | "disabled" | "bad_subscription" | "upstream";
export type PushResult<T> = { ok: true; value: T } | { ok: false; error: PushProblem; reason?: string };

async function pushCall<T>(path: string, init: RequestInit, read: (body: Record<string, unknown>) => T | null): Promise<PushResult<T>> {
  const r = await request(path, init);
  if (r === "offline" || r === "access_expired") return { ok: false, error: r };
  const body: unknown = await r.json().catch(() => null);
  if (!isObject(body)) return { ok: false, error: "upstream" };
  if (body.ok === true) {
    const value = read(body);
    return value === null ? { ok: false, error: "upstream" } : { ok: true, value };
  }
  if (body.error === "not_connected") return { ok: false, error: "not_connected", reason: typeof body.reason === "string" ? body.reason : "none" };
  if (body.error === "disabled" || body.error === "bad_subscription") return { ok: false, error: body.error };
  return { ok: false, error: "upstream" };
}

/** Whether the factory sends push notifications, and the key to subscribe with (null while it doesn't). */
export function getPushKey(): Promise<PushResult<{ enabled: boolean; vapidPublicKey: string | null }>> {
  return pushCall("/api/push/key", { method: "GET" }, (b) =>
    typeof b.enabled === "boolean" ? { enabled: b.enabled, vapidPublicKey: typeof b.vapidPublicKey === "string" ? b.vapidPublicKey : null } : null,
  );
}

export interface SubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Registers this device's subscription through the app Worker; "test_failed": stored, but the test didn't arrive. */
export function subscribePush(subscription: SubscriptionJson): Promise<PushResult<"subscribed" | "test_failed">> {
  return pushCall("/api/push/subscribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription }) }, (b) =>
    b.code === "subscribed" || b.code === "test_failed" ? b.code : null,
  );
}

export function unsubscribePush(endpoint: string): Promise<PushResult<true>> {
  return pushCall("/api/push/unsubscribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint }) }, () => true);
}
