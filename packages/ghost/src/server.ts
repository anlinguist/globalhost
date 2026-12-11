/**
 * HTTP surface of globalhost-ghost. Reached only through the app Worker, which forwards `/api/ghost/*` unchanged.
 *
 *   GET  /healthz                    liveness (no Access needed; says nothing)
 *   GET  /api/ghost/session          {connected, enabled, limitUsd}
 *   POST /api/ghost/connect          starts the MCP OAuth flow: {authorizeUrl} + the flow cookie
 *   GET  /api/ghost/oauth/callback   the MCP server's redirect; 303 to /#/chat
 *   POST /api/ghost/disconnect       forgets the grant and revokes it
 *   POST /api/ghost/chat             {conversation?, message, attachments?, project?} -> text/event-stream of ChatEvents
 *   GET  /api/ghost/conversations    {conversations: [{id, title, updatedAt, preview, project?}]}, newest first, at most 50
 *   POST /api/ghost/brief            {repo, number} -> text/event-stream: a briefing on one inbox item (cached per state)
 *   POST /api/ghost/confirm          {conversation, action, approve} -> text/event-stream (the turn continues)
 *   POST /api/ghost/memory           {conversation, id, keep} -> {result}
 *   POST /api/ghost/end              {conversation}
 *   GET  /api/ghost/conversations/:id  {id, title, updatedAt, items}
 *   DELETE /api/ghost/conversations/:id  204 (409 while a turn runs)
 *   POST /api/ghost/attachments      raw body, Content-Type + X-Filename -> {id, name, type, size}
 *   GET  /api/ghost/attachments/:id  the bytes, with download-safe headers
 *
 * Every route but /healthz needs the owner's Access JWT; every POST and DELETE needs the app's Origin (access.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { KeySource } from "@globalhost/access-guard";
import { ACCESS_HEADER, checkAccess, checkOrigin } from "./access.js";
import { declaredType, ID_RE, isImage, isText, MAX_ATTACHMENTS_PER_MESSAGE, maxBytesFor, type Attachments } from "./attachments.js";
import type { GhostConfig } from "./config.js";
import { ProjectSchema } from "./conversations.js";
import type { McpGrant } from "./grant.js";
import type { ChatEvent, Harness } from "./harness.js";
import type { Logger } from "./log.js";

export const FLOW_COOKIE = "__Host-ghost-agent-flow";
const MAX_BODY = 32 * 1024;

export interface ServerDeps {
  cfg: Pick<GhostConfig, "appOrigin" | "accessTeam" | "accessAud" | "owners" | "limits">;
  keys: KeySource;
  grant: Pick<McpGrant, "connect" | "callback" | "connected" | "disconnect">;
  harness: Pick<Harness, "chat" | "brief" | "confirm" | "decideMemory" | "end" | "sweep" | "conversationList" | "history" | "deleteConversation">;
  attachments: Pick<Attachments, "upload" | "get">;
  log: Logger;
  /** Milliseconds. */
  now: () => number;
}

const ChatBody = z.strictObject({
  conversation: z.string().regex(/^[A-Za-z0-9_-]{24}$/).optional(),
  message: z.string().min(1).max(8000),
  attachments: z.array(z.string().regex(ID_RE)).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  // The project picked in the app (ADR-0030 amendment 2026-12-11). Used only to start a new conversation.
  project: ProjectSchema.optional(),
});
const CONVERSATION_PATH = /^\/api\/ghost\/conversations\/([A-Za-z0-9_-]{24})$/;
const ATTACHMENT_PATH = /^\/api\/ghost\/attachments\/([A-Za-z0-9_-]{24})$/;
const ConfirmBody = z.strictObject({ conversation: z.string().regex(/^[A-Za-z0-9_-]{24}$/), action: z.string().regex(/^[A-Za-z0-9_-]{24}$/), approve: z.boolean() });
const MemoryBody = z.strictObject({ conversation: z.string().regex(/^[A-Za-z0-9_-]{24}$/), id: z.string().regex(/^[A-Za-z0-9_-]{16}$/), keep: z.boolean() });
const EndBody = z.strictObject({ conversation: z.string().regex(/^[A-Za-z0-9_-]{24}$/) });
const BriefBody = z.strictObject({
  repo: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/).refine((r) => !r.split("/")[1]!.startsWith(".") && !r.includes("..")),
  number: z.number().int().min(1).max(9_999_999_999),
  // Older apps send the buttons they show. Ignored: the backend derives them from the item itself.
  offered: z.array(z.string().max(20)).max(8).optional(),
});

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), ...extra });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = req.headers["content-type"] ?? "";
  if (!/^application\/json(;|$)/i.test(type)) throw new Error("type");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("size");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** The raw body, refusing (null) past `max` bytes without reading further. */
async function readRaw(req: IncomingMessage, max: number): Promise<Uint8Array | null> {
  const declared = Number(one(req.headersDistinct["content-length"]) ?? "0");
  if (!Number.isFinite(declared) || declared > max) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > max) return null;
    chunks.push(c);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** The encoded filename is at most this long (the app Worker's check allows 400). */
const MAX_ENCODED_NAME = 380;

/**
 * `inline` for images, `attachment` otherwise, with an ASCII fallback name and an RFC 5987 one. A long non-ASCII name
 * is cut, a whole character at a time, until its encoding fits: the header is never dropped.
 */
export function contentDisposition(type: string, name: string): string {
  const ascii = (name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_").slice(0, 100) || "file").trim() || "file";
  let chars = [...name];
  let encoded = encodeURIComponent(name);
  while (encoded.length > MAX_ENCODED_NAME && chars.length > 1) {
    chars = chars.slice(0, -1);
    encoded = encodeURIComponent(chars.join(""));
  }
  if (encoded.length > MAX_ENCODED_NAME || encoded === "") encoded = "file";
  return `${isImage(type) ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Headers for an attachment's bytes: never rendered as a page, never sniffed, sandboxed if opened directly. */
function attachmentHeaders(type: string, name: string, size: number): Record<string, string | number> {
  return {
    ...SECURITY_HEADERS,
    "content-type": isText(type) ? `${type}; charset=utf-8` : type,
    "content-length": size,
    "content-disposition": contentDisposition(type, name),
    "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
  };
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

const hash = (s: string) => createHash("sha256").update(s).digest("base64url");
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v);

/** A text/event-stream response; events are written as they happen. */
function sse(res: ServerResponse): (e: ChatEvent) => void {
  res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
  res.flushHeaders();
  return (e) => {
    if (!res.writableEnded) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  };
}

export function createHandler(d: ServerDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const route = routes(d);
  return async (req, res) => {
    try {
      await route(req, res);
    } catch {
      d.log("ERROR", "request failed", {});
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.end();
    }
  };
}

function routes(d: ServerDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://ghost.invalid");
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (path === "/healthz" && method === "GET") return send(res, 200, { ok: true });
    if (!path.startsWith("/api/ghost/")) return send(res, 404, { error: "not_found" });

    const access = await checkAccess(req.headersDistinct[ACCESS_HEADER], {
      team: d.cfg.accessTeam,
      aud: d.cfg.accessAud,
      owners: d.cfg.owners,
      keys: d.keys,
      now: () => Math.floor(d.now() / 1000),
    });
    if (!access.ok) {
      d.log("WARNING", "request rejected", { reason: access.reason, method });
      return send(res, 403, { error: "forbidden" });
    }
    if ((method === "POST" || method === "DELETE") && !checkOrigin(one(req.headersDistinct.origin), one(req.headersDistinct["sec-fetch-site"]), d.cfg.appOrigin)) {
      d.log("WARNING", "request rejected", { reason: "origin", method });
      return send(res, 403, { error: "forbidden" });
    }
    // With CPU only during requests (cpuIdle), the minute timer may not run: every owner request also ends idle
    // conversations first, so an idle one never lingers into, or gets its hold counted by, a new turn.
    await d.harness.sweep().catch(() => undefined);

    try {
      if (method === "GET" && path === "/api/ghost/session") {
        return send(res, 200, { enabled: true, connected: await d.grant.connected(), limitUsd: d.cfg.limits.ghostDailyUsd });
      }
      if (method === "GET" && path === "/api/ghost/oauth/callback") {
        const nonce = cookie(req, FLOW_COOKIE);
        const clear = `${FLOW_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
        const state = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code") ?? "";
        const r =
          nonce && /^[A-Za-z0-9_-]{32}$/.test(nonce)
            ? await d.grant.callback({ state, code, iss: url.searchParams.get("iss"), browserHash: hash(nonce) })
            : ({ ok: false, reason: "browser" } as const);
        res.writeHead(303, { ...SECURITY_HEADERS, location: r.ok ? "/#/chat" : `/#/chat?connect=${r.reason}`, "set-cookie": clear });
        return void res.end();
      }
      if (method === "GET" && path === "/api/ghost/conversations") {
        return send(res, 200, { conversations: await d.harness.conversationList() });
      }
      const conv = CONVERSATION_PATH.exec(path);
      if (conv && method === "GET") {
        const h = await d.harness.history(conv[1]!);
        return h ? send(res, 200, h) : send(res, 404, { error: "not_found" });
      }
      if (conv && method === "DELETE") {
        if ((await d.harness.deleteConversation(conv[1]!)) === "busy") return send(res, 409, { error: "busy" });
        res.writeHead(204, SECURITY_HEADERS);
        return void res.end();
      }
      const att = ATTACHMENT_PATH.exec(path);
      if (att && method === "GET") {
        const a = await d.attachments.get(att[1]!);
        if (!a) return send(res, 404, { error: "not_found" });
        res.writeHead(200, attachmentHeaders(a.meta.type, a.meta.name, a.bytes.byteLength));
        return void res.end(Buffer.from(a.bytes));
      }
      if (method === "POST" && path === "/api/ghost/attachments") {
        const type = declaredType(one(req.headersDistinct["content-type"]));
        if (!type) return send(res, 415, { error: "unsupported_type" });
        const bytes = await readRaw(req, maxBytesFor(type));
        if (!bytes) {
          res.setHeader("connection", "close");
          return send(res, 413, { error: "too_large" });
        }
        const r = await d.attachments.upload(one(req.headersDistinct["content-type"]), one(req.headersDistinct["x-filename"]), bytes);
        if (!r.ok) return send(res, r.status, { error: r.error });
        d.log("INFO", "attachment", { step: "upload", type: r.info.type, size: r.info.size });
        return send(res, 200, r.info);
      }
      if (method !== "POST") return method === "GET" || method === "DELETE" ? send(res, 404, { error: "not_found" }) : send(res, 405, { error: "method" });
      let body: unknown;
      try {
        body = await readJson(req);
      } catch {
        return send(res, 400, { error: "bad_request" });
      }
      switch (path) {
        case "/api/ghost/connect": {
          const nonce = randomBytes(24).toString("base64url");
          const { authorizeUrl } = d.grant.connect(hash(nonce));
          return send(res, 200, { authorizeUrl }, { "set-cookie": `${FLOW_COOKIE}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600` });
        }
        case "/api/ghost/disconnect":
          return send(res, 200, await d.grant.disconnect());
        case "/api/ghost/chat": {
          const b = ChatBody.safeParse(body);
          if (!b.success) return send(res, 400, { error: "bad_request" });
          const emit = sse(res);
          await d.harness.chat(b.data.conversation, b.data.message, emit, b.data.attachments ?? [], b.data.project);
          return void res.end();
        }
        case "/api/ghost/brief": {
          const b = BriefBody.safeParse(body);
          if (!b.success) return send(res, 400, { error: "bad_request" });
          const emit = sse(res);
          await d.harness.brief(b.data.repo, b.data.number, emit);
          return void res.end();
        }
        case "/api/ghost/confirm": {
          const b = ConfirmBody.safeParse(body);
          if (!b.success) return send(res, 400, { error: "bad_request" });
          const emit = sse(res);
          await d.harness.confirm(b.data.conversation, b.data.action, b.data.approve, emit);
          return void res.end();
        }
        case "/api/ghost/memory": {
          const b = MemoryBody.safeParse(body);
          if (!b.success) return send(res, 400, { error: "bad_request" });
          return send(res, 200, { result: await d.harness.decideMemory(b.data.conversation, b.data.id, b.data.keep) });
        }
        case "/api/ghost/end": {
          const b = EndBody.safeParse(body);
          if (!b.success) return send(res, 400, { error: "bad_request" });
          return send(res, 200, { ended: await d.harness.end(b.data.conversation) });
        }
        default:
          return send(res, 404, { error: "not_found" });
      }
    } catch {
      d.log("ERROR", "request failed", { path: path.slice(0, 40) });
      if (!res.headersSent) return send(res, 500, { error: "internal" });
      res.end();
    }
  };
}
