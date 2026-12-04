/**
 * Files the owner attaches to a chat message (ADR-0024, amendment 2026-12-04).
 *
 * - Allowlist: a type is accepted only when the declared Content-Type AND the bytes' own signature agree. PNG, JPEG,
 *   WebP and GIF up to 5 MB; PDF up to 10 MB; plain text, Markdown, CSV and JSON up to 1 MB, valid UTF-8 with no NUL
 *   (JSON must also parse). Anything else is refused.
 * - The filename is display text only: path parts, controls and odd characters are dropped. Objects are named by a
 *   random 144-bit id, never by the filename.
 * - Stored under `gs://<control>/ghost/attachments/<id>/` (bytes `data`, `meta.json`), so the existing `ghost/` grant,
 *   reader exclusion and 90-day lifecycle rule cover it.
 * - An attachment is bound to the first conversation that sends it and can't be sent from any other, so a file shared
 *   in a conversation that read private data can't be carried into a fresh, untainted one by its id.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { BlobStore, ObjectStore } from "./gcp.js";

export const ATTACHMENTS_PREFIX = "ghost/attachments/";
export const ID_RE = /^[A-Za-z0-9_-]{24}$/;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const TEXT_TYPES = ["text/plain", "text/markdown", "text/csv", "application/json"] as const;
export const ALLOWED_TYPES = [...IMAGE_TYPES, "application/pdf", ...TEXT_TYPES] as const;
export type AttachmentType = (typeof ALLOWED_TYPES)[number];

const MB = 1024 * 1024;
/** The largest body any type may have; the HTTP layer stops reading past it. */
export const MAX_ATTACHMENT_BYTES = 10 * MB;

export function maxBytesFor(type: AttachmentType): number {
  if ((IMAGE_TYPES as readonly string[]).includes(type)) return 5 * MB;
  if (type === "application/pdf") return 10 * MB;
  return 1 * MB;
}

export const isImage = (t: string): boolean => (IMAGE_TYPES as readonly string[]).includes(t);
export const isText = (t: string): boolean => (TEXT_TYPES as readonly string[]).includes(t);

/**
 * The declared type, from a Content-Type header: one allowed media type, with at most a `charset=utf-8` parameter
 * (text types only). null for anything else.
 */
export function declaredType(header: string | undefined): AttachmentType | null {
  if (!header || header.length > 100) return null;
  const [media, ...params] = header.split(";").map((p) => p.trim().toLowerCase());
  if (!(ALLOWED_TYPES as readonly string[]).includes(media ?? "")) return null;
  const type = media as AttachmentType;
  for (const p of params) {
    if (p === "") continue;
    if (!isText(type) || p.replace(/\s+/g, "") !== "charset=utf-8") return null;
  }
  return type;
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** What the bytes are, by signature; "text" for valid UTF-8 with no NUL; null for anything else. */
export function sniff(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "application/pdf" | "text" | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "image/gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(b, ascii("%PDF-"))) return "application/pdf";
  if (b.includes(0)) return null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return "text";
  } catch {
    return null;
  }
}

/** Display-only: the last path part, letters/digits/space/`._()-` kept, at most 100 characters, never empty. */
export function sanitizeFilename(raw: string | undefined): string {
  let name = raw ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep it as sent
  }
  name = name.normalize("NFKC").split(/[\\/]/).pop() ?? "";
  name = name
    .replace(/[^\p{L}\p{N} ._()-]/gu, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+/, "")
    .trim()
    .slice(0, 100)
    .trim();
  return name || "file";
}

export interface AttachmentInfo {
  id: string;
  name: string;
  type: AttachmentType;
  size: number;
}

export const AttachmentMetaSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().regex(ID_RE),
  name: z.string().min(1).max(100),
  type: z.enum(ALLOWED_TYPES),
  size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  createdAt: z.number(),
  /** The conversation it was first sent in; only that one may send or keep it. */
  conversation: z.string().regex(ID_RE).optional(),
});
export type AttachmentMeta = z.infer<typeof AttachmentMetaSchema>;

export type UploadResult =
  | { ok: true; info: AttachmentInfo }
  | { ok: false; status: 400 | 413 | 415 | 422; error: "bad_request" | "too_large" | "unsupported_type" | "pdf_pages_unknown" | "pdf_too_many_pages" };

/** Pages a PDF attachment may have. */
export const MAX_PDF_PAGES = 30;

/**
 * A PDF's page count when it can be read reliably from its bytes: every page object in plain view, none hidden in a
 * compressed object stream or an encrypted file. null otherwise (the upload is refused: its cost can't be bounded).
 */
export function pdfPages(b: Uint8Array): number | null {
  const s = Buffer.from(b).toString("latin1");
  if (/\/ObjStm\b/.test(s) || /\/Encrypt\b/.test(s)) return null;
  const pages = s.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;
  return pages > 0 ? pages : null;
}

const metaName = (id: string) => `${ATTACHMENTS_PREFIX}${id}/meta.json`;
const dataName = (id: string) => `${ATTACHMENTS_PREFIX}${id}/data`;

/** An attachment's bytes, ready to go to the model. */
export interface LoadedAttachment {
  meta: AttachmentMeta;
  bytes: Uint8Array;
}

export class Attachments {
  constructor(
    private readonly store: ObjectStore & BlobStore,
    private readonly now: () => number,
  ) {}

  /** Checks and stores one upload. `declared` is the request's Content-Type, `filename` its X-Filename. */
  async upload(declared: string | undefined, filename: string | undefined, bytes: Uint8Array): Promise<UploadResult> {
    const type = declaredType(declared);
    if (!type) return { ok: false, status: 415, error: "unsupported_type" };
    if (bytes.byteLength === 0) return { ok: false, status: 400, error: "bad_request" };
    if (bytes.byteLength > maxBytesFor(type)) return { ok: false, status: 413, error: "too_large" };
    const sniffed = sniff(bytes);
    const matches = isText(type) ? sniffed === "text" : sniffed === type;
    if (!matches) return { ok: false, status: 415, error: "unsupported_type" };
    if (type === "application/json") {
      try {
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return { ok: false, status: 415, error: "unsupported_type" };
      }
    }
    if (type === "application/pdf") {
      const pages = pdfPages(bytes);
      if (pages === null) return { ok: false, status: 422, error: "pdf_pages_unknown" };
      if (pages > MAX_PDF_PAGES) return { ok: false, status: 422, error: "pdf_too_many_pages" };
    }
    const meta: AttachmentMeta = { version: 1, id: randomBytes(18).toString("base64url"), name: sanitizeFilename(filename), type, size: bytes.byteLength, createdAt: this.now() };
    if ((await this.store.putBlob(dataName(meta.id), bytes, type)) !== "ok") throw new Error("attachment id collision");
    if ((await this.store.write(metaName(meta.id), `${JSON.stringify(meta)}\n`, "0")) !== "ok") throw new Error("attachment id collision");
    return { ok: true, info: infoOf(meta) };
  }

  async meta(id: string): Promise<{ meta: AttachmentMeta; generation: string } | null> {
    if (!ID_RE.test(id)) return null;
    const obj = await this.store.read(metaName(id));
    if (!obj) return null;
    try {
      const r = AttachmentMetaSchema.safeParse(JSON.parse(obj.body));
      return r.success && r.data.id === id ? { meta: r.data, generation: obj.generation } : null;
    } catch {
      return null;
    }
  }

  /** The bytes and type, for GET /attachments/:id. null when missing (or expired). */
  async get(id: string): Promise<LoadedAttachment | null> {
    const m = await this.meta(id);
    if (!m) return null;
    const bytes = await this.store.getBlob(dataName(id), maxBytesFor(m.meta.type));
    return bytes ? { meta: m.meta, bytes } : null;
  }

  /**
   * Loads the attachments a message names, for `conversation`. null when any id is malformed, unknown, expired,
   * repeated or already bound to another conversation: then nothing is sent.
   */
  async prepare(ids: readonly string[], conversation: string): Promise<LoadedAttachment[] | null> {
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE || new Set(ids).size !== ids.length) return null;
    const out: LoadedAttachment[] = [];
    for (const id of ids) {
      const m = await this.meta(id);
      if (!m) return null;
      if (m.meta.conversation !== undefined && m.meta.conversation !== conversation) return null;
      const bytes = await this.store.getBlob(dataName(id), maxBytesFor(m.meta.type));
      if (!bytes) return null;
      out.push({ meta: m.meta, bytes });
    }
    return out;
  }

  /**
   * Binds prepared attachments to `conversation` (compare-and-swap on each meta object, so two conversations racing
   * for one id can't both win). False when any is now another conversation's.
   */
  async bind(atts: readonly LoadedAttachment[], conversation: string): Promise<boolean> {
    for (const a of atts) {
      const m = await this.meta(a.meta.id);
      if (!m) return false;
      if (m.meta.conversation === conversation) continue;
      if (m.meta.conversation !== undefined) return false;
      const bound: AttachmentMeta = { ...m.meta, conversation };
      if ((await this.store.write(metaName(a.meta.id), `${JSON.stringify(bound)}\n`, m.generation)) !== "ok") return false;
    }
    return true;
  }

  /** Deletes an attachment's objects when it belongs to `conversation` (which is being deleted). */
  async remove(id: string, conversation: string): Promise<void> {
    const m = await this.meta(id);
    if (!m || m.meta.conversation !== conversation) return;
    await this.store.delete(dataName(id));
    await this.store.delete(metaName(id));
  }
}

export const infoOf = (m: AttachmentMeta): AttachmentInfo => ({ id: m.id, name: m.name, type: m.type, size: m.size });
