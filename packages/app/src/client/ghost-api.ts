// The browser side of Ghost's backend, behind the app Worker's /api/ghost/* (ADR-0024). Same origin only (CSP connect-src
// 'self'); every answer is checked by chat-model.ts before a screen uses it.
//   GET    /api/ghost/session
//   GET    /api/ghost/conversations                 → { conversations: [{ id, title, updatedAt, preview }] }
//   GET    /api/ghost/conversations/:id             → { id, title, updatedAt, items }
//   DELETE /api/ghost/conversations/:id             → 204
//   POST   /api/ghost/attachments  raw body, Content-Type + X-Filename (URI-encoded) → { id, name, type, size }
//   GET    /api/ghost/attachments/:id               → the bytes (image thumbnails)
import { filenameHeader } from "./attachments.js";
import { parseAttachment, parseConversation, parseConversationList, type AttachmentMeta, type Conversation, type ConversationSummary } from "./chat-model.js";

export type Failure = "off" | "offline" | "access_expired" | "error";

export interface GhostSession {
  connected: boolean;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export async function request(path: string, init: RequestInit): Promise<Response | "offline" | "access_expired"> {
  try {
    const r = await fetch(path, { ...init, credentials: "same-origin", redirect: "manual", cache: "no-store" });
    if (r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400) || r.status === 403) return "access_expired";
    return r;
  } catch {
    return "offline";
  }
}

export const post = (path: string, body: unknown, signal?: AbortSignal) =>
  request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });

async function getJson(path: string): Promise<unknown | Failure> {
  const r = await request(path, { method: "GET" });
  if (typeof r === "string") return r;
  if (r.status === 404) return "off";
  if (!r.ok) return "error";
  return (await r.json().catch(() => "error")) as unknown;
}

export async function ghostSession(): Promise<GhostSession | Failure> {
  const b = await getJson("/api/ghost/session");
  if (typeof b === "string") return b as Failure;
  if (typeof b !== "object" || b === null) return "error";
  const o = b as Record<string, unknown>;
  if (o.enabled !== true || typeof o.connected !== "boolean") return "error";
  return { connected: o.connected };
}

export async function listConversations(): Promise<ConversationSummary[] | Failure> {
  const b = await getJson("/api/ghost/conversations");
  if (typeof b === "string") return b as Failure;
  return parseConversationList(b) ?? "error";
}

/** One saved conversation; "gone" when the backend no longer has it. */
export async function getConversation(id: string): Promise<Conversation | Failure | "gone"> {
  if (!ID.test(id)) return "gone";
  const b = await getJson(`/api/ghost/conversations/${id}`);
  if (b === "off") return "gone";
  if (typeof b === "string") return b as Failure;
  const c = parseConversation(b);
  return c && c.id === id ? c : "error";
}

/** Deletes a saved conversation. "busy": a reply is still running in it (409); try again when it's done. */
export async function deleteConversation(id: string): Promise<"ok" | "busy" | "failed"> {
  if (!ID.test(id)) return "failed";
  const r = await request(`/api/ghost/conversations/${id}`, { method: "DELETE" });
  if (typeof r === "string") return "failed";
  if (r.status === 409) return "busy";
  return r.ok || r.status === 404 ? "ok" : "failed";
}

/** Where an uploaded attachment's bytes are: same origin, for an image's thumbnail. */
export const attachmentUrl = (id: string): string | null => (ID.test(id) ? `/api/ghost/attachments/${id}` : null);

export type UploadResult = { ok: true; meta: AttachmentMeta } | { ok: false; error: "offline" | "too_large" | "refused" | "pdf_too_many_pages" | "pdf_pages_unknown" | "aborted" | "error" };

export interface Upload {
  done: Promise<UploadResult>;
  abort(): void;
}

/**
 * Uploads one file as the raw request body. XMLHttpRequest rather than fetch: it reports upload progress (0 to 1). Same
 * origin, the same Access cookie; the type is the one the composer checked.
 */
export function uploadAttachment(file: Blob, name: string, type: string, onProgress: (fraction: number) => void): Upload {
  const xhr = new XMLHttpRequest();
  const done = new Promise<UploadResult>((resolve) => {
    xhr.open("POST", "/api/ghost/attachments");
    xhr.withCredentials = false;
    xhr.responseType = "text";
    xhr.setRequestHeader("content-type", type);
    xhr.setRequestHeader("x-filename", filenameHeader(name));
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
    });
    xhr.addEventListener("load", () => {
      if (xhr.status === 413) return resolve({ ok: false, error: "too_large" });
      if (xhr.status === 400 || xhr.status === 415 || xhr.status === 403) return resolve({ ok: false, error: "refused" });
      let body: unknown;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = null;
      }
      if (xhr.status === 422) {
        const code = body && typeof body === "object" ? (body as { error?: unknown }).error : null;
        return resolve({ ok: false, error: code === "pdf_too_many_pages" ? "pdf_too_many_pages" : code === "pdf_pages_unknown" ? "pdf_pages_unknown" : "refused" });
      }
      if (xhr.status < 200 || xhr.status >= 300) return resolve({ ok: false, error: "error" });
      const meta = parseAttachment(body);
      resolve(meta ? { ok: true, meta } : { ok: false, error: "error" });
    });
    xhr.addEventListener("error", () => resolve({ ok: false, error: navigator.onLine ? "error" : "offline" }));
    xhr.addEventListener("abort", () => resolve({ ok: false, error: "aborted" }));
    xhr.send(file);
  });
  return { done, abort: () => xhr.abort() };
}
