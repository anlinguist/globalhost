/**
 * G.Host's memory (ADR-0024 §7): a cache, never the record. One structured summary per product at
 * `gs://<control>/ghost/<repo-id>/summary.json`: open work, recent decisions with links, and preferences the owner
 * stated in chat and confirmed. Plans, decisions and status stay in GitHub (CLAUDE.md #2).
 *
 * - Read back to the model fenced as untrusted, like any tool output.
 * - Regenerated from GitHub (the `inbox` tool, scoped to the repo) when it is older than 7 days. Preferences carry over.
 * - A preference is kept only after the owner confirms it; each proposal is shown to the owner as a diff first.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { fenceUntrusted, sanitizeUntrusted } from "@globalhost/sanitize";
import type { GhostRepo } from "./config.js";
import type { ObjectStore } from "./gcp.js";

export const MEMORY_PREFIX = "ghost/";
export const REGENERATE_AFTER_MS = 7 * 24 * 3600 * 1000;
export const MAX_PREFERENCES = 20;
const MAX_OPEN_WORK = 6000;
const PENDING_TTL_MS = 30 * 60_000;

export const SummarySchema = z.strictObject({
  version: z.literal(1),
  repo: z.string().max(200),
  generatedAt: z.number(),
  openWork: z.string().max(MAX_OPEN_WORK + 200),
  decisions: z.array(z.string().max(500)).max(20),
  preferences: z.array(z.strictObject({ text: z.string().min(1).max(300), confirmedAt: z.number() })).max(MAX_PREFERENCES),
});
export type Summary = z.infer<typeof SummarySchema>;

export interface PreferenceDiff {
  id: string;
  repo: string;
  before: string[];
  after: string[];
}

interface Pending extends PreferenceDiff {
  repoId: string;
  /** The conversation that proposed it: only that conversation can keep it. */
  conversation: string;
  replaces?: string;
  text: string;
  exp: number;
}

export const memoryObject = (repo: GhostRepo) => `${MEMORY_PREFIX}${repo.id}/summary.json`;

export class Memory {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly store: ObjectStore,
    private readonly now: () => number,
  ) {}

  private async load(repo: GhostRepo): Promise<{ summary: Summary | null; generation?: string }> {
    const obj = await this.store.read(memoryObject(repo));
    if (!obj) return { summary: null };
    try {
      const r = SummarySchema.safeParse(JSON.parse(obj.body));
      // A corrupt summary is just a cache miss: it's rebuilt, keeping nothing from it.
      return { summary: r.success ? r.data : null, generation: obj.generation };
    } catch {
      return { summary: null, generation: obj.generation };
    }
  }

  /**
   * The summary as fenced text for the model. `regenerate` reads the product's inbox through the MCP server; it runs
   * when there is no summary or it is older than REGENERATE_AFTER_MS.
   */
  async read(repo: GhostRepo, regenerate: () => Promise<string | null>): Promise<string> {
    const loaded = await this.load(repo);
    let summary = loaded.summary;
    if (!summary || this.now() - summary.generatedAt > REGENERATE_AFTER_MS) {
      const inbox = await regenerate();
      if (inbox !== null) {
        const next: Summary = {
          version: 1,
          repo: repo.name,
          generatedAt: this.now(),
          openWork: sanitizeUntrusted(inbox, { maxLength: MAX_OPEN_WORK }),
          decisions: summary?.decisions ?? [],
          preferences: summary?.preferences ?? [],
        };
        // Lost a race with another writer: use ours for this answer, theirs stays.
        await this.store.write(memoryObject(repo), `${JSON.stringify(next)}\n`, loaded.generation ?? "0").catch(() => "conflict");
        summary = next;
      }
    }
    const text = summary ? renderSummary(summary) : `No summary of ${repo.name} yet, and the factory couldn't be read to make one.`;
    return fenceUntrusted({ source: "ghost-memory", text }, { maxLength: 12_000 });
  }

  /** A proposal the owner must confirm. Returns the diff the app shows; nothing is stored yet. */
  async propose(repo: GhostRepo, text: string, replaces: string | undefined, conversation: string): Promise<PreferenceDiff | { error: string }> {
    const { summary } = await this.load(repo);
    const before = (summary?.preferences ?? []).map((p) => p.text);
    const clean = sanitizeUntrusted(text, { maxLength: 300 }).replace(/\s+/g, " ").trim();
    if (!clean) return { error: "empty preference" };
    if (replaces !== undefined && !before.includes(replaces)) return { error: "replaces names no kept preference" };
    const after = replaces === undefined ? [...before, clean] : before.map((p) => (p === replaces ? clean : p));
    if (after.length > MAX_PREFERENCES) return { error: `at most ${MAX_PREFERENCES} preferences per product` };
    for (const [k, p] of this.pending) if (p.exp <= this.now()) this.pending.delete(k);
    const id = randomBytes(12).toString("base64url");
    const p: Pending = { id, repo: repo.name, repoId: repo.id, conversation, before, after, text: clean, exp: this.now() + PENDING_TTL_MS, ...(replaces !== undefined ? { replaces } : {}) };
    this.pending.set(id, p);
    return { id, repo: repo.name, before, after };
  }

  /** The owner's answer. Applied against the current summary, so a concurrent change isn't lost. */
  async decide(id: string, keep: boolean, repo: GhostRepo, conversation: string): Promise<"kept" | "dropped" | "unknown" | "conflict"> {
    const p = this.pending.get(id);
    if (!p || p.exp <= this.now() || p.repoId !== repo.id || p.conversation !== conversation) return "unknown";
    this.pending.delete(id);
    if (!keep) return "dropped";
    for (let attempt = 0; attempt < 3; attempt++) {
      const { summary, generation } = await this.load(repo);
      const base: Summary = summary ?? { version: 1, repo: repo.name, generatedAt: 0, openWork: "", decisions: [], preferences: [] };
      const kept = base.preferences.filter((x) => x.text !== p.replaces && x.text !== p.text);
      if (kept.length >= MAX_PREFERENCES) return "conflict";
      const next: Summary = { ...base, preferences: [...kept, { text: p.text, confirmedAt: this.now() }] };
      if ((await this.store.write(memoryObject(repo), `${JSON.stringify(next)}\n`, generation ?? "0")) === "ok") return "kept";
    }
    return "conflict";
  }

  pendingRepo(id: string, conversation: string): string | undefined {
    const p = this.pending.get(id);
    return p && p.conversation === conversation ? p.repo : undefined;
  }
}

export function renderSummary(s: Summary): string {
  const lines = [`Summary of ${s.repo}, made ${new Date(s.generatedAt).toISOString()}.`, "", "Open work (from the factory's inbox):", s.openWork || "(none)"];
  if (s.decisions.length) lines.push("", "Recent decisions:", ...s.decisions.map((d) => `- ${d}`));
  lines.push("", "The owner's confirmed preferences:", ...(s.preferences.length ? s.preferences.map((p) => `- ${p.text}`) : ["(none)"]));
  return lines.join("\n");
}
