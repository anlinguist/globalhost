/**
 * The conversation harness (ADR-0024 §6, §8): one Managed Agents session per conversation, driven by the backend.
 *
 * Per turn:
 *   1. Caps first: the session's turn and token caps, then the day's budget (`limits.ghostDailyUsd`). The session's
 *      server-side budget is set to what the day has left, so Managed Agents stops it there too.
 *   2. The owner's text goes in as the user message: it is the only direction the model gets.
 *   3. Each `agent.custom_tool_use` comes back here. Arguments are checked (policy.ts); reads run through the MCP grant
 *      and their output goes back fenced as untrusted (packages/sanitize); writes are checked against the taint rule
 *      and then wait for the owner's tap in the app. One write per batch; a declined one is reported as declined.
 *   4. At the end of the turn, the session's cost is read back and added to the day's ledger.
 *
 * The owner sees everything the session does: its text, each tool call and result, each proposed write.
 * A conversation idle for `idleMinutes` ends and its session is deleted (GitHub is the record, memory the cache).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fenceUntrusted } from "@globalhost/sanitize";
import { ghostRoleDefinition, type SkillPin } from "@globalhost/roles";
import type { GhostAgentsApi, GhostEvent } from "./agents.js";
import { BudgetError, type Budget, type UsageDelta } from "./budget.js";
import type { GhostConfig } from "./config.js";
import type { CallOutcome, McpGrant } from "./grant.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import { describeWrite, Directory, isLocalTool, isReadTool, isWriteTool, parseArgs, Taint, toolDefinitions, type WriteTool } from "./policy.js";

export type ChatEvent =
  | { type: "conversation"; id: string }
  | { type: "text"; text: string }
  | { type: "tool"; call: string; name: string; phase: "start" }
  | { type: "tool_result"; call: string; name: string; text: string; isError: boolean }
  | { type: "confirm"; action: string; tool: WriteTool; summary: string; args: Record<string, unknown> }
  | { type: "memory"; id: string; repo: string; before: string[]; after: string[] }
  | { type: "notice"; code: string; text: string }
  | { type: "done"; stop: string; sessionUsd: number; todayUsd: number | null; limitUsd: number }
  | { type: "error"; code: ErrorCode };

export type ErrorCode =
  | "not_connected"
  | "conversation_gone"
  | "busy"
  | "awaiting_confirmation"
  | "no_such_action"
  | "turn_cap"
  | "token_cap"
  | "daily_cap"
  | "session_cap"
  | "budget_unreadable"
  | "upstream";

export type Sink = (e: ChatEvent) => void;

interface PendingWrite {
  action: string;
  toolUseId: string;
  tool: WriteTool;
  args: Record<string, unknown>;
}

interface Conversation {
  id: string;
  sessionId: string;
  taint: Taint;
  turns: number;
  toolCalls: number;
  lastActive: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  counted: boolean;
  /** What this conversation's hold in the day's ledger allows now (its id is the conversation's id). */
  grantUsd: number;
  /**
   * Spend not yet in the ledger because settling failed. While set, this conversation's hold is never replaced or
   * released (the hold still covers it) and no new turn starts until it is settled.
   */
  unsettled: UsageDelta | undefined;
  /** Set synchronously at the start of chat() and confirm(), before any await: one turn at a time. */
  busy: boolean;
  pending: PendingWrite | undefined;
  seen: Set<string>;
}

export interface HarnessDeps {
  cfg: Pick<GhostConfig, "limits" | "repos" | "connectors" | "model" | "skillDir">;
  api: GhostAgentsApi;
  grant: Pick<McpGrant, "call" | "connected">;
  budget: Budget;
  memory: Memory;
  log: Logger;
  now: () => number;
}

const MAX_TOOL_TEXT = 20_000;
const id = () => randomBytes(18).toString("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** What the model is told when a read fails; fixed text only. */
function outcomeText(o: Exclude<CallOutcome, { kind: "ok" }>): string {
  return o.kind === "not_connected" ? "G.Host's connection to the factory has ended; the owner must reconnect in Settings." : "The factory didn't answer. Say so; don't retry more than once.";
}

export class Harness {
  private readonly convs = new Map<string, Conversation>();
  private readonly dir: Directory;
  private agent: Promise<{ agent: { id: string; version: number }; environmentId: string }> | undefined;

  constructor(private readonly d: HarnessDeps) {
    this.dir = new Directory(d.cfg.repos);
  }

  get size(): number {
    return this.convs.size;
  }

  private ensureAgent() {
    this.agent ??= (async () => {
      const skills: SkillPin[] = this.d.cfg.skillDir ? [await this.d.api.ensureSkill(this.d.cfg.skillDir)] : [];
      const def = ghostRoleDefinition(this.d.cfg.model, skills);
      const agent = await this.d.api.ensureAgent({ def, tools: toolDefinitions(this.d.cfg.connectors) });
      const environmentId = await this.d.api.ensureEnvironment();
      return { agent, environmentId };
    })().catch((e: unknown) => {
      this.agent = undefined;
      throw e;
    });
    return this.agent;
  }

  /**
   * Reserves what a turn of `conv` (or of a new conversation, `holdId`) may spend: the session's own cap left, or what
   * the day has left after every other conversation's hold, in every instance, whichever is less. Sends the error and
   * returns null when nothing may be spent.
   */
  private async reserve(holdId: string, conv: Conversation | undefined, sink: Sink): Promise<number | null> {
    // Fail closed: a turn whose cost never reached the ledger is settled first, or nothing new runs.
    if (conv?.unsettled && !(await this.flush(conv, conv.grantUsd))) {
      sink({ type: "error", code: "budget_unreadable" });
      return null;
    }
    const left = this.d.cfg.limits.sessionUsd - (conv?.costUsd ?? 0);
    if (left <= 0.01) {
      sink({ type: "error", code: "session_cap" });
      return null;
    }
    let grant: number;
    try {
      grant = await this.d.budget.reserve(holdId, left);
    } catch (e) {
      this.d.log("ERROR", "budget", { reason: e instanceof BudgetError ? e.message : "unknown" });
      sink({ type: "error", code: "budget_unreadable" });
      return null;
    }
    if (grant <= 0.01) {
      if (grant > 0) await this.d.budget.release(holdId).catch(() => undefined);
      sink({ type: "error", code: "daily_cap" });
      return null;
    }
    return grant;
  }

  // ---- entry points -------------------------------------------------------------------------------------------------

  async chat(conversationId: string | undefined, text: string, sink: Sink): Promise<void> {
    const L = this.d.cfg.limits;
    let conv: Conversation | undefined;
    if (conversationId !== undefined) {
      conv = this.convs.get(conversationId);
      if (!conv) return sink({ type: "error", code: "conversation_gone" });
      if (conv.busy) return sink({ type: "error", code: "busy" });
      if (conv.pending) return sink({ type: "error", code: "awaiting_confirmation" });
      if (conv.turns >= L.sessionMaxTurns) return sink({ type: "error", code: "turn_cap" });
      if (conv.inputTokens + conv.outputTokens >= L.sessionMaxTokens) return sink({ type: "error", code: "token_cap" });
      conv.busy = true;
    }
    try {
      if (!(await this.d.grant.connected())) return sink({ type: "error", code: "not_connected" });
      const holdId = conv?.id ?? id();
      const grant = await this.reserve(holdId, conv, sink);
      if (grant === null) return;
      if (!conv) {
        const made = await this.open(holdId, grant, sink);
        if (!made) {
          await this.d.budget.release(holdId).catch(() => undefined);
          return;
        }
        conv = made;
        sink({ type: "conversation", id: conv.id });
      } else {
        // The session's server-side cap becomes exactly what was reserved. If it can't be set, nothing runs.
        try {
          await this.d.api.setBudget(conv.sessionId, conv.costUsd + grant);
        } catch {
          await this.d.budget.release(holdId).catch(() => undefined);
          return sink({ type: "error", code: "upstream" });
        }
      }
      conv.grantUsd = grant;
      conv.turns++;
      conv.toolCalls = 0;
      conv.lastActive = this.d.now();
      const c = conv;
      await this.turn(c, () => this.d.api.sendMessage(c.sessionId, text), sink, true);
    } finally {
      if (conv) {
        conv.busy = false;
        conv.lastActive = this.d.now();
      }
    }
  }

  /** The owner's answer to a proposed write. Continues the paused turn either way. */
  async confirm(conversationId: string, action: string, approve: boolean, sink: Sink): Promise<void> {
    const conv = this.convs.get(conversationId);
    if (!conv) return sink({ type: "error", code: "conversation_gone" });
    if (conv.busy) return sink({ type: "error", code: "busy" });
    const p = conv.pending;
    if (!p || !same(p.action, action)) return sink({ type: "error", code: "no_such_action" });
    conv.busy = true;
    try {
      // The turn continues, so it is re-reserved and the session's cap set again; without budget the write stays pending.
      const grant = await this.reserve(conv.id, conv, sink);
      if (grant === null) return;
      try {
        await this.d.api.setBudget(conv.sessionId, conv.costUsd + grant);
      } catch {
        return sink({ type: "error", code: "upstream" });
      }
      conv.grantUsd = grant;
      conv.pending = undefined;
      conv.lastActive = this.d.now();
      await this.answer(conv, p, approve, sink);
    } finally {
      conv.busy = false;
      conv.lastActive = this.d.now();
    }
  }

  private async answer(conv: Conversation, p: PendingWrite, approve: boolean, sink: Sink): Promise<void> {
    let resultText: string;
    let isError: boolean;
    if (!approve) {
      resultText = "The owner declined this. It did not happen. Don't retry it unless the owner asks again.";
      isError = true;
      sink({ type: "tool_result", call: p.toolUseId, name: p.tool, text: "You declined this.", isError: true });
    } else {
      // The rule is checked again at the moment of the write.
      const allowed = conv.taint.checkWrite(String(p.args.repo));
      if (!allowed.ok) {
        resultText = allowed.text;
        isError = true;
        sink({ type: "tool_result", call: p.toolUseId, name: p.tool, text: allowed.text, isError: true });
      } else {
        const o = await this.d.grant.call(p.tool, p.args);
        if (o.kind === "ok") {
          resultText = fenceUntrusted({ source: `mcp:${p.tool}`, text: o.text }, { maxLength: MAX_TOOL_TEXT });
          isError = o.isError;
          sink({ type: "tool_result", call: p.toolUseId, name: p.tool, text: o.text, isError: o.isError });
        } else {
          resultText = outcomeText(o);
          isError = true;
          sink({ type: "tool_result", call: p.toolUseId, name: p.tool, text: resultText, isError: true });
          if (o.kind === "not_connected") sink({ type: "notice", code: "not_connected", text: resultText });
        }
      }
    }
    this.d.log("INFO", "write", { tool: p.tool, outcome: approve ? (isError ? "refused" : "ok") : "declined" });
    await this.turn(conv, () => this.d.api.sendToolResult(conv.sessionId, p.toolUseId, resultText, isError), sink, false);
  }

  async decideMemory(conversationId: string, memoryId: string, keep: boolean): Promise<"kept" | "dropped" | "unknown" | "conflict"> {
    const conv = this.convs.get(conversationId);
    if (!conv) return "unknown";
    // A proposal belongs to the conversation that made it (and whose taint it was checked against).
    const repoName = this.d.memory.pendingRepo(memoryId, conv.id);
    const repo = repoName ? this.dir.get(repoName) : undefined;
    if (!repo) return "unknown";
    // A preference is a write too: the taint rule applies when it's kept.
    if (keep && !conv.taint.checkWrite(repo.name).ok) return "conflict";
    return this.d.memory.decide(memoryId, keep, repo, conv.id);
  }

  async end(conversationId: string): Promise<boolean> {
    const conv = this.convs.get(conversationId);
    if (!conv || conv.busy) return false;
    await this.close(conv);
    return true;
  }

  /** Ends conversations idle past the limit. Called every minute. */
  async sweep(): Promise<void> {
    const limit = this.d.cfg.limits.idleMinutes * 60_000;
    for (const c of [...this.convs.values()]) if (!c.busy && this.d.now() - c.lastActive >= limit) await this.close(c);
  }

  /** Ends every conversation (shutdown). */
  async sweepAll(): Promise<void> {
    await Promise.all([...this.convs.values()].map((c) => this.close(c)));
  }

  // ---- sessions -----------------------------------------------------------------------------------------------------

  private async open(convId: string, budgetUsd: number, sink: Sink): Promise<Conversation | undefined> {
    if (this.convs.size >= this.d.cfg.limits.maxConversations) {
      const oldest = [...this.convs.values()].filter((c) => !c.busy).sort((a, b) => a.lastActive - b.lastActive)[0];
      if (!oldest) {
        sink({ type: "error", code: "busy" });
        return undefined;
      }
      await this.close(oldest);
    }
    let step = "agent";
    try {
      const { agent, environmentId } = await this.ensureAgent();
      step = "session";
      const sessionId = await this.d.api.createSession({ agent, environmentId, budgetUsd, title: "G.Host chat", metadata: { globalhost_ghost: "1" } });
      const conv: Conversation = {
        id: convId,
        sessionId,
        taint: new Taint(this.dir),
        turns: 0,
        toolCalls: 0,
        lastActive: this.d.now(),
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        counted: false,
        grantUsd: budgetUsd,
        unsettled: undefined,
        busy: true,
        pending: undefined,
        seen: new Set(),
      };
      this.convs.set(conv.id, conv);
      this.d.log("INFO", "session", { step: "create", outcome: "ok" });
      return conv;
    } catch (e) {
      this.d.log("ERROR", "session", { step: "create", outcome: "error", at: step, ...upstreamErrorFields(e) });
      sink({ type: "error", code: "upstream" });
      return undefined;
    }
  }

  private async close(conv: Conversation): Promise<void> {
    this.convs.delete(conv.id);
    if (conv.unsettled) {
      // Settling adds the cost and drops the hold in one swap. If it fails again, the hold (which covers the cost) stays
      // until it ages out, rather than being released and the cost lost.
      if (!(await this.flush(conv, 0))) this.d.log("ERROR", "budget", { step: "settle_on_close", outcome: "error" });
    } else {
      // A write that awaited Confirm kept a hold; the conversation is over, so is the hold.
      await this.d.budget.release(conv.id).catch(() => undefined);
    }
    await this.d.api.deleteSession(conv.sessionId).catch(() => this.d.log("WARNING", "session", { step: "delete", outcome: "error" }));
  }

  /** Live events, then on a dropped stream the history replayed (deduplicated), up to three reconnects. */
  private async *events(conv: Conversation, kick: () => Promise<void>): AsyncGenerator<GhostEvent> {
    let first = true;
    for (let attempt = 0; attempt < 4; attempt++) {
      let stream: AsyncIterable<GhostEvent>;
      try {
        stream = await this.d.api.stream(conv.sessionId);
      } catch {
        continue;
      }
      if (first) {
        first = false;
        await kick();
      } else {
        for await (const e of this.d.api.list(conv.sessionId)) if (e.id === "" || !conv.seen.has(e.id)) yield e;
      }
      try {
        for await (const e of stream) if (e.id === "" || !conv.seen.has(e.id)) yield e;
      } catch {
        // dropped: reconnect and replay
      }
    }
    if (first) throw new Error("stream unavailable");
  }

  private async turn(conv: Conversation, kick: () => Promise<void>, sink: Sink, ownerTurn: boolean): Promise<void> {
    const deadline = this.d.now() + this.d.cfg.limits.turnSeconds * 1000;
    let stop = "stream_lost";
    const queue: Extract<GhostEvent, { type: "tool_use" }>[] = [];
    // A session that goes quiet past the deadline is interrupted, which ends the turn with an idle event.
    const watchdog = setTimeout(() => void this.d.api.interrupt(conv.sessionId).catch(() => undefined), this.d.cfg.limits.turnSeconds * 1000);
    watchdog.unref?.();
    try {
      outer: for await (const e of this.events(conv, kick)) {
        if (e.id) conv.seen.add(e.id);
        if (this.d.now() > deadline) {
          await this.d.api.interrupt(conv.sessionId).catch(() => undefined);
          stop = "timeout";
          break;
        }
        switch (e.type) {
          case "message":
            if (e.text) sink({ type: "text", text: e.text });
            break;
          case "tool_use":
            queue.push(e);
            break;
          case "terminated":
            stop = "terminated";
            break outer;
          case "idle": {
            if (e.stopReason !== "requires_action") {
              stop = e.stopReason;
              break outer;
            }
            const ids = new Set(e.eventIds);
            const batch = ids.size ? queue.filter((q) => ids.has(q.id)) : [...queue];
            for (const b of batch) queue.splice(queue.indexOf(b), 1);
            if (await this.tools(conv, batch, sink)) {
              stop = "awaiting_confirmation";
              break outer;
            }
            break;
          }
          default:
            break;
        }
      }
    } catch {
      stop = "upstream";
      sink({ type: "error", code: "upstream" });
    } finally {
      clearTimeout(watchdog);
      conv.lastActive = this.d.now();
    }
    // Settled while the conversation is still busy, so its next turn reserves against the settled numbers.
    await this.settle(conv, stop, sink, ownerTurn);
  }

  /** Runs one batch of tool calls. True when a write now waits for the owner. */
  private async tools(conv: Conversation, batch: Extract<GhostEvent, { type: "tool_use" }>[], sink: Sink): Promise<boolean> {
    const L = this.d.cfg.limits;
    // Reads first, the single write last, so the session's other calls are answered before it pauses.
    const ordered = [...batch.filter((b) => !isWriteTool(b.name)), ...batch.filter((b) => isWriteTool(b.name))];
    let write: PendingWrite | undefined;
    for (const call of ordered) {
      const reply = (text: string, isError: boolean) => this.d.api.sendToolResult(conv.sessionId, call.id, text, isError);
      const refuse = async (text: string) => {
        sink({ type: "tool_result", call: call.id, name: call.name.slice(0, 40), text, isError: true });
        await reply(text, true);
      };
      if (++conv.toolCalls > L.toolCallsPerTurn) {
        await refuse("Tool call limit for this turn reached. Answer the owner with what you have.");
        continue;
      }
      const checked = parseArgs(call.name, call.input);
      if (!checked.ok) {
        await refuse(checked.text);
        continue;
      }
      const args = checked.args as Record<string, unknown>;
      const repo = typeof args.repo === "string" ? args.repo : undefined;
      sink({ type: "tool", call: call.id, name: checked.tool, phase: "start" });

      if (isWriteTool(checked.tool)) {
        if (write) {
          await refuse("One write at a time: wait for the owner's answer to the first, then ask again.");
          continue;
        }
        const ok = conv.taint.checkWrite(String(repo));
        if (!ok.ok) {
          this.d.log("WARNING", "write", { tool: checked.tool, outcome: "refused", reason: ok.code });
          await refuse(ok.text);
          continue;
        }
        write = { action: id(), toolUseId: call.id, tool: checked.tool, args };
        continue;
      }

      if (checked.tool === "propose_preference") {
        const ok = conv.taint.checkWrite(String(repo));
        const r = ok.ok ? this.dir.get(String(repo)) : undefined;
        if (!ok.ok || !r) {
          await refuse(ok.ok ? "Not a configured product." : ok.text);
          continue;
        }
        const diff = await this.d.memory.propose(r, String(args.preference), args.replaces as string | undefined, conv.id).catch(() => ({ error: "memory unavailable" }));
        if ("error" in diff) {
          await refuse(`Not proposed: ${diff.error}.`);
          continue;
        }
        sink({ type: "memory", ...diff });
        sink({ type: "tool_result", call: call.id, name: "propose_preference", text: "Shown to you as a change to remember.", isError: false });
        await reply("Proposed. The owner sees the change and it is kept only if they confirm it; don't assume it's kept.", false);
        continue;
      }

      const readable = conv.taint.checkRead(repo);
      if (!readable.ok) {
        await refuse(readable.text);
        continue;
      }

      if (checked.tool === "memory_read") {
        const r = this.dir.get(String(repo))!;
        conv.taint.noteRead("memory_read", { repo: r.name });
        const text = await this.d.memory
          .read(r, async () => {
            const o = await this.d.grant.call("inbox", { repo: r.name });
            return o.kind === "ok" && !o.isError ? o.text : null;
          })
          .catch(() => fenceUntrusted({ source: "ghost-memory", text: "The summary couldn't be read." }));
        sink({ type: "tool_result", call: call.id, name: "memory_read", text, isError: false });
        await reply(text, false);
        continue;
      }

      if (checked.tool === "connector_read") {
        // Stubbed (ADR-0024 §6): connectors are named and read-only, and none is built yet.
        conv.taint.noteRead("connector_read", { repo: String(repo) });
        const on = this.d.cfg.connectors[args.connector as keyof GhostConfig["connectors"]] === "read";
        await refuse(on ? `The ${String(args.connector)} connector isn't available yet.` : `The ${String(args.connector)} connector is off.`);
        continue;
      }

      if (isReadTool(checked.tool)) {
        const mcpArgs = checked.tool === "inbox" || checked.tool === "item" || checked.tool === "products" ? { ...args, structured: true } : args;
        const o = await this.d.grant.call(checked.tool, mcpArgs);
        if (o.kind !== "ok") {
          const text = outcomeText(o);
          if (o.kind === "not_connected") sink({ type: "notice", code: "not_connected", text });
          await refuse(text);
          continue;
        }
        conv.taint.noteRead(checked.tool, { ...(repo !== undefined ? { repo } : {}) }, o.structured);
        sink({ type: "tool_result", call: call.id, name: checked.tool, text: o.text, isError: o.isError });
        await reply(fenceUntrusted({ source: `mcp:${checked.tool}`, text: o.text }, { maxLength: MAX_TOOL_TEXT }), o.isError);
        continue;
      }
      if (isLocalTool(checked.tool)) await refuse("Not available.");
    }
    if (!write) return false;
    conv.pending = write;
    sink({ type: "confirm", action: write.action, tool: write.tool, summary: describeWrite(write.tool, write.args), args: write.args });
    return true;
  }

  /**
   * Writes the conversation's unsettled spend to the ledger, leaving its hold at `keepUsd`. Returns the day's settled
   * total, or null (spend still unsettled, hold untouched) when the ledger can't be written.
   */
  private async flush(conv: Conversation, keepUsd: number): Promise<number | null> {
    const u = conv.unsettled;
    if (!u) return null;
    try {
      const rec = await this.d.budget.settle(conv.id, { ...u, sessions: conv.counted ? 0 : 1 }, keepUsd);
      conv.unsettled = undefined;
      conv.counted = true;
      return rec.usdMicros / 1_000_000;
    } catch {
      return null;
    }
  }

  /**
   * Reads the session's usage back and settles the turn in the day's ledger: its cost is added and its hold removed,
   * or, while a write awaits Confirm, shrunk to what the reservation has left.
   */
  private async settle(conv: Conversation, stop: string, sink: Sink, ownerTurn: boolean): Promise<void> {
    let delta: number;
    let deltaIn = 0;
    let deltaOut = 0;
    try {
      const u = await this.d.api.retrieve(conv.sessionId);
      delta = Math.max(0, u.costUsd - conv.costUsd);
      deltaIn = Math.max(0, u.inputTokens - conv.inputTokens);
      deltaOut = Math.max(0, u.outputTokens - conv.outputTokens);
      conv.inputTokens = Math.max(conv.inputTokens, u.inputTokens);
      conv.outputTokens = Math.max(conv.outputTokens, u.outputTokens);
    } catch {
      // The session can't be read: count the whole reservation as spent, so the budget errs toward refusing.
      delta = conv.grantUsd;
    }
    conv.costUsd += delta;
    const keep = stop === "awaiting_confirmation" ? Math.max(0, conv.grantUsd - delta) : 0;
    conv.grantUsd = keep;
    const u = conv.unsettled ?? { usd: 0, turns: 0, inputTokens: 0, outputTokens: 0 };
    conv.unsettled = { usd: u.usd + delta, turns: (u.turns ?? 0) + (ownerTurn ? 1 : 0), inputTokens: (u.inputTokens ?? 0) + deltaIn, outputTokens: (u.outputTokens ?? 0) + deltaOut };
    const todayUsd = await this.flush(conv, keep);
    if (todayUsd === null) this.d.log("ERROR", "budget", { step: "settle", outcome: "error" });
    if (stop === "budget_reached") sink({ type: "notice", code: "budget_reached", text: "This chat reached its spending cap." });
    this.d.log("INFO", "turn", { stop, owner: ownerTurn });
    sink({ type: "done", stop, sessionUsd: conv.costUsd, todayUsd, limitUsd: this.d.budget.limit });
  }
}

/** Safe, bounded fields from an upstream (Anthropic/GCP) error for the log: class, HTTP status, error type, request id
 * and the first 300 characters of the provider's own message. Never includes prompt text or tool output. */
export function upstreamErrorFields(e: unknown): Record<string, string | number> {
  const o: Record<string, string | number> = {};
  if (!(e instanceof Error)) return { error: typeof e };
  o.error = e.name;
  const r = e as Error & { status?: unknown; request_id?: unknown; requestID?: unknown; error?: { error?: { type?: unknown } } };
  if (typeof r.status === "number") o.status = r.status;
  const t = r.error?.error?.type;
  if (typeof t === "string") o.type = t.slice(0, 80);
  const id = r.request_id ?? r.requestID;
  if (typeof id === "string") o.requestId = id.slice(0, 80);
  o.detail = e.message
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[REDACTED:jwt]")
    .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, "[REDACTED]")
    .replace(/\s+/g, " ")
    .slice(0, 300);
  return o;
}
