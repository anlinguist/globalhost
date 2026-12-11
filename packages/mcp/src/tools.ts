// The read-only tools (ADR-0021 §4): products, inbox, item, status. Each maps to GitHub reads with the owner's
// user token (status reads only server state and the public pause mirror). Text not written by the owner is
// sanitized and fenced as untrusted (§5); owner text is sanitized and can't open or close a fence.
//
// `inbox` and `item` also return `structuredContent` when asked (`structured: true`, for the G.Host app, ADR-0030 §5):
// the same facts as fields, so the app needn't parse prose. Their text output is unchanged. Every free-text field in it
// is a StructuredText: sanitized like the text output, and marked `trusted: false` unless the owner wrote it; the app
// shows those marked as not the owner's, inside their own box, never as a link, button or markup it didn't make.
import { MERGE_DECISION_CHECK, MERGE_POLICY_CHECK, MERGE_POLICY_CODES } from "@globalhost/core";
import { fenceUntrusted, neutralizeFenceTags, sanitizeUntrusted, UNTRUSTED_PREAMBLE } from "@globalhost/sanitize";
import { z } from "zod";
import { CODE_ARGS, CODE_TOOLS, isCodeTool, runCodeTool, type CodeTool } from "./code.js";
import { FACTORY_BRANCH, INBOX_KINDS, LABELS, latestReview, latestRunMarker, previewLinks, readFactoryYaml, type ProductInfo } from "./factory.js";
import {
  CheckRunsSchema,
  CommentSchema,
  GitHubError,
  GitHubReader,
  IssueSchema,
  PullSchema,
  RepoSchema,
  ReviewSchema,
  TokenExpiredError,
  type Comment,
  type Issue,
} from "./github.js";
import { afterSignedOut, ownerReader, signInText, type ShownReason } from "./ghsession.js";
import type { Ctx } from "./oauth.js";
import { NEW_PRODUCT_ARGS, NEW_PRODUCT_TOOLS, runNewProduct, runStartProduct, START_PRODUCT_ARGS } from "./newproduct.js";
import { REVOKE_ARGS, runRevokeShare, runSharePreview, SHARE_ARGS, SHARE_TOOLS, shareLines } from "./share.js";
import { headChecks, runShip, SHIP_ARGS, SHIP_TOOL } from "./ship.js";
import { assertNotPaused, isWriteTool, runWrite, WRITE_ARGS, WRITE_TOOLS, WriteRefused, type WriteTool } from "./writes.js";

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const repoArg = z
  .string()
  .regex(REPO)
  .refine((r) => !r.split("/")[1]!.startsWith(".") && !r.includes(".."), "not a repository name");

/** Labels the factory and owner use; other label names are fenced. */
const FACTORY_LABEL = /^(?:factory|needs|approved):[a-z0-9-]{1,40}$/;
/** Profiles in this repo (packages/profiles); any other value from factory.yaml is fenced. */
const KNOWN_PROFILES: ReadonlySet<string> = new Set(["web-app", "chrome-extension", "service", "worker", "custom"]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const SHA = /^[0-9a-f]{40}$/;
const time = (t: string) => (ISO_TIME.test(t) ? t : "unknown time");

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export const TOOLS = [
  {
    name: "products",
    title: "Products",
    description: "List the owner's products: repositories the globalhost-owner App can see that have a factory.yaml, with their parts and multi-repo project.",
    inputSchema: {
      type: "object",
      properties: { structured: { type: "boolean", description: "Also return structuredContent (for the G.Host app). The text is the same either way." } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "inbox",
    title: "Inbox",
    description:
      "What needs the owner across products (or one repo): factory PRs to review, needs:owner-approval, plans awaiting approval, blocked questions and failed runs.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name; omit for every product", pattern: REPO.source },
        structured: { type: "boolean", description: "Also return structuredContent (for the G.Host app). The text is the same either way." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "item",
    title: "Issue or PR",
    description: "One issue or PR: title, state, labels, body and recent comments; for a PR also its preview links, CI on the head, the factory's review verdict and run cost.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", pattern: REPO.source },
        number: { type: "integer", minimum: 1 },
        structured: { type: "boolean", description: "Also return structuredContent (for the G.Host app). The text is the same either way." },
      },
      required: ["repo", "number"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "status",
    title: "Factory status",
    description: "Pause and spend state, the server's GitHub sign-in, and the live client grants.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { ...READ_ONLY, openWorldHint: false },
  },
] as const;

/**
 * Every tool the server lists: the reads, the code reads (read_file, list_files, search_code), the writes (P25-03), ship (P25-04), share_preview and revoke_share
 * (ADR-0026), then new_product and start_product (ADR-0023).
 */
export const ALL_TOOLS = [...TOOLS, ...CODE_TOOLS, ...WRITE_TOOLS, SHIP_TOOL, ...SHARE_TOOLS, ...NEW_PRODUCT_TOOLS];

/** The tools outside TOOLS and WRITE_ARGS, with their argument schemas. */
const OTHER_ARGS = {
  ship: SHIP_ARGS,
  share_preview: SHARE_ARGS,
  revoke_share: REVOKE_ARGS,
  new_product: NEW_PRODUCT_ARGS,
  start_product: START_PRODUCT_ARGS,
} as const;
type OtherTool = keyof typeof OTHER_ARGS;
const isOtherTool = (name: string): name is OtherTool => Object.hasOwn(OTHER_ARGS, name);

export type ToolName = (typeof TOOLS)[number]["name"];

const ARGS = {
  products: z.strictObject({ structured: z.boolean().optional() }),
  inbox: z.strictObject({ repo: repoArg.optional(), structured: z.boolean().optional() }),
  item: z.strictObject({ repo: repoArg, number: z.number().int().min(1).max(9_999_999_999), structured: z.boolean().optional() }),
  status: z.strictObject({}),
} as const;

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * A free-text field in structuredContent. `trusted` only when the owner wrote it; otherwise it's the same text the
 * text output would fence (sanitized, fence tags neutralized), and `by` says whether the factory's bot or someone
 * else wrote it. The app shows untrusted text as plain text, never as links or markup.
 */
export type StructuredText = { text: string; trusted: true; by: "owner" } | { text: string; trusted: false; by: "bot" | "other"; source: string };

/** Builds a tool's text and remembers whether any untrusted block went in, to add the standing instruction once. */
class Out {
  private lines: string[] = [];
  fenced = false;
  constructor(
    private readonly ownerId: number,
    private readonly botLogin: string,
  ) {}

  line(s = ""): void {
    this.lines.push(s);
  }

  isOwner(user: { id: number; type: string } | null | undefined): boolean {
    return !!user && user.type === "User" && user.id === this.ownerId;
  }

  /** Text by `user`: plain if the owner wrote it, otherwise sanitized and fenced as untrusted. */
  text(source: string, user: { id: number; login: string; type: string } | null | undefined, text: string | null | undefined, maxLength = 4000): string {
    if (this.isOwner(user)) return neutralizeFenceTags(sanitizeUntrusted(text ?? "", { maxLength }));
    this.fenced = true;
    return fenceUntrusted({ source, author: user?.login ?? "unknown", text: text ?? "" }, { maxLength });
  }

  /** The same text as a structured field: sanitized either way, trusted only if the owner wrote it. */
  stext(source: string, user: { id: number; login: string; type: string } | null | undefined, text: string | null | undefined, maxLength = 4000): StructuredText {
    const clean = neutralizeFenceTags(sanitizeUntrusted(text ?? "", { maxLength }));
    if (this.isOwner(user)) return { text: clean, trusted: true, by: "owner" };
    return { text: clean, trusted: false, by: user?.type === "Bot" && user.login === this.botLogin ? "bot" : "other", source };
  }

  /** Text with no single author (check names), as a structured field: never trusted. */
  sUntrusted(source: string, text: string, maxLength = 2000, by: "bot" | "other" = "other"): StructuredText {
    return { text: neutralizeFenceTags(sanitizeUntrusted(text, { maxLength })), trusted: false, by, source };
  }

  /** Text with no single author (check names, labels): always fenced. */
  untrusted(source: string, text: string, maxLength = 2000): string {
    this.fenced = true;
    return fenceUntrusted({ source, text }, { maxLength });
  }

  /** Who wrote something, without echoing a non-owner's chosen login outside a fence. */
  who(user: { id: number; login: string; type: string } | null | undefined): string {
    if (this.isOwner(user)) return "the owner";
    if (user?.type === "Bot" && user.login === this.botLogin) return "the factory bot";
    return "not the owner";
  }

  result(isError = false, structured?: Record<string, unknown>): ToolResult {
    const body = this.lines.join("\n");
    const text = this.fenced ? `${UNTRUSTED_PREAMBLE}\n\n${body}` : body;
    return { content: [{ type: "text", text }], ...(structured ? { structuredContent: structured } : {}), ...(isError ? { isError: true } : {}) };
  }

  get bot(): string {
    return this.botLogin;
  }
}

const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

/**
 * No usable GitHub sign-in. The user token refreshes itself (ADR-0021 §3, amended 2026-12-03), so this is left for: no
 * tokens, a lapsed refresh token, GitHub rejecting the refresh token (which may have been used elsewhere), a 401 a
 * refresh didn't fix, and a refresh that couldn't finish just now.
 */
function resignIn(ctx: Ctx, why: ShownReason): ToolResult {
  return textResult(signInText(ctx, why), true);
}

export async function callTool(ctx: Ctx, name: string, rawArgs: unknown): Promise<ToolResult> {
  if (!Object.hasOwn(ARGS, name) && !isWriteTool(name) && !isOtherTool(name) && !isCodeTool(name)) throw new UnknownToolError();
  const tool = name as ToolName | WriteTool | OtherTool | CodeTool;
  // new_product only builds links: no GitHub call, no write, so neither the pause mirror nor a sign-in is needed.
  const writes = (isOtherTool(tool) || isWriteTool(tool)) && tool !== "new_product";
  const schema: z.ZodType = isOtherTool(tool) ? OTHER_ARGS[tool] : isWriteTool(tool) ? WRITE_ARGS[tool] : isCodeTool(tool) ? CODE_ARGS[tool] : ARGS[tool];
  const args = schema.safeParse(rawArgs ?? {});
  if (!args.success) {
    // Fixed text: the arguments themselves are never echoed.
    ctx.deps.log({ event: "tool", tool, outcome: "refused", reason: "bad_args" });
    return textResult(`Invalid arguments for ${tool}.`, true);
  }
  const a = args.data as { repo?: string; number?: number; pr?: number; structured?: boolean };
  const log = (outcome: "ok" | "refused" | "error" | "expired" | "rate_limited", reason?: string, status?: number) =>
    ctx.deps.log({ event: "tool", tool, repo: a.repo, number: a.number ?? a.pr, outcome, reason, status });

  // revoke_share only removes access, so it works while paused (or while the mirror can't be read).
  if (writes && tool !== "revoke_share") {
    // The pause mirror first: no GitHub call at all while paused or unknown.
    try {
      await assertNotPaused(ctx);
    } catch (err) {
      if (err instanceof WriteRefused) {
        log("refused", err.reason);
        return textResult(err.userText, true);
      }
      throw err;
    }
  }

  if (tool === "status") {
    const r = await status(ctx);
    log("ok");
    return r;
  }
  if (tool === "new_product") {
    try {
      const text = runNewProduct(ctx, args.data as z.infer<typeof NEW_PRODUCT_ARGS>);
      log("ok");
      return textResult(text);
    } catch (err) {
      if (err instanceof WriteRefused) {
        log("refused", err.reason);
        return textResult(err.userText, true);
      }
      throw err;
    }
  }

  const tok = await ownerReader(ctx);
  // revoke_share removes access from KV and needs no GitHub sign-in; without one it just can't post its audit comment.
  if (tool === "revoke_share") {
    try {
      const text = await runRevokeShare(ctx, tok.ok ? tok.gh : null, args.data as z.infer<typeof REVOKE_ARGS>);
      log("ok");
      return textResult(text);
    } catch (err) {
      if (err instanceof WriteRefused) {
        log("refused", err.reason);
        return textResult(err.userText, true);
      }
      log("error", "internal");
      return textResult("The revoke failed: the share records couldn't be read or deleted. Try again.", true);
    }
  }
  if (!tok.ok) {
    log("expired", tok.reason);
    return resignIn(ctx, tok.reason);
  }
  const gh = tok.gh;
  const out = new Out(ctx.cfg.ownerId, ctx.cfg.botLogin);
  try {
    if (tool === "ship") {
      const text = await runShip(ctx, gh, args.data as z.infer<typeof SHIP_ARGS>);
      log("ok");
      return textResult(text);
    }
    if (tool === "start_product") {
      const text = await runStartProduct(ctx, gh, args.data as z.infer<typeof START_PRODUCT_ARGS>);
      log("ok");
      return textResult(text);
    }
    if (tool === "share_preview") {
      const text = await runSharePreview(ctx, gh, args.data as z.infer<typeof SHARE_ARGS>);
      log("ok");
      return textResult(text);
    }
    if (isCodeTool(tool)) {
      const r = await runCodeTool(gh, tool, args.data as Record<string, unknown>);
      log(r.isError ? "refused" : "ok");
      return r;
    }
    if (isWriteTool(tool)) {
      const text = await runWrite(ctx, gh, tool, args.data as Record<string, unknown>);
      log("ok");
      return textResult(text);
    }
    let structured: Record<string, unknown> | undefined;
    if (tool === "products") structured = await products(gh, out, a.structured === true);
    else if (tool === "inbox") structured = await inbox(gh, out, a.repo, a.structured === true, ctx.deps.now());
    else structured = await item(ctx, gh, out, a.repo!, a.number!, a.structured === true);
    log("ok");
    return out.result(false, structured);
  } catch (err) {
    if (err instanceof WriteRefused) {
      log(err.reason === "rate_limited" ? "rate_limited" : "refused", err.reason);
      return textResult(err.userText, true);
    }
    if (err instanceof TokenExpiredError) {
      const shown = await afterSignedOut(ctx, err);
      log("expired", shown);
      return resignIn(ctx, shown);
    }
    if (err instanceof GitHubError) {
      log("error", "github", err.status);
      if (err.status === 404) return textResult("Not found, or not visible to the globalhost-owner App.", true);
      return textResult(`GitHub returned HTTP ${err.status}.`, true);
    }
    if (err instanceof z.ZodError) {
      log("error", "github_shape");
      return textResult("GitHub returned an unexpected response.", true);
    }
    log("error", "internal");
    return textResult("The tool failed.", true);
  }
}

export class UnknownToolError extends Error {
  override name = "UnknownToolError";
}

// ---- products ----------------------------------------------------------------------------------------------

const MAX_REPOS = 20;

interface Product {
  repo: string;
  private: boolean;
  info: ProductInfo | undefined;
}

async function listProducts(gh: GitHubReader): Promise<Product[]> {
  const inst = await gh.get("/user/installations?per_page=100", z.object({ installations: z.array(z.object({ id: z.number().int() })) }));
  const repos = new Map<string, z.infer<typeof RepoSchema>>();
  for (const i of inst.installations.slice(0, 5)) {
    const page = await gh.get(`/user/installations/${i.id}/repositories?per_page=100`, z.object({ repositories: z.array(RepoSchema) }));
    for (const r of page.repositories) if (!r.archived && REPO.test(r.full_name)) repos.set(r.full_name, r);
  }
  const out: Product[] = [];
  for (const r of [...repos.values()].sort((x, y) => x.full_name.localeCompare(y.full_name)).slice(0, MAX_REPOS)) {
    const text = await gh.getText(`/repos/${r.full_name}/contents/factory.yaml`, 64 * 1024);
    if (text === undefined) continue;
    out.push({ repo: r.full_name, private: r.private, info: readFactoryYaml(text) });
  }
  return out;
}

async function products(gh: GitHubReader, out: Out, structured: boolean): Promise<Record<string, unknown> | undefined> {
  const list = await listProducts(gh);
  // The structured copy (for the G.Host app's product switcher): names that passed readFactoryYaml's strict patterns,
  // known profile ids only, and the multi-repo project factory.yaml names, if any.
  const s = structured
    ? {
        version: 1,
        products: list.map((p) => ({
          repo: p.repo,
          private: p.private,
          product: p.info?.product ?? null,
          project: p.info?.project ?? null,
          parts: (p.info?.parts ?? []).map((x) => ({ name: x.name, profile: KNOWN_PROFILES.has(x.profile) ? x.profile : "other" })),
        })),
      }
    : undefined;
  if (list.length === 0) {
    out.line("No products: the globalhost-owner App can't see any repository with a factory.yaml.");
    return s;
  }
  out.line(`Products (${list.length}):`);
  for (const p of list) {
    const vis = p.private ? "private" : "public";
    if (!p.info) {
      out.line(`- ${p.repo} (${vis}): factory.yaml present but not readable as a product`);
      continue;
    }
    // Product and part names already passed strict patterns (readFactoryYaml); profiles must be known ids.
    const parts = p.info.parts.map((x) => `${x.name} (${KNOWN_PROFILES.has(x.profile) ? x.profile : "unrecognized profile, below"})`).join(", ");
    out.line(`- ${p.repo} (${vis}): product ${p.info.product}${p.info.project ? `, project ${p.info.project}` : ""}; parts: ${parts}`);
    for (const x of p.info.parts.filter((x) => !KNOWN_PROFILES.has(x.profile))) out.line(out.untrusted("factory-yaml-profile", x.profile, 100));
  }
  return s;
}

// ---- inbox -------------------------------------------------------------------------------------------------

const labelNames = (i: Issue): string[] => i.labels.map((l) => (typeof l === "string" ? l : l.name));

/** Why an inbox entry is there: a factory PR, or one of INBOX_KINDS' labels. */
const INBOX_REASONS: Record<(typeof INBOX_KINDS)[number]["label"], string> = {
  "needs:owner-approval": "needs_approval",
  "factory:blocked": "blocked",
  "factory:planned": "plan_ready",
  "factory:failed": "failed",
};
/** Labels that say an issue's plan was approved: it's building, or its PR is open. */
const PAST_PLANNING: readonly string[] = ["factory:build", "factory:building", LABELS.inReview];

/**
 * An open factory issue's stage, from its factory labels, so a reader needn't work it out: `factory:planned` stays on
 * after the owner approves (numu-know #69), so on its own it doesn't mean the plan is still waiting.
 */
export function issueStage(labels: readonly string[], prOpen: boolean | "merged" | null = null): string | null {
  const has = (l: string) => labels.includes(l);
  if (has(LABELS.blocked)) return "blocked: the agent asked a question";
  if (has(LABELS.failed)) return "the last run failed or hit its cap";
  // Merged with the issue still open: the release workflow comments on the issue with the deploy's outcome, and closes
  // it only once the deploy is live. A failed deploy leaves it open, so this can't promise the deploy is under way.
  if (prOpen === "merged" && has(LABELS.inReview)) return "shipped: its factory PR merged. The factory closes this issue once the deploy is live; until then its release comment, if posted, says how the deploy went";
  if (prOpen === true) return "built: its factory PR is open for review (see the PR)";
  if (has(LABELS.inReview)) return prOpen === false ? "its factory PR was closed without merging; it can be built again" : "built: its factory PR should be open (not checked)";
  if (has("factory:building") || has("factory:build")) return "plan approved: the builder is working on it; nothing for the owner to do yet";
  if (has(LABELS.planned)) return "plan ready: waiting for the owner's approval (the build action)";
  if (has("factory:plan")) return "the planner is writing a plan";
  return null;
}

/**
 * GitHub calls the structured inbox may add, across all products together: review reads (one per factory PR) and
 * recently-closed lists (one per repo). A Worker invocation has a fixed subrequest allowance (50 on the free plan),
 * and the text inbox already spends 2 per product plus the product listing; the extras must never be what breaks it.
 * Past the budget, or after an extra fails, the fields say "not checked" and the text is returned as always.
 */
export const STRUCTURED_EXTRA_CALLS = 15;
/** Recently closed factory PRs the structured inbox lists, per repo, and how far back. */
const MAX_RECENT = 5;
const RECENT_DAYS = 7;


async function inbox(gh: GitHubReader, out: Out, repo: string | undefined, structured: boolean, now: number): Promise<Record<string, unknown> | undefined> {
  const repos = repo ? [repo] : (await listProducts(gh)).map((p) => p.repo);
  let total = 0;
  const sItems: Array<Record<string, unknown> & { repo: string; number: number; reasons: string[] }> = [];
  const sRecent: Array<Record<string, unknown>> = [];
  const reviewReads: Array<{ repo: string; pr: z.infer<typeof PullSchema>; entry: Record<string, unknown> }> = [];
  const closedReads: Array<{ repo: string; isFactoryPr: (p: z.infer<typeof PullSchema>) => boolean }> = [];
  for (const r of repos) {
    const [issues, pulls] = [
      await gh.get(`/repos/${r}/issues?state=open&per_page=100&sort=updated`, z.array(IssueSchema)),
      await gh.get(`/repos/${r}/pulls?state=open&per_page=50&sort=updated`, z.array(PullSchema)),
    ];
    const entries: string[] = [];
    const isFactoryPr = (p: z.infer<typeof PullSchema>) =>
      FACTORY_BRANCH.test(p.head.ref) && p.head.repo?.full_name === r && p.user?.type === "Bot" && p.user.login === out.bot;
    const factoryPrs = pulls.filter(isFactoryPr);
    // An issue with an open factory PR is past planning: the PR is where it stands now (its `factory:planned` stays on
    // after the build). Its inbox labels go on the PR's entry, and it gets no entry of its own.
    const prForIssue = new Map(factoryPrs.map((p) => [Number(FACTORY_BRANCH.exec(p.head.ref)![1]), p.number]));
    const factoryLabels = (n: number) => {
      const i = issues.find((x) => x.number === n);
      return i ? labelNames(i).filter((l) => FACTORY_LABEL.test(l)) : [];
    };
    const sEntry = (number: number, init: () => Record<string, unknown>) => {
      let e = sItems.find((x) => x.repo === r && x.number === number);
      if (!e) {
        e = { repo: r, number, reasons: [], ...init() };
        sItems.push(e);
      }
      return e;
    };
    for (const p of factoryPrs) {
      const branch = FACTORY_BRANCH.exec(p.head.ref)!;
      entries.push(`- factory PR ${p.draft ? "(draft) " : ""}for issue #${branch[1]}: ${r}#${p.number}\n${out.text("pull-request-title", p.user, p.title, 300)}`);
      if (!structured) continue;
      const e = sEntry(p.number, () => ({
        kind: "pr",
        title: out.stext("pull-request-title", p.user, p.title, 300),
        labels: factoryLabels(p.number),
      }));
      Object.assign(e, { factoryPr: true, draft: p.draft === true, forIssue: Number(branch[1]), issueLabels: factoryLabels(Number(branch[1])), review: null, reviewChecked: false });
      e.reasons.push("factory_pr");
      if (SHA.test(p.head.sha)) reviewReads.push({ repo: r, pr: p, entry: e });
    }
    for (const { label, kind } of INBOX_KINDS) {
      for (const i of issues.filter((x) => labelNames(x).includes(label))) {
        const what = i.pull_request ? "PR" : "issue";
        const source = `${what === "PR" ? "pull-request" : "issue"}-title`;
        const pr = i.pull_request ? undefined : prForIssue.get(i.number);
        const names = labelNames(i);
        // A plan is awaiting approval only until the owner approves it: not once it's building or has its PR.
        if (label === LABELS.planned && (pr !== undefined || PAST_PLANNING.some((l) => names.includes(l)))) continue;
        entries.push(`- ${kind}: ${what} ${r}#${i.number}${pr !== undefined ? ` (its factory PR: ${r}#${pr})` : ""}\n${out.text(source, i.user, i.title, 300)}`);
        if (!structured) continue;
        if (pr !== undefined) {
          const e = sItems.find((x) => x.repo === r && x.number === pr);
          if (e && !e.reasons.includes(INBOX_REASONS[label])) e.reasons.push(INBOX_REASONS[label]);
          continue;
        }
        const e = sEntry(i.number, () => ({
          kind: i.pull_request ? "pr" : "issue",
          title: out.stext(source, i.user, i.title, 300),
          labels: labelNames(i).filter((l) => FACTORY_LABEL.test(l)),
        }));
        e.reasons.push(INBOX_REASONS[label]);
      }
    }
    if (structured) closedReads.push({ repo: r, isFactoryPr });
    if (entries.length === 0) continue;
    total += entries.length;
    out.line(`## ${r}`);
    for (const e of entries) out.line(e);
    out.line();
  }
  if (total === 0) out.line(repo ? `Nothing in ${repo} needs the owner.` : "Nothing needs the owner.");
  if (!structured) return undefined;

  // The structured extras, within one budget for the whole call. Reviews first, for the PRs a verdict decides: open,
  // non-draft factory PRs, those the factory labelled in review or asking the owner first. Then the "Done" lists.
  // Never more than the reader's own per-call cap leaves: its last requests would fail anyway.
  let budget = Math.min(STRUCTURED_EXTRA_CALLS, gh.remainingCalls);
  let failed = false;
  const extra = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    if (failed || budget <= 0) return undefined;
    budget--;
    try {
      return await read();
    } catch (err) {
      if (err instanceof TokenExpiredError) throw err;
      // Most likely the invocation's subrequest allowance: stop adding calls, keep what's built.
      failed = true;
      return undefined;
    }
  };
  const priority = (x: (typeof reviewReads)[number]) => {
    const labels = (x.entry.labels as string[]) ?? [];
    return (x.pr.draft ? 2 : 0) + (labels.includes("factory:in-review") || labels.includes("needs:owner-approval") ? 0 : 1);
  };
  for (const x of [...reviewReads].sort((a, b) => priority(a) - priority(b))) {
    const reviews = await extra(() => gh.get(`/repos/${x.repo}/pulls/${x.pr.number}/reviews?per_page=100`, z.array(ReviewSchema)));
    if (reviews === undefined) continue;
    const v = latestReview(reviews, out.bot);
    Object.assign(x.entry, { reviewChecked: true, review: v ? { verdict: v.verdict, onHead: v.sha === x.pr.head.sha, escalations: v.escalations } : null });
  }
  // Recently closed factory PRs, for the app's "Done" list. Not in the text: nothing there needs the owner.
  let recentComplete = true;
  for (const c of closedReads) {
    const closed = await extra(() => gh.get(`/repos/${c.repo}/pulls?state=closed&per_page=20&sort=updated&direction=desc`, z.array(PullSchema)));
    if (closed === undefined) {
      recentComplete = false;
      continue;
    }
    const since = now - RECENT_DAYS * 86_400_000;
    const recent = closed
      .filter((p) => p.state === "closed" && c.isFactoryPr(p) && typeof p.closed_at === "string" && ISO_TIME.test(p.closed_at) && Date.parse(p.closed_at) >= since)
      .slice(0, MAX_RECENT);
    for (const p of recent) {
      sRecent.push({ repo: c.repo, number: p.number, kind: "pr", merged: typeof p.merged_at === "string", closedAt: p.closed_at, title: out.stext("pull-request-title", p.user, p.title, 300) });
    }
  }
  return {
    version: 1,
    items: sItems.map((e) => ({ factoryPr: false, draft: false, forIssue: null, issueLabels: [], review: null, reviewChecked: false, ...e })),
    recent: sRecent,
    recentComplete,
  };
}

// ---- item --------------------------------------------------------------------------------------------------

const RECENT_COMMENTS = 10;
const DefaultBranchSchema = z.object({ default_branch: z.string().min(1) });

async function item(ctx: Ctx, gh: GitHubReader, out: Out, repo: string, number: number, structured: boolean): Promise<Record<string, unknown> | undefined> {
  const issue = await gh.get(`/repos/${repo}/issues/${number}`, IssueSchema);
  // The structured copy (ADR-0030 §5): built next to the text, from the same reads.
  const s: Record<string, unknown> = { version: 1, repo, number };
  const isPr = !!issue.pull_request;
  const comments = await gh.get(`/repos/${repo}/issues/${number}/comments?per_page=100`, z.array(CommentSchema));

  const state = issue.state === "open" || issue.state === "closed" ? issue.state : "unknown state";
  out.line(`${repo}#${number}: ${isPr ? "pull request" : "issue"}, ${state}`);
  out.line(`Author: ${out.who(issue.user)}`);
  out.line(`URL: https://github.com/${repo}/${isPr ? "pull" : "issues"}/${number}`);
  const labels = labelNames(issue);
  const known = labels.filter((l) => FACTORY_LABEL.test(l));
  const other = labels.filter((l) => !FACTORY_LABEL.test(l));
  out.line(`Labels: ${known.length ? known.map((l) => `\`${l}\``).join(", ") : "none"}${other.length ? `; ${other.length} other label(s) below` : ""}`);
  if (other.length) out.line(out.untrusted("labels", other.join("\n"), 1000));
  out.line("Title:");
  out.line(out.text(isPr ? "pull-request-title" : "issue-title", issue.user, issue.title, 300));
  Object.assign(s, {
    kind: isPr ? "pr" : "issue",
    state: issue.state === "open" || issue.state === "closed" ? issue.state : "unknown",
    author: out.isOwner(issue.user) ? "owner" : issue.user?.type === "Bot" && issue.user.login === out.bot ? "bot" : "other",
    url: `https://github.com/${repo}/${isPr ? "pull" : "issues"}/${number}`,
    labels: known,
    otherLabels: other.length,
    title: out.stext(isPr ? "pull-request-title" : "issue-title", issue.user, issue.title, 300),
    pr: null,
  });

  let runComments: Comment[] = comments;
  if (!isPr) {
    // An open issue's factory PR, if it has one: then it's past planning, and the PR is where it stands.
    // A lookup that fails degrades to "not checked" (no link), never fails the whole item.
    let factoryPr: number | null = null;
    let prState: boolean | "merged" = false;
    let mergedPr: number | null = null;
    let checked = issue.state === "open";
    if (issue.state === "open") {
      const owner = repo.split("/")[0]!;
      const ref = `factory/issue-${number}`;
      try {
        // Every state, newest first: a merged one means it shipped and is deploying (the issue closes once it's live).
        const pulls = await gh.get(`/repos/${repo}/pulls?state=all&sort=created&direction=desc&head=${encodeURIComponent(`${owner}:${ref}`)}&per_page=5`, z.array(PullSchema));
        const p = pulls.find((x) => x.head.ref === ref && x.head.repo?.full_name === repo && x.user?.type === "Bot" && x.user.login === out.bot);
        if (p?.state === "open") {
          factoryPr = p.number;
          prState = true;
        } else if (p?.merged_at) {
          prState = "merged";
          mergedPr = p.number;
          out.line(`Factory PR: ${repo}#${p.number} (merged)`);
        }
      } catch (err) {
        if (err instanceof TokenExpiredError) throw err;
        checked = false;
        out.line("Factory PR: not checked (the lookup failed)");
      }
    }
    if (factoryPr !== null) out.line(`Factory PR: ${repo}#${factoryPr}`);
    const stage = issue.state === "open" ? issueStage(known, checked ? prState : null) : null;
    if (stage) out.line(`Stage: ${stage}`);
    s.factoryPr = factoryPr;
    s.factoryPrChecked = checked;
    // The newest factory PR merged (the issue stays open until the release workflow sees the deploy live).
    s.factoryPrMerged = mergedPr;
  }
  if (isPr) {
    const pr = await gh.get(`/repos/${repo}/pulls/${number}`, PullSchema);
    const sha = pr.head.sha;
    if (!SHA.test(sha)) throw new z.ZodError([]);
    // A branch name is chosen by whoever pushed it (a fork, for instance): plain only when it's a factory branch.
    const factoryIssue = pr.head.repo?.full_name === repo ? FACTORY_BRANCH.exec(pr.head.ref) : null;
    out.line(`Head: ${factoryIssue ? `\`${pr.head.ref}\`` : "a non-factory branch (name below)"} at \`${sha.slice(0, 12)}\`${pr.draft ? ", draft" : ""}${pr.merged ? ", merged" : ""}`);
    if (!factoryIssue) out.line(out.untrusted("head-branch", `${pr.head.repo?.full_name ?? "unknown repo"}:${pr.head.ref}`, 300));
    if (pr.mergeable === false) out.line("Mergeable: no (conflict)");
    const sPr: Record<string, unknown> = {
      factoryBranch: !!factoryIssue,
      forIssue: factoryIssue ? Number(factoryIssue[1]) : null,
      headSha: sha.slice(0, 12),
      draft: pr.draft === true,
      merged: pr.merged === true,
      mergeable: pr.mergeable ?? null,
      // Ship refuses either (ship.ts): the app hides Ship and says the branch needs updating.
      conflict: pr.mergeable === false || pr.mergeable_state === "dirty",
    };
    s.pr = sPr;

    const yaml = await gh.getText(`/repos/${repo}/contents/factory.yaml`, 64 * 1024);
    const info = yaml === undefined ? undefined : readFactoryYaml(yaml);
    const links = info ? previewLinks(info, number) : [];
    out.line(links.length ? `Preview: ${links.join(", ")} (live once the preview workflow has deployed this PR)` : "Preview: none for this product");
    // Guest shares (ADR-0026): owner-facing only, from KV; never written to GitHub.
    const shares = factoryIssue ? await shareLines(ctx, repo, number) : [];
    for (const l of shares) out.line(l);
    Object.assign(sPr, { previews: links, shares });

    const checks = await gh.get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, CheckRunsSchema);
    // The factory's own ship gate (ADR-0015 §10, ADR-0025, ADR-0034) isn't CI: `globalhost/merge-policy` fails by design
    // until the owner ships this head, and `globalhost/merge-decision` is a neutral record. Only the merge App's own
    // runs of those names count as the gate (anyone with `checks: write` can post a run with that name); they're
    // reported as the gate, not as checks. Ship reads the checks itself (ship.ts), so this is display only.
    const isGate = (c: (typeof checks.check_runs)[number]) => (c.name === MERGE_POLICY_CHECK || c.name === MERGE_DECISION_CHECK) && c.app?.slug === ctx.cfg.mergeAppSlug;
    const runs = checks.check_runs.filter((c) => !isGate(c));
    const policyRuns = checks.check_runs.filter((c) => isGate(c) && c.name === MERGE_POLICY_CHECK);
    const shipLabel = labels.includes("factory:ship");
    const { gate, why } = shipGate(policyRuns, shipLabel, pr.draft === true);
    const ship = shipStatus(gate, shipLabel, pr.merged === true);
    // The merge policy's own L3 record (ADR-0034): its action only, never its reasons, which aren't the owner's ship's.
    const auto = autonomousMerge(checks.check_runs.filter((c) => isGate(c) && c.name === MERGE_DECISION_CHECK));
    const passed = runs.filter((c) => c.conclusion === "success" || c.conclusion === "skipped" || c.conclusion === "neutral").length;
    const pending = runs.filter((c) => c.status !== "completed").length;
    const failing = runs.filter((c) => c.status === "completed" && !["success", "skipped", "neutral"].includes(c.conclusion ?? ""));
    // Neutral runs pass, but a report-only check's finding (globalhost/tests-first, ADR-0029) is said, not hidden.
    const notes = runs.filter((c) => c.status === "completed" && c.conclusion === "neutral");
    const noteText = notes.map((c) => `${c.name}: ${(c.output?.title ?? "neutral").slice(0, 120)}`).join("\n");
    out.line(`CI on head: ${runs.length} check run(s): ${passed} passed${notes.length ? ` (${notes.length} with a note)` : ""}, ${failing.length} not passing, ${pending} pending`);
    // The owner's ship: from `factory:ship` and the merge App's own merge-policy runs, nothing else.
    out.line(`Ship: ${SHIP_STATUS_TEXT[ship]}`);
    // The merge App's own words for why: trusted code wrote it, but it's shown as the bot's text, fenced.
    if (why) out.line(out.untrusted("merge-policy", why, 1000));
    if (auto) out.line(`Autonomous merge (${auto.acted ? "L3" : "shadow"}): ${auto.text}. The factory's own record, not the owner's ship; it never blocks or refuses a ship.`);
    if (failing.length > 0) {
      out.line("Not passing (check names come from workflow files):");
      out.line(out.untrusted("check-runs", failing.map((c) => `${c.name}: ${c.conclusion ?? c.status}`).join("\n")));
    }
    if (notes.length > 0) {
      out.line("Passed with a note (report-only checks; names and titles come from workflows):");
      out.line(out.untrusted("check-notes", noteText));
    }
    sPr.ci = {
      total: runs.length,
      passed,
      failing: failing.length,
      pending,
      failingNames: failing.length ? out.sUntrusted("check-runs", failing.map((c) => `${c.name}: ${c.conclusion ?? c.status}`).join("\n")) : null,
      notes: notes.length,
      noteNames: notes.length ? out.sUntrusted("check-notes", noteText) : null,
      gate,
      gateReason: why ? out.sUntrusted("merge-policy", why, 1000, "bot") : null,
    };
    sPr.ship = { status: ship, reason: ship === "refused" && why ? out.sUntrusted("merge-policy", why, 1000, "bot") : null };
    sPr.autonomousMerge = auto ? { acted: auto.acted, action: auto.text } : null;
    // What ship itself would say about the head's checks (ship.ts headChecks, core summarizeChecks): the ruleset's
    // required contexts and the repo's factory CI checks, report-only checks (tests-first, shadow guardrails) left out.
    // The app offers Ship only on `success`, and Ghost may call a check non-blocking only when it isn't listed here.
    // Judged against the repo's default branch, as ship does; a PR into any other branch can't ship (ship refuses
    // wrong_base), so its answer is `unknown` and the app offers no Ship.
    const sg = await (async () => {
      const defaultBranch = (await gh.get(`/repos/${repo}`, DefaultBranchSchema)).default_branch;
      if (pr.base.ref !== defaultBranch) return { state: "unknown" as const, reason: "wrong_base" as const };
      return headChecks(ctx, gh, repo, sha, defaultBranch, checks);
    })().catch((err: unknown) => {
      if (err instanceof TokenExpiredError) throw err;
      return { state: "unknown" as const, reason: "unreadable" as const };
    });
    const gateNames = (names: readonly string[]) => names.slice(0, 20).join("\n");
    if (sg.state === "unknown" && sg.reason === "wrong_base") out.line("Ship checks: not judged: the PR doesn't target the default branch, so ship would refuse it");
    else if (sg.state === "unknown") out.line("Ship checks: couldn't be judged here, so whether ship would pass isn't known");
    else if (sg.state === "success") out.line("Ship checks: all pass (what ship requires; report-only checks such as tests-first don't count)");
    else if (sg.state === "none") out.line("Ship checks: nothing has reported on the head yet, so ship would refuse");
    else {
      out.line(`Ship checks: ${sg.failing.length} failing, ${sg.pending.length} still running or missing; ship won't pass until they do (these block, whatever they are)`);
      if (sg.failing.length) out.line(out.untrusted("ship-failing", gateNames(sg.failing)));
      if (sg.pending.length) out.line(out.untrusted("ship-pending", gateNames(sg.pending)));
    }
    sPr.shipGate =
      sg.state === "unknown"
        ? { state: "unknown", failing: null, pending: null }
        : {
            state: sg.state,
            failing: sg.failing.length ? out.sUntrusted("ship-failing", gateNames(sg.failing)) : null,
            pending: sg.pending.length ? out.sUntrusted("ship-pending", gateNames(sg.pending)) : null,
          };

    const reviews = await gh.get(`/repos/${repo}/pulls/${number}/reviews?per_page=100`, z.array(ReviewSchema));
    const review = latestReview(reviews, out.bot);
    if (review) {
      const onHead = review.sha === sha ? "on the current head" : `on an older head \`${review.sha.slice(0, 12)}\``;
      out.line(`Factory review: ${review.verdict} ${onHead}${review.escalations ? "; needs the owner (escalations)" : ""}`);
      // The review's text is the bot's, and can quote the diff: untrusted. Its leading marker line isn't shown.
      const shown = review.body.replace(/^<!-- globalhost:review [^\n]* -->\n/, "");
      sPr.review = { verdict: review.verdict, onHead: review.sha === sha, escalations: review.escalations, body: out.sUntrusted("review", shown, 8000, "bot") };
    } else {
      out.line("Factory review: none");
      sPr.review = null;
    }
    sPr.issueLabels = [];
    if (factoryIssue) {
      // The issue's factory labels: where a run's state lives (building, blocked, failed), for the app's one state table.
      const fi = !structured
        ? undefined
        : await gh.get(`/repos/${repo}/issues/${factoryIssue[1]}`, IssueSchema).catch((err: unknown) => {
            if (err instanceof TokenExpiredError) throw err;
            return undefined;
          });
      sPr.issueLabels = fi ? labelNames(fi).filter((l) => FACTORY_LABEL.test(l)) : [];
      const issueComments = await gh.get(`/repos/${repo}/issues/${factoryIssue[1]}/comments?per_page=100`, z.array(CommentSchema));
      runComments = [...issueComments, ...comments].sort((x, y) => x.created_at.localeCompare(y.created_at));
    }
  }

  const run = latestRunMarker(runComments, out.bot);
  if (run) out.line(`Latest run: ${run.role}, run \`${run.run}\`, $${run.costUsd.toFixed(2)} session total (${time(run.at)})`);
  s.latestRun = run ? { role: run.role, run: run.run, costUsd: run.costUsd, at: time(run.at) } : null;
  // The plan: the bot's newest planner comment (on the issue, or a factory PR's issue). Planner-written: untrusted.
  const planComment = [...runComments].reverse().find((c) => c.user?.type === "Bot" && c.user.login === out.bot && latestRunMarker([c], out.bot)?.role === "planner");
  s.plan = planComment ? out.stext("plan", planComment.user, stripRunMarker(planComment.body ?? ""), 12000) : null;

  out.line();
  out.line("Body:");
  out.line(out.text(isPr ? "pull-request-body" : "issue-body", issue.user, issue.body ?? "", 6000));
  const recent = comments.slice(-RECENT_COMMENTS);
  if (recent.length > 0) {
    out.line();
    out.line(`Recent comments (${recent.length} of ${comments.length}${comments.length === 100 ? "+" : ""}):`);
    for (const c of recent) {
      out.line(`- comment by ${out.who(c.user)} at ${time(c.created_at)}:`);
      out.line(out.text("comment", c.user, c.body ?? "", 2000));
    }
  }
  if (!structured) return undefined;
  s.body = out.stext(isPr ? "pull-request-body" : "issue-body", issue.user, issue.body ?? "", 6000);
  s.commentCount = comments.length;
  s.comments = recent.map((c) => ({
    at: time(c.created_at),
    role: c.user?.type === "Bot" && c.user.login === out.bot ? (latestRunMarker([c], out.bot)?.role ?? null) : null,
    body: out.stext("comment", c.user, stripRunMarker(c.body ?? ""), 2000),
  }));
  return s;
}

/** A bot comment without its hidden run marker (an HTML comment the app would otherwise show as text). */
function stripRunMarker(body: string): string {
  return body.replace(/\n*<!-- globalhost:run \{[^\n]{1,500}\} -->\n*/g, "\n").trim();
}

// ---- status ------------------------------------------------------------------------------------------------

const PauseMirror = z.object({ paused: z.boolean() }).loose();

async function pauseState(ctx: Ctx): Promise<string> {
  const url = ctx.cfg.pauseMirrorUrl;
  if (!url) return "unknown: the public pause mirror isn't configured yet (PAUSE_MIRROR_URL), so write tools are off";
  try {
    const resp = await ctx.deps.fetch(url, { method: "GET", redirect: "manual", cache: "no-store", headers: { accept: "application/json" } });
    if (!resp.ok) return `unknown: the pause mirror returned HTTP ${resp.status}`;
    const text = await resp.text();
    if (text.length > 1024) return "unknown: the pause mirror's response is too large";
    const parsed = PauseMirror.safeParse(JSON.parse(text));
    if (!parsed.success) return "unknown: the pause mirror's response isn't { paused: boolean }";
    return parsed.data.paused ? "PAUSED" : "running (not paused)";
  } catch {
    return "unknown: the pause mirror couldn't be read";
  }
}

async function status(ctx: Ctx): Promise<ToolResult> {
  const now = Math.floor(ctx.deps.now() / 1000);
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const lines: string[] = ["Factory status"];
  lines.push(`Pause: ${await pauseState(ctx)}`);
  lines.push("Spend: unknown here; this server holds no GCP credentials. The nightly \"Factory metrics\" issue has spend.");
  const sealed = await ctx.state.getGitHubToken();
  const refreshUntil = sealed?.refresh && sealed.refresh.exp > now ? sealed.refresh.exp : undefined;
  if (!sealed) {
    const wipe = await ctx.state.getGitHubWipe();
    lines.push(
      wipe?.reason === "refresh_rejected" || wipe?.reason === "chain_broken"
        ? `GitHub sign-in: none. ${signInText(ctx, wipe.reason === "refresh_rejected" ? "rejected" : "chain_broken")}`
        : `GitHub sign-in: none${wipe ? ` (deleted at ${iso(wipe.at)}: ${wipe.reason})` : ""}. Sign in at ${ctx.cfg.origin}/signin`,
    );
  } else if (sealed.exp <= now && !refreshUntil) lines.push(`GitHub sign-in: expired at ${iso(sealed.exp)}. Sign in again at ${ctx.cfg.origin}/signin`);
  else {
    const renews = refreshUntil ? `; renews itself with a refresh token valid until ${iso(refreshUntil)}`: "; doesn't renew itself";
    lines.push(`GitHub sign-in: ${sealed.exp > now ? `valid until ${iso(sealed.exp)}` : "expired, renewed on the next call"}${renews}`);
  }
  const grants = await ctx.state.listGrants();
  lines.push(`Live grants (${grants.length}):`);
  for (const g of grants) {
    const name = ctx.cfg.clients.get(g.clientId)?.name ?? "unregistered client";
    const refreshState = g.refreshExp <= now ? "refresh expired" : `refresh until ${iso(g.refreshExp)}`;
    lines.push(`- ${name} (${g.clientId}): issued ${iso(g.createdAt)}, ${refreshState}`);
  }
  const passkeys = await ctx.state.listPasskeys();
  lines.push(`Consent passkeys registered (${ctx.cfg.rpId}, connecting clients only): ${passkeys.length}`);
  // The ship passkey is registered on the static ship page, never here (ADR-0025 §4): only its credential IDs are shown,
  // so the owner can compare them with the authenticator. Its public key is copied from the ship page, not from here.
  const ship = ctx.cfg.shipPasskeys;
  lines.push(
    ship.length === 0
      ? `Ship passkey: none configured (SHIP_PASSKEYS). Register one at ${ctx.cfg.shipOrigin}/register.`
      : `Ship passkey(s) (${ctx.cfg.shipRpId}): ${ship.map((p) => p.id).join(", ")}`,
  );
  return textResult(lines.join("\n"));
}

// ---- the ship gate ----------------------------------------------------------------------------------------------------

type GateRun = { id?: number | undefined; status: string; conclusion: string | null; output?: { title?: string | null | undefined; summary?: string | null | undefined } | null | undefined };
export type ShipGate = "waiting" | "in-progress" | "refused" | "passed";

/** The owner's ship as `item` reports it: from `factory:ship` and the ship gate, never the merge policy's own record. */
export type ShipStatus = "not-shipped" | "confirmed" | "waiting" | "merging" | "merged" | "refused";

const SHIP_STATUS_TEXT: Record<ShipStatus, string> = {
  "not-shipped": "not shipped yet",
  confirmed: "confirmed, the ship action hasn't reported yet",
  waiting: "confirmed, waiting for checks",
  merging: "merging",
  merged: "merged",
  refused: "refused (the ship action's reason below)",
};

export function shipStatus(gate: ShipGate | null, shipLabel: boolean, merged: boolean): ShipStatus {
  if (merged) return "merged";
  if (gate === "passed") return "merging";
  if (gate === "refused") return "refused";
  if (!shipLabel) return "not-shipped";
  return gate === "in-progress" ? "waiting" : "confirmed";
}

type Decision = { text: string; acted: boolean };
/** The merge policy's record titles (packages/dispatch merge-decision.ts), as said here; any other title is left out. */
const DECISION_TEXT: Record<string, Decision> = {
  "Would merge": { text: "would merge", acted: false },
  "Would send back to the builder": { text: "would send back to the builder", acted: false },
  "Would escalate to the owner": { text: "would escalate", acted: false },
  "Merging this head (L3)": { text: "merging this head", acted: true },
  "Sent back to the builder": { text: "sent back to the builder", acted: true },
  "Escalated to the owner": { text: "escalated to the owner", acted: true },
};

/** The newest merge-decision record with a known title (ship records skipped): its action only, never its reasons. */
export function autonomousMerge(runs: readonly GateRun[]): Decision | null {
  let best: Decision | null = null;
  let bestId = -1;
  runs.forEach((r, i) => {
    const d = Object.hasOwn(DECISION_TEXT, (r.output?.title ?? "").trim()) ? DECISION_TEXT[(r.output?.title ?? "").trim()]! : null;
    const id = r.id ?? i;
    if (d && id >= bestId) {
      best = d;
      bestId = id;
    }
  });
  return best;
}

/** A refusal for a draft, from a ship action older than ADR-0025's 2026-12-04 amendment: today's ship marks it ready. */
const STALE_DRAFT_REFUSAL = MERGE_POLICY_CODES.draft;
/** Refusals after which the ship action removes `factory:ship`: with the label back on, the owner has shipped again since. */
const LABEL_CLEARING_REFUSALS = [MERGE_POLICY_CODES["label-not-owner"], MERGE_POLICY_CODES["stale-head"], MERGE_POLICY_CODES["label-via-app-unverified"]];

/**
 * The ship gate's state from the merge App's own `globalhost/merge-policy` runs on the head (packages/dispatch
 * ship-step.ts), read from the newest run only (highest id), so an old success can't hide a newer failure:
 *   - success: passed;
 *   - still running ("Waiting"), "Not yet" or "Updating the branch": in progress while the PR carries `factory:ship`
 *     or after a branch update, else waiting (a stale run from before any ship, say while it was a draft);
 *   - "Refused" or "Merge failed": refused, with the run's title and summary so the owner sees why; except on a draft
 *     without `factory:ship`, where it's waiting: the policy runs on every CI and review completion and refuses every
 *     draft first (older runs), but nobody has shipped yet: the ship action un-drafts it only on an owner's ship;
 *   - any other failure: waiting, or in progress with the ship label on.
 */
export function shipGate(runs: readonly GateRun[], shipLabel: boolean, draft = false): { gate: ShipGate | null; why: string | null } {
  if (runs.length === 0) return { gate: null, why: null };
  const latest = runs.reduce((a, b, i) => ((b.id ?? i) >= (a.run.id ?? a.i) ? { run: b, i } : a), { run: runs[0]!, i: 0 }).run;
  if (latest.status === "completed" && latest.conclusion === "success") return { gate: "passed", why: null };
  const title = (latest.output?.title ?? "").trim();
  if (latest.status === "completed" && title === "Refused" && draft && !shipLabel) return { gate: "waiting", why: null };
  // Never the ship's refusal now: an owner's ship of a draft goes on, and the ship action marks it ready itself.
  if (latest.status === "completed" && title === "Refused" && (latest.output?.summary ?? "").trim().startsWith(STALE_DRAFT_REFUSAL)) {
    return { gate: shipLabel ? "in-progress" : "waiting", why: null };
  }
  // A refusal that removed the label belongs to an earlier ship when the label is back: the new one hasn't reported yet.
  if (latest.status === "completed" && title === "Refused" && shipLabel && LABEL_CLEARING_REFUSALS.some((r) => (latest.output?.summary ?? "").trim().startsWith(r))) {
    return { gate: "in-progress", why: null };
  }
  if (latest.status === "completed" && (title === "Refused" || title === "Merge failed")) {
    const summary = (latest.output?.summary ?? "").trim();
    return { gate: "refused", why: summary ? `${title}: ${summary}` : title };
  }
  if (latest.status !== "completed" || title === "Updating the branch") return { gate: "in-progress", why: null };
  return { gate: shipLabel ? "in-progress" : "waiting", why: null };
}
