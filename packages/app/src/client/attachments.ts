// What the composer accepts as an attachment, checked before anything is uploaded (the backend checks again). No DOM
// here, so it is tested directly.
//   images: PNG, JPEG, WebP, GIF, up to 5 MB (no SVG: it can carry script)
//   PDF: up to 10 MB
//   text: plain text, Markdown, CSV, JSON, up to 1 MB
//   at most 5 per message

export type AttachmentKind = "image" | "pdf" | "text";

const MB = 1024 * 1024;
export const MAX_PER_MESSAGE = 5;
export const LIMIT: Record<AttachmentKind, number> = { image: 5 * MB, pdf: 10 * MB, text: 1 * MB };

/** The MIME types accepted, each with its kind. */
export const TYPES: Readonly<Record<string, AttachmentKind>> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "application/pdf": "pdf",
  "text/plain": "text",
  "text/markdown": "text",
  "text/csv": "text",
  "application/json": "text",
};

/** By extension, for files the browser gives no (or a generic) type: iOS often does for .md and .csv. */
const BY_EXTENSION: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
};

/** The file input's `accept`: the types and their extensions. */
export const ACCEPT = [...Object.keys(TYPES), ...Object.keys(BY_EXTENSION).map((e) => `.${e}`)].join(",");

/** The accepted MIME type for a file, or null. A declared type wins over the extension unless it is generic. */
export function typeOf(name: string, declared: string): string | null {
  const t = declared.split(";")[0]!.trim().toLowerCase();
  if (t in TYPES) return t;
  // Some systems label Markdown text/x-markdown.
  if (t === "text/x-markdown") return "text/markdown";
  if (t !== "" && t !== "application/octet-stream") return null;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null;
}

export const kindOf = (type: string): AttachmentKind | null => TYPES[type] ?? null;

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / MB).toFixed(1).replace(/\.0$/, "")} MB`;
}

const KIND_NAME: Record<AttachmentKind, string> = { image: "Images", pdf: "PDFs", text: "Text files" };

/** A short, single-line copy of a file name for messages: no controls, at most 60 characters. */
export function shortName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim() || "file";
  return clean.length > 60 ? `${clean.slice(0, 40)}…${clean.slice(-15)}` : clean;
}

export interface Candidate {
  name: string;
  type: string;
  size: number;
}

export interface Checked<T extends Candidate> {
  accepted: Array<{ file: T; type: string; kind: AttachmentKind }>;
  errors: string[];
}

/** Checks new files against the rules, given how many are already attached. Order is kept; what doesn't fit is said. */
export function checkFiles<T extends Candidate>(files: readonly T[], alreadyAttached: number): Checked<T> {
  const accepted: Checked<T>["accepted"] = [];
  const errors: string[] = [];
  let over = 0;
  for (const file of files) {
    const type = typeOf(file.name, file.type);
    const kind = type ? kindOf(type) : null;
    if (!type || !kind) {
      errors.push(`${shortName(file.name)} can't be attached. Attach PNG, JPEG, WebP or GIF images, PDFs, or text, Markdown, CSV or JSON files.`);
      continue;
    }
    if (file.size === 0) {
      errors.push(`${shortName(file.name)} is empty.`);
      continue;
    }
    if (file.size > LIMIT[kind]) {
      const size = formatSize(file.size);
      const cap = formatSize(LIMIT[kind]);
      errors.push(`${shortName(file.name)} is too large (${size === cap ? `over ${cap}` : size}). ${KIND_NAME[kind]} can be up to ${cap}.`);
      continue;
    }
    if (alreadyAttached + accepted.length >= MAX_PER_MESSAGE) {
      over++;
      continue;
    }
    accepted.push({ file, type, kind });
  }
  if (over > 0) errors.push(`Up to ${MAX_PER_MESSAGE} files per message. ${over === 1 ? "1 file wasn't" : `${over} files weren't`} added.`);
  return { accepted, errors };
}

/** X-Filename's encoded length, at most: under the Worker's 1024 printable-ASCII limit. */
export const MAX_FILENAME_HEADER = 1000;

/**
 * The name sent in X-Filename: URI-encoded UTF-8 (a header carries bytes only). Controls, path separators and lone
 * surrogates (which can't be encoded) are dropped; at most 100 characters (code points, the backend's display limit),
 * fewer if their encoding would pass MAX_FILENAME_HEADER.
 */
export function filenameHeader(name: string): string {
  let chars = Array.from(name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]/gu, "").trim()).slice(0, 100);
  while (chars.length > 0 && encodeURIComponent(chars.join("")).length > MAX_FILENAME_HEADER) chars = chars.slice(0, -1);
  return encodeURIComponent(chars.join("").trim() || "file");
}
