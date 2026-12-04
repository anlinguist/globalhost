// Read-only code tools (ADR-0024, amendment 2026-12-04 "Code reads"): read_file, list_files, search_code. Each is a
// GitHub REST read with the owner's user token, which the globalhost-owner App limits to contents read (no write
// permission is involved). Everything GitHub returns (file text, names, paths, search fragments) is fenced as
// untrusted: a file in a repo can be written by anyone whose PR merged, and a PR head by anyone at all.
//
// Arguments are checked before any call: repo names as elsewhere, paths without `..`, `.`, empty or leading-slash
// segments, refs as a branch name, `pr:<n>` (the PR's head commit) or a commit SHA. Search queries can't carry a
// qualifier that widens the search past the one repo.
import { fenceUntrusted, UNTRUSTED_PREAMBLE } from "@globalhost/sanitize";
import { z } from "zod";
import { GitHubReader, PullSchema } from "./github.js";
import type { ToolResult } from "./tools.js";

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const repoArg = z
  .string()
  .regex(REPO)
  .refine((r) => !r.split("/")[1]!.startsWith(".") && !r.includes(".."), "not a repository name");

/** Characters a path may use. No `\`, `?`, `#`, `%`, `:` or controls; each segment is URI-encoded anyway. */
const PATH_CHARS = /^[A-Za-z0-9._@+=,~()[\] /-]+$/;
export const MAX_PATH = 400;

/** A repo-relative path: no leading `/`, no empty, `.` or `..` segment, nothing outside PATH_CHARS. */
export function validPath(p: string): boolean {
  if (p.length === 0 || p.length > MAX_PATH || !PATH_CHARS.test(p) || p.startsWith("/") || p.endsWith("/")) return false;
  return p.split("/").every((s) => s.length > 0 && s.length <= 255 && s !== "." && s !== ".." && s.trim() === s);
}

const PR_REF = /^pr:([1-9][0-9]{0,9})$/;
const SHA_REF = /^[0-9a-f]{7,40}$/;
const BRANCH_CHARS = /^[A-Za-z0-9._/-]{1,200}$/;

/** A branch name (git's ref rules, a safe subset), `pr:<n>`, or a commit SHA (7-40 lowercase hex). */
export function validRef(r: string): boolean {
  if (PR_REF.test(r) || SHA_REF.test(r)) return true;
  if (!BRANCH_CHARS.test(r)) return false;
  if (r.startsWith("/") || r.startsWith("-") || r.startsWith(".") || r.endsWith("/") || r.endsWith(".") || r.endsWith(".lock")) return false;
  return !r.includes("..") && !r.includes("//") && !r.includes("/.");
}

const pathArg = z.string().refine(validPath, "not a repository path");
const refArg = z.string().refine(validRef, "not a branch, pr:<n> or commit SHA");
const lineArg = z.number().int().min(1).max(1_000_000);

/**
 * Search qualifiers that only narrow a search within the repo. Any other `word:` (repo:, org:, user:, is:, fork:...)
 * is refused: GitHub ORs repeated repo: qualifiers, so one in the query would widen the search past the repo.
 */
const NARROWING = new Set(["path", "language", "filename", "extension", "in", "size"]);
export function validQuery(q: string): boolean {
  if (q.trim().length === 0 || q.length > 200 || [...q].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return false;
  for (const m of q.matchAll(/([A-Za-z_-]+)\s*:/g)) if (!NARROWING.has(m[1]!.toLowerCase())) return false;
  return true;
}

export const CODE_ARGS = {
  read_file: z
    .strictObject({ repo: repoArg, path: pathArg, ref: refArg.optional(), start_line: lineArg.optional(), end_line: lineArg.optional() })
    .refine((a) => a.start_line === undefined || a.end_line === undefined || a.end_line >= a.start_line, "end_line before start_line"),
  list_files: z.strictObject({ repo: repoArg, path: pathArg.optional(), ref: refArg.optional() }),
  search_code: z.strictObject({ repo: repoArg, query: z.string().refine(validQuery, "not a code search for one repo") }),
} as const;
export type CodeTool = keyof typeof CODE_ARGS;
export const isCodeTool = (n: string): n is CodeTool => Object.hasOwn(CODE_ARGS, n);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const REPO_PROP = { type: "string", pattern: REPO.source, description: "owner/name" };
const REF_PROP = { type: "string", maxLength: 200, description: "A branch, pr:<n> (that PR's head commit) or a commit SHA. Default: the repo's default branch." };

export const CODE_TOOLS = [
  {
    name: "read_file",
    title: "Read a file",
    description: `One text file from a repo, with line numbers. At most 1,500 lines or about 120 KB come back; pass start_line/end_line for another range. Binary files and files over 1 MB are refused.`,
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        path: { type: "string", maxLength: MAX_PATH, description: "Repo-relative path, no leading /" },
        ref: REF_PROP,
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["repo", "path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_files",
    title: "List a directory",
    description: "The entries of one directory in a repo (name, type, size). Omit path for the repo's root.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO_PROP, path: { type: "string", maxLength: MAX_PATH, description: "Repo-relative directory, no leading /" }, ref: REF_PROP },
      required: ["repo"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "search_code",
    title: "Search code",
    description:
      "GitHub code search within one repo: up to 20 files with matching fragments. It covers the repo's default branch only (not other branches or PRs). The query may use path:, language:, filename:, extension: and in: qualifiers.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO_PROP, query: { type: "string", maxLength: 200 } },
      required: ["repo", "query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
] as const;

export const MAX_LINES = 1500;
export const MAX_CHARS = 120_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 300;
const MAX_HITS = 20;

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");
/** Code keeps its exact characters (NFC, not NFKC); secrets are still masked. */
const fence = (source: string, text: string) => fenceUntrusted({ source, text }, { maxLength: MAX_CHARS + 2000, normalization: "NFC" });
const result = (header: string, source: string, body: string, note?: string): ToolResult => ({
  content: [{ type: "text", text: [UNTRUSTED_PREAMBLE, "", header, fence(source, body), ...(note ? [note] : [])].join("\n") }],
});
const refusal = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** The ref GitHub is asked for: a PR becomes its head commit (one extra read). */
async function resolveRef(gh: GitHubReader, repo: string, ref: string | undefined): Promise<{ query: string; shown: string }> {
  if (ref === undefined) return { query: "", shown: "the default branch" };
  const pr = PR_REF.exec(ref);
  if (pr) {
    const p = await gh.get(`/repos/${repo}/pulls/${pr[1]}`, PullSchema);
    if (!/^[0-9a-f]{40}$/.test(p.head.sha)) throw new z.ZodError([]);
    return { query: `?ref=${p.head.sha}`, shown: `PR #${pr[1]}'s head ${p.head.sha.slice(0, 12)}` };
  }
  return { query: `?ref=${encodeURIComponent(ref)}`, shown: ref };
}

const FileSchema = z.object({
  type: z.string(),
  size: z.number().int().nonnegative(),
  encoding: z.string().optional(),
  content: z.string().optional(),
});
const EntrySchema = z.object({ name: z.string(), path: z.string(), type: z.string(), size: z.number().int().nonnegative().optional() });

/** NUL bytes in the first 8 KB, or bytes that aren't UTF-8: not text. */
export function decodeText(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Numbered lines from start..end, cut at MAX_LINES lines or MAX_CHARS characters. */
export function numberLines(text: string, start = 1, end?: number): { body: string; first: number; last: number; total: number; cut: boolean } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  const first = Math.min(start, total);
  const wanted = Math.min(end ?? total, total);
  const width = String(wanted).length;
  const out: string[] = [];
  let chars = 0;
  let last = first - 1;
  for (let n = first; n <= wanted && out.length < MAX_LINES; n++) {
    const line = `${String(n).padStart(width)}\t${lines[n - 1]}`;
    if (chars + line.length + 1 > MAX_CHARS && out.length > 0) break;
    out.push(line.length > MAX_CHARS ? line.slice(0, MAX_CHARS) : line);
    chars += line.length + 1;
    last = n;
  }
  return { body: out.join("\n"), first, last, total, cut: last < wanted };
}

export async function runCodeTool(gh: GitHubReader, tool: CodeTool, raw: Record<string, unknown>): Promise<ToolResult> {
  if (tool === "search_code") {
    const a = raw as z.infer<(typeof CODE_ARGS)["search_code"]>;
    const q = encodeURIComponent(`${a.query} repo:${a.repo}`);
    const r = await gh.get(
      `/search/code?q=${q}&per_page=${MAX_HITS}`,
      z.object({
        total_count: z.number().int().nonnegative(),
        items: z.array(z.object({ path: z.string(), text_matches: z.array(z.object({ fragment: z.string() })).optional() })),
      }),
      "application/vnd.github.text-match+json",
    );
    const hits = r.items.slice(0, MAX_HITS);
    if (hits.length === 0) return { content: [{ type: "text", text: `No matches in ${a.repo}'s default branch.` }] };
    const body = hits
      .map((h) => [`${h.path}`, ...(h.text_matches ?? []).slice(0, 3).map((m) => m.fragment.slice(0, 400).replace(/^/gm, "    "))].join("\n"))
      .join("\n\n");
    return result(`Code search in ${a.repo} (default branch only): ${hits.length} of ${r.total_count} files.`, `code-search:${a.repo}`, body);
  }

  const a = raw as { repo: string; path?: string; ref?: string; start_line?: number; end_line?: number };
  const ref = await resolveRef(gh, a.repo, a.ref);
  const path = a.path ?? "";
  const data = await gh.get(`/repos/${a.repo}/contents/${enc(path)}${ref.query}`, z.union([z.array(EntrySchema), FileSchema]));

  if (tool === "list_files") {
    if (!Array.isArray(data)) return refusal(`${path} is a ${data.type === "file" ? "file" : "non-directory entry"}; use read_file.`);
    const sorted = [...data].sort((x, y) => (x.type === "dir" ? 0 : 1) - (y.type === "dir" ? 0 : 1) || x.name.localeCompare(y.name));
    const shown = sorted.slice(0, MAX_ENTRIES);
    const body = shown.map((e) => (e.type === "dir" ? `${e.name}/` : `${e.name}${e.type === "file" ? `\t${e.size ?? 0} B` : `\t(${e.type})`}`)).join("\n");
    const note = sorted.length > shown.length ? `[${sorted.length - shown.length} more entries not shown]` : undefined;
    return result(`${a.repo}/${path} at ${ref.shown}: ${data.length} entries.`, `repo-listing:${a.repo}`, body || "(empty)", note);
  }

  if (Array.isArray(data)) return refusal(`${path} is a directory; use list_files.`);
  if (data.type !== "file") return refusal(`${path} isn't a regular file (${data.type === "symlink" || data.type === "submodule" ? data.type : "other"}).`);
  if (data.size > MAX_FILE_BYTES || data.encoding !== "base64" || data.content === undefined) return refusal(`${path} is over 1 MB, too large to read.`);
  const text = decodeText(Uint8Array.from(atob(data.content.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
  if (text === null) return refusal(`${path} is a binary file; only text files can be read.`);
  const n = numberLines(text, a.start_line, a.end_line);
  if (n.total > 0 && (a.start_line ?? 1) > n.total) return refusal(`${path} has ${n.total} lines.`);
  const note = n.cut
    ? `[Truncated: showing lines ${n.first}-${n.last} of ${n.total}. Call read_file again with start_line ${n.last + 1} to read on.]`
    : undefined;
  return result(`${a.repo}:${path} at ${ref.shown}, lines ${n.first}-${n.last} of ${n.total}.`, `repo-file:${a.repo}`, n.body, note);
}
