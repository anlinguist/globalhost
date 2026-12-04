/**
 * What G.Host's session may ask the backend to do (ADR-0024 §2, §6), and the rules the backend applies before it
 * does anything:
 *
 * - The tool list. Reads map to the ADR-0021 read tools; writes to its write tools. G.Host only files, labels,
 *   steers and asks to ship: no `new_product`/`start_product`, nothing that builds or runs code.
 * - Arguments are checked here with the MCP server's own patterns before any call goes out.
 * - Every write waits for the owner's tap in the app (the harness), so untrusted text read by the model can at most
 *   make it *propose* a write, which the owner sees in full before anything happens.
 * - The taint rule: once a session has read a private product's data, it may write only to that product's repo and
 *   never to a public one. Reading an unconfigured repo is refused; an inbox over every product that names a repo
 *   G.Host doesn't know taints the session completely (no writes at all).
 */
import { z } from "zod";
import { BRIEF_ACTIONS } from "./briefing.js";
import type { Connectors, GhostRepo } from "./config.js";

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const repoArg = z
  .string()
  .regex(REPO)
  .refine((r) => !r.split("/")[1]!.startsWith(".") && !r.includes(".."), "not a repository name");
const numberArg = z.number().int().min(1).max(9_999_999_999);

/** Repo-relative paths and refs for the code reads, with the MCP server's own rules (packages/mcp `code.ts`). */
const PATH_CHARS = /^[A-Za-z0-9._@+=,~()[\] /-]+$/;
export const MAX_PATH = 400;
export function validPath(p: string): boolean {
  if (p.length === 0 || p.length > MAX_PATH || !PATH_CHARS.test(p) || p.startsWith("/") || p.endsWith("/")) return false;
  return p.split("/").every((s) => s.length > 0 && s.length <= 255 && s !== "." && s !== ".." && s.trim() === s);
}
/** A branch name (a safe subset of git's rules), `pr:<n>` (that PR's head), or a commit SHA. */
export function validRef(r: string): boolean {
  if (/^pr:[1-9][0-9]{0,9}$/.test(r) || /^[0-9a-f]{7,40}$/.test(r)) return true;
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(r)) return false;
  if (r.startsWith("/") || r.startsWith("-") || r.startsWith(".") || r.endsWith("/") || r.endsWith(".") || r.endsWith(".lock")) return false;
  return !r.includes("..") && !r.includes("//") && !r.includes("/.");
}
/** A code search that stays in its repo: only qualifiers that narrow (repo:, org:, user: and the rest are refused). */
const NARROWING = new Set(["path", "language", "filename", "extension", "in", "size"]);
export function validQuery(q: string): boolean {
  if (q.trim().length === 0 || q.length > 200 || [...q].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return false;
  for (const m of q.matchAll(/([A-Za-z_-]+)\s*:/g)) if (!NARROWING.has(m[1]!.toLowerCase())) return false;
  return true;
}
const pathArg = z.string().refine(validPath, "not a repository path");
const refArg = z.string().refine(validRef, "not a branch, pr:<n> or commit SHA");
const lineArg = z.number().int().min(1).max(1_000_000);
const emailArg = z.email().max(254);

export const READ_TOOLS = ["products", "inbox", "item", "status", "read_file", "list_files", "search_code"] as const;
/** Reads of a repo's code (ADR-0024, amendment 2026-12-04 "Code reads"): read-only, through the same MCP grant. */
export const CODE_TOOLS = ["read_file", "list_files", "search_code"] as const;
export const isCodeTool = (n: string): n is (typeof CODE_TOOLS)[number] => (CODE_TOOLS as readonly string[]).includes(n);
export const WRITE_TOOLS = ["file_idea", "plan", "build", "steer", "discard", "fix_review", "ship", "share_preview", "revoke_share"] as const;
/** Handled by the backend itself, never sent to the MCP server. */
export const LOCAL_TOOLS = ["memory_read", "propose_preference", "connector_read", "suggest_action"] as const;

export type ReadTool = (typeof READ_TOOLS)[number];
export type WriteTool = (typeof WRITE_TOOLS)[number];
export type LocalTool = (typeof LOCAL_TOOLS)[number];
export type ToolName = ReadTool | WriteTool | LocalTool;

export const isReadTool = (n: string): n is ReadTool => (READ_TOOLS as readonly string[]).includes(n);
export const isWriteTool = (n: string): n is WriteTool => (WRITE_TOOLS as readonly string[]).includes(n);
export const isLocalTool = (n: string): n is LocalTool => (LOCAL_TOOLS as readonly string[]).includes(n);

/** The arguments the model may pass, per tool (MCP's own `structured` flag is the backend's to set, never the model's). */
export const ARGS = {
  products: z.strictObject({}),
  inbox: z.strictObject({ repo: repoArg.optional() }),
  item: z.strictObject({ repo: repoArg, number: numberArg }),
  status: z.strictObject({}),
  read_file: z
    .strictObject({ repo: repoArg, path: pathArg, ref: refArg.optional(), start_line: lineArg.optional(), end_line: lineArg.optional() })
    .refine((a) => a.start_line === undefined || a.end_line === undefined || a.end_line >= a.start_line, "end_line before start_line"),
  list_files: z.strictObject({ repo: repoArg, path: pathArg.optional(), ref: refArg.optional() }),
  search_code: z.strictObject({ repo: repoArg, query: z.string().refine(validQuery, "not a code search for one repo") }),
  file_idea: z.strictObject({ repo: repoArg, title: z.string().min(1).max(256), body: z.string().max(8000).optional() }),
  plan: z.strictObject({ repo: repoArg, number: numberArg }),
  build: z.strictObject({ repo: repoArg, number: numberArg }),
  steer: z.strictObject({ repo: repoArg, number: numberArg, body: z.string().min(1).max(8000).refine((t) => t.trim().length > 0, "empty") }),
  discard: z.strictObject({ repo: repoArg, number: numberArg }),
  fix_review: z.strictObject({ repo: repoArg, number: numberArg }),
  ship: z.strictObject({ repo: repoArg, pr: numberArg }),
  share_preview: z.strictObject({ repo: repoArg, number: numberArg, email: emailArg, days: z.number().int().min(1).max(30).optional() }),
  revoke_share: z.strictObject({ repo: repoArg, number: numberArg, email: emailArg.optional() }),
  memory_read: z.strictObject({ repo: repoArg }),
  propose_preference: z.strictObject({
    repo: repoArg,
    preference: z.string().min(1).max(300),
    /** The exact text of a kept preference this one replaces; omit to add one. */
    replaces: z.string().min(1).max(300).optional(),
  }),
  connector_read: z.strictObject({
    connector: z.enum(["cloudflare", "gcp", "sentry", "posthog"]),
    repo: repoArg,
    query: z.string().min(1).max(500),
  }),
  /** No effect but highlighting one of the buttons the app offered under a briefing (the harness checks it was offered). */
  suggest_action: z.strictObject({ action_id: z.enum(BRIEF_ACTIONS) }),
} as const satisfies Record<ToolName, z.ZodType>;

export interface ToolDef {
  type: "custom";
  name: ToolName;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}

const R = { type: "string", pattern: REPO.source, description: "owner/name of a product repo" };
const N = { type: "integer", minimum: 1 };
const P = { type: "string", maxLength: MAX_PATH, description: "repo-relative path, no leading / and no .." };
const REF = { type: "string", maxLength: 200, description: "branch, pr:<n> or commit SHA; default: the default branch" };
const obj = (properties: Record<string, unknown>, required: string[] = []): ToolDef["input_schema"] => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const WRITE_NOTE = " The owner sees this write and must tap Confirm before it happens.";

/** The custom tools the agent is created with. `connector_read` only when a connector is on. */
export function toolDefinitions(connectors: Connectors): ToolDef[] {
  const defs: ToolDef[] = [
    { type: "custom", name: "products", description: "List the owner's products (repos with a factory.yaml) and their parts.", input_schema: obj({}) },
    { type: "custom", name: "inbox", description: "What needs the owner: factory PRs, plans awaiting approval, questions, failed runs. Pass repo to scope it to one product.", input_schema: obj({ repo: R }) },
    { type: "custom", name: "item", description: "One issue or PR: state, labels, body, recent comments; for a PR its preview, CI, review verdict and cost.", input_schema: obj({ repo: R, number: N }, ["repo", "number"]) },
    { type: "custom", name: "status", description: "Pause and spend state of the factory.", input_schema: obj({}) },
    {
      type: "custom",
      name: "read_file",
      description:
        "Read one text file of a product repo, with line numbers. ref: a branch, pr:<n> (that PR's head) or a commit SHA; default the default branch. At most 1,500 lines or about 120 KB per call: use start_line/end_line for a range. Binary files are refused.",
      input_schema: obj({ repo: R, path: P, ref: REF, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } }, ["repo", "path"]),
    },
    { type: "custom", name: "list_files", description: "List one directory of a product repo (name, type, size). Omit path for the root.", input_schema: obj({ repo: R, path: P, ref: REF }, ["repo"]) },
    {
      type: "custom",
      name: "search_code",
      description:
        "GitHub code search in one product repo: up to 20 files with matching fragments. It covers the default branch only, not other branches or PRs (use read_file with a ref for those). Qualifiers allowed: path:, language:, filename:, extension:, in:.",
      input_schema: obj({ repo: R, query: { type: "string", minLength: 1, maxLength: 200 } }, ["repo", "query"]),
    },
    { type: "custom", name: "memory_read", description: "This product's remembered summary: open work, recent decisions, the owner's confirmed preferences.", input_schema: obj({ repo: R }, ["repo"]) },
    {
      type: "custom",
      name: "propose_preference",
      description: "Propose remembering a preference the owner stated in this chat. The owner sees it as a diff and it is kept only if they confirm.",
      input_schema: obj({ repo: R, preference: { type: "string", maxLength: 300 }, replaces: { type: "string", maxLength: 300 } }, ["repo", "preference"]),
    },
    {
      type: "custom",
      name: "suggest_action",
      description:
        "In a conversation about one inbox item, recommend which of the buttons the app offered under your briefing is the right next step. It only highlights that button; it does nothing else, and the owner decides. Only the ids you were told are offered are accepted.",
      input_schema: obj({ action_id: { type: "string", enum: [...BRIEF_ACTIONS] } }, ["action_id"]),
    },
    {
      type: "custom",
      name: "file_idea",
      description: `Open an issue in a product repo, as the owner. Starts no work.${WRITE_NOTE}`,
      input_schema: obj({ repo: R, title: { type: "string", minLength: 1, maxLength: 256 }, body: { type: "string", maxLength: 8000 } }, ["repo", "title"]),
    },
    { type: "custom", name: "plan", description: `Add factory:plan to an issue so the planner writes a plan.${WRITE_NOTE}`, input_schema: obj({ repo: R, number: N }, ["repo", "number"]) },
    { type: "custom", name: "build", description: `Add factory:build to an issue with an approved plan; the factory's dispatcher builds it.${WRITE_NOTE}`, input_schema: obj({ repo: R, number: N }, ["repo", "number"]) },
    {
      type: "custom",
      name: "steer",
      description: `Comment on a factory issue or PR as the owner (revise a plan, redirect the builder).${WRITE_NOTE}`,
      input_schema: obj({ repo: R, number: N, body: { type: "string", minLength: 1, maxLength: 8000 } }, ["repo", "number", "body"]),
    },
    { type: "custom", name: "discard", description: `Close a factory issue or PR.${WRITE_NOTE}`, input_schema: obj({ repo: R, number: N }, ["repo", "number"]) },
    { type: "custom", name: "fix_review", description: `Ask for one builder round on the factory review's findings.${WRITE_NOTE}`, input_schema: obj({ repo: R, number: N }, ["repo", "number"]) },
    { type: "custom", name: "ship", description: `Ask to merge a factory PR. Returns a ship-page link the owner confirms with their passkey; nothing merges before that.${WRITE_NOTE}`, input_schema: obj({ repo: R, pr: N }, ["repo", "pr"]) },
    {
      type: "custom",
      name: "share_preview",
      description: `Share a factory PR's preview with one guest. Returns a link the owner confirms with their passkey.${WRITE_NOTE}`,
      input_schema: obj({ repo: R, number: N, email: { type: "string", maxLength: 254 }, days: { type: "integer", minimum: 1, maximum: 30 } }, ["repo", "number", "email"]),
    },
    { type: "custom", name: "revoke_share", description: `End guest shares of a PR's preview.${WRITE_NOTE}`, input_schema: obj({ repo: R, number: N, email: { type: "string", maxLength: 254 } }, ["repo", "number"]) },
  ];
  const on = Object.entries(connectors).filter(([, v]) => v === "read").map(([k]) => k);
  if (on.length > 0) {
    defs.push({
      type: "custom",
      name: "connector_read",
      description: `Read-only data from a connector (${on.join(", ")}) about one product.`,
      input_schema: obj({ connector: { type: "string", enum: on }, repo: R, query: { type: "string", maxLength: 500 } }, ["connector", "repo", "query"]),
    });
  }
  return defs;
}

// ---- products and the taint rule ---------------------------------------------------------------------------------------

/** "*": the session has read data of a product the backend can't place, so it may write nowhere. */
export const UNKNOWN = "*";
/** Persisted with the taint set: the conversation includes files the owner attached (ADR-0024, 2026-12-04). */
export const OWNER_ATTACHED = "owner-attached";
/** The line a Confirm card carries for a public write in a conversation with attachments. */
export const ATTACHMENT_WARNING = "This conversation includes your attachments. This posts to a public repo.";

export class Directory {
  private readonly byName = new Map<string, GhostRepo>();
  constructor(repos: readonly GhostRepo[]) {
    for (const r of repos) this.byName.set(r.name.toLowerCase(), r);
  }
  get(name: string): GhostRepo | undefined {
    return this.byName.get(name.toLowerCase());
  }
  all(): GhostRepo[] {
    return [...this.byName.values()];
  }
  privateRepos(): string[] {
    return [...this.byName.values()].filter((r) => r.visibility === "private").map((r) => r.name.toLowerCase());
  }
}

export type Refusal = { ok: false; code: "unknown_repo" | "tainted" | "bad_args" | "not_allowed"; text: string };

/** The products whose data a session has read. Writes are checked against it. */
export class Taint {
  private readonly repos = new Set<string>();
  /** The owner attached a file in this conversation: its content may be anything, private data included. */
  private attached = false;
  /** Repos the owner named in their own typed text in this conversation (lowercased owner/name). */
  private readonly named = new Set<string>();
  constructor(private readonly dir: Directory) {}

  get ownerAttached(): boolean {
    return this.attached;
  }

  get size(): number {
    return this.repos.size;
  }
  has(repo: string): boolean {
    return this.repos.has(repo.toLowerCase());
  }
  /** The private products read (and UNKNOWN). */
  list(): string[] {
    return [...this.repos].sort();
  }
  /** What a transcript keeps: list() plus OWNER_ATTACHED when set. */
  saved(): string[] {
    return this.attached ? [...this.list(), OWNER_ATTACHED] : this.list();
  }

  /** A message carried owner attachments. */
  noteAttachments(): void {
    this.attached = true;
  }

  /**
   * The owner's own typed text (never model text, tool output or file content): each configured repo it names, as
   * owner/name or by its bare name, may receive a public write despite attachments.
   */
  noteOwnerText(text: string): void {
    const t = text.toLowerCase();
    for (const r of this.dir.all()) {
      const full = r.name.toLowerCase();
      const short = full.split("/")[1]!;
      if (t.includes(full) || containsWord(t, short)) this.named.add(full);
    }
  }

  /** The Confirm card's warning for this write, if any. */
  warningFor(repo: string): string | undefined {
    const r = this.dir.get(repo);
    return this.attached && r?.visibility === "public" ? ATTACHMENT_WARNING : undefined;
  }

  /**
   * A resumed conversation's saved set (conversations.ts). An entry that no longer names a configured private product
   * (the config changed, or the transcript is odd) becomes UNKNOWN: fail closed, no writes at all.
   */
  restore(saved: readonly string[]): void {
    for (const s of saved) {
      if (s === OWNER_ATTACHED) {
        this.attached = true;
        continue;
      }
      const r = s === UNKNOWN ? undefined : this.dir.get(s);
      this.repos.add(r && r.visibility === "private" ? r.name.toLowerCase() : UNKNOWN);
    }
  }

  /** Before a read: unconfigured repos aren't read at all. */
  checkRead(repo: string | undefined): { ok: true } | Refusal {
    if (repo === undefined || this.dir.get(repo)) return { ok: true };
    return { ok: false, code: "unknown_repo", text: `${repo} isn't one of the products G.Host is configured for, so it wasn't read.` };
  }

  private taint(repo: string): void {
    const r = this.dir.get(repo);
    if (!r) this.repos.add(UNKNOWN);
    else if (r.visibility === "private") this.repos.add(r.name.toLowerCase());
  }

  /**
   * After a read. `structured` is the MCP structuredContent (inbox and item return one); every `repo` string in it is
   * collected, so an inbox over all products taints with each private product it actually showed, and with UNKNOWN
   * for any repo the backend doesn't know. Without a structured copy, an unscoped inbox taints with UNKNOWN.
   */
  noteRead(tool: ToolName, args: { repo?: string }, structured?: Record<string, unknown>): void {
    // `status` names no product (pause, sign-in, grants, passkeys). `products` does: it is handled below.
    if (tool === "status" || tool === "propose_preference") return;
    if (tool === "products") return this.noteProducts(structured);
    if (args.repo !== undefined) this.taint(args.repo);
    if (tool !== "inbox" || args.repo !== undefined) return;
    if (!structured) {
      this.repos.add(UNKNOWN);
      return;
    }
    for (const repo of collectRepos(structured)) this.taint(repo);
  }

  /**
   * `products` names every product, private ones included. The stricter reading: each private product it lists taints
   * the session (so a public write is refused afterwards), a private one G.Host isn't configured for taints it with
   * UNKNOWN (no writes at all), and so does an answer without a readable structured copy.
   */
  private noteProducts(structured?: Record<string, unknown>): void {
    const list = structured?.products;
    if (!Array.isArray(list)) {
      this.repos.add(UNKNOWN);
      return;
    }
    for (const p of list.slice(0, 500)) {
      const o = typeof p === "object" && p !== null ? (p as Record<string, unknown>) : {};
      const repo = typeof o.repo === "string" && REPO.test(o.repo) ? o.repo : undefined;
      if (o.private === false && repo) continue;
      const r = repo ? this.dir.get(repo) : undefined;
      this.repos.add(r && r.visibility === "private" && o.private === true ? r.name.toLowerCase() : UNKNOWN);
    }
  }

  /** The rule itself (ADR-0024 §6). */
  checkWrite(repo: string): { ok: true } | Refusal {
    const r = this.dir.get(repo);
    if (!r) return { ok: false, code: "unknown_repo", text: `${repo} isn't one of the products G.Host is configured for.` };
    if (this.repos.size === 0 || (this.repos.size === 1 && this.repos.has(r.name.toLowerCase()))) return this.checkAttached(r);
    const why = this.repos.has(UNKNOWN)
      ? "this conversation has read data from a product G.Host can't place"
      : `this conversation has read private data from ${this.list().join(", ")}`;
    return { ok: false, code: "tainted", text: `Refused: ${why}, so it can write only to that one private product's repo. Start a new chat to act on ${r.name}.` };
  }

  /** With owner attachments, a public repo gets a write only if the owner named it in their own text here. */
  private checkAttached(r: GhostRepo): { ok: true } | Refusal {
    if (!this.attached || r.visibility !== "public" || this.named.has(r.name.toLowerCase())) return { ok: true };
    return {
      ok: false,
      code: "tainted",
      text: `Refused: this conversation includes the owner's attachments, so it writes to a public repo only when the owner has named that repo (${r.name}) in their own message. Ask the owner.`,
    };
  }
}

/** `word` in `text` with no repo-name character on either side. */
function containsWord(text: string, word: string): boolean {
  const edge = /[a-z0-9._/-]/;
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const before = at === 0 ? "" : text[at - 1]!;
    const after = text[at + word.length] ?? "";
    // A trailing "." ends a sentence, so it doesn't join the name.
    if (!edge.test(before) && (after === "" || after === "." || !edge.test(after))) return true;
  }
  return false;
}

/** Every string under a `repo` key, at any depth (bounded). */
export function collectRepos(v: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 6 || out.size > 500) return out;
  if (Array.isArray(v)) for (const x of v.slice(0, 2000)) collectRepos(x, out, depth + 1);
  else if (typeof v === "object" && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      if (k === "repo" && typeof x === "string") out.add(REPO.test(x) ? x : UNKNOWN);
      else collectRepos(x, out, depth + 1);
    }
  }
  return out;
}

export type Checked<T extends ToolName> = { ok: true; tool: T; args: z.infer<(typeof ARGS)[T]> } | Refusal;

export function parseArgs(name: string, input: unknown): Checked<ToolName> {
  if (!isReadTool(name) && !isWriteTool(name) && !isLocalTool(name)) return { ok: false, code: "not_allowed", text: `There is no tool called ${JSON.stringify(name.slice(0, 40))}.` };
  const r = ARGS[name].safeParse(input);
  if (!r.success) return { ok: false, code: "bad_args", text: `The arguments for ${name} weren't valid.` };
  return { ok: true, tool: name, args: r.data } as Checked<ToolName>;
}

/** One line the owner reads before confirming a write. Built from checked arguments only. */
export function describeWrite(tool: WriteTool, a: Record<string, unknown>): string {
  const ref = `${String(a.repo)}#${String(a.number ?? a.pr ?? "")}`;
  switch (tool) {
    case "file_idea":
      return `Open an issue in ${String(a.repo)}`;
    case "plan":
      return `Add factory:plan to ${ref}`;
    case "build":
      return `Add factory:build to ${ref} (the dispatcher builds it)`;
    case "steer":
      return `Comment on ${ref} as you`;
    case "discard":
      return `Close ${ref}`;
    case "fix_review":
      return `Add factory:fix-review to ${ref}`;
    case "ship":
      return `Ask to ship ${ref} (you confirm on the ship page with your passkey)`;
    case "share_preview":
      return `Share ${ref}'s preview with a guest (you confirm on the ship page)`;
    case "revoke_share":
      return `End preview shares of ${ref}`;
  }
}
