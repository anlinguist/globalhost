import type { AgentSpec, GhostAgentsApi, GhostEvent, MessageBlock, SessionSpec, SessionUsage } from "../src/agents.js";
import { Attachments } from "../src/attachments.js";
import { Conversations } from "../src/conversations.js";
import type { GhostRepo } from "../src/config.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import { Budget } from "../src/budget.js";
import { MemoryStore } from "../src/gcp.js";
import type { CallOutcome } from "../src/grant.js";
import { Harness, type ChatEvent, type HarnessDeps } from "../src/harness.js";
import { silentLogger } from "../src/log.js";
import { Memory } from "../src/memory.js";

/** A pushable async iterable. */
class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void) | undefined;
  closed = false;
  push(v: T): void {
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w({ value: v, done: false });
    } else this.items.push(v);
  }
  close(): void {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => (this.waiting = r));
      },
      return: () => {
        this.closed = true;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

export type Input = { kind: "message"; text: string; blocks?: MessageBlock[] } | { kind: "tool_result"; id: string; text: string; isError: boolean };

/** What the scripted model does with each input: the events it emits. */
export type Brain = (input: Input, session: FakeSession) => Array<Omit<GhostEvent, "id"> & { id?: string }>;

export interface FakeSession {
  id: string;
  spec: SessionSpec;
  inputs: Input[];
  history: GhostEvent[];
  costUsd: number;
  tokens: number;
  budgetUsd: number;
  deleted: boolean;
  chan: Channel<GhostEvent> | undefined;
}

let seq = 0;
const eid = () => `sevt_${++seq}`;

export class FakeAgents implements GhostAgentsApi {
  sessions: FakeSession[] = [];
  agents: AgentSpec[] = [];
  /** USD each input costs. */
  costPerInput = 0.05;
  tokensPerInput = 1000;
  failRetrieve = false;
  constructor(public brain: Brain) {}

  async ensureAgent(spec: AgentSpec) {
    this.agents.push(spec);
    return { id: "agent_1", version: 1 };
  }
  async ensureEnvironment() {
    return "env_1";
  }
  async createSession(spec: SessionSpec) {
    const s: FakeSession = { id: `sesn_${this.sessions.length + 1}`, spec, inputs: [], history: [], costUsd: 0, tokens: 0, budgetUsd: spec.budgetUsd, deleted: false, chan: undefined };
    this.sessions.push(s);
    return s.id;
  }
  get(id: string): FakeSession {
    const s = this.sessions.find((x) => x.id === id);
    if (!s || s.deleted) throw new Error("no session");
    return s;
  }
  async setBudget(id: string, usd: number) {
    this.get(id).budgetUsd = usd;
  }
  async retrieve(id: string): Promise<SessionUsage> {
    if (this.failRetrieve) throw new Error("down");
    const s = this.get(id);
    return { status: "idle", costUsd: s.costUsd, inputTokens: s.tokens, outputTokens: 0 };
  }
  async stream(id: string) {
    const s = this.get(id);
    s.chan = new Channel<GhostEvent>();
    return s.chan;
  }
  async *list(id: string) {
    yield* this.get(id).history;
  }
  private feed(id: string, input: Input) {
    const s = this.get(id);
    s.inputs.push(input);
    // Managed Agents stops a session at its budget; one in-flight request's overshoot isn't modelled.
    s.costUsd = Math.min(s.costUsd + this.costPerInput, s.budgetUsd);
    s.tokens += this.tokensPerInput;
    // Emitted asynchronously, as a real stream would.
    const events = this.brain(input, s).map((e) => ({ ...e, id: e.id ?? eid() }) as GhostEvent);
    queueMicrotask(() => {
      for (const e of events) {
        s.history.push(e);
        s.chan?.push(e);
      }
    });
  }
  async sendMessage(id: string, blocks: MessageBlock[]) {
    const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    this.feed(id, { kind: "message", text, blocks });
  }
  async sendToolResult(id: string, toolUseId: string, text: string, isError: boolean) {
    const s = this.get(id);
    s.inputs.push({ kind: "tool_result", id: toolUseId, text, isError });
    // Answer only once every pending tool call of the batch has a result.
    const pending = s.history.filter((e) => e.type === "tool_use" && !s.inputs.some((i) => i.kind === "tool_result" && i.id === e.id));
    if (pending.length === 0) {
      s.inputs.pop();
      this.feed(id, { kind: "tool_result", id: toolUseId, text, isError });
    }
  }
  async interrupt() {}
  async deleteSession(id: string) {
    this.get(id).deleted = true;
  }
}

/** Shorthands for a brain's events. */
export const say = (text: string) => ({ type: "message" as const, text });
export const use = (name: string, input: Record<string, unknown>, id?: string) => ({ type: "tool_use" as const, name, input, ...(id ? { id } : {}) });
export const needs = (...ids: string[]) => ({ type: "idle" as const, stopReason: "requires_action", eventIds: ids });
export const endTurn = () => ({ type: "idle" as const, stopReason: "end_turn", eventIds: [] as string[] });

export const ACCESS_TOKEN = "mcp-access-token-SECRET-aaaaaaaaaaaa";
export const REFRESH_TOKEN = "mcp-refresh-token-SECRET-bbbbbbbbbbb";

/** A fake MCP grant: answers per tool, records calls. */
export class FakeGrant {
  calls: { name: string; args: Record<string, unknown> }[] = [];
  isConnected = true;
  constructor(public answer: (name: string, args: Record<string, unknown>) => CallOutcome) {}
  async connected() {
    return this.isConnected;
  }
  async call(name: string, args: Record<string, unknown>): Promise<CallOutcome> {
    this.calls.push({ name, args });
    return this.answer(name, args);
  }
}

export const REPOS: GhostRepo[] = [
  { name: "owner/pub-app", id: "101", visibility: "public" },
  { name: "owner/secret-app", id: "202", visibility: "private" },
  { name: "owner/other-private", id: "303", visibility: "private" },
];

export function setup(brain: Brain, o: { answer?: (name: string, args: Record<string, unknown>) => CallOutcome; limits?: Partial<typeof DEFAULT_LIMITS>; connectors?: Partial<Record<"cloudflare" | "gcp" | "sentry" | "posthog", "off" | "read">>; store?: MemoryStore; clock?: { t: number }; shots?: HarnessDeps["shots"]; log?: HarnessDeps["log"] } = {}) {
  const clock = o.clock ?? { t: Date.parse("2026-12-03T12:00:00Z") };
  const now = () => clock.t;
  const store = o.store ?? new MemoryStore();
  const api = new FakeAgents(brain);
  const grant = new FakeGrant(o.answer ?? ((name) => ({ kind: "ok", text: `${name} result`, isError: false })));
  const limits = { ...DEFAULT_LIMITS, ...o.limits };
  const budget = new Budget(store, limits.ghostDailyUsd, now);
  const conversations = new Conversations(store, now);
  const attachments = new Attachments(store, now);
  const harness = new Harness({
    cfg: { limits, repos: REPOS, connectors: { cloudflare: "off", gcp: "off", sentry: "off", posthog: "off", ...o.connectors }, model: "claude-opus-5-5", skillDir: null },
    api,
    grant,
    budget,
    memory: new Memory(store, now),
    conversations,
    attachments,
    ...(o.shots ? { shots: o.shots } : {}),
    log: o.log ?? silentLogger,
    now,
  });
  const events: ChatEvent[] = [];
  const sink = (e: ChatEvent) => void events.push(e);
  return { harness, api, grant, store, budget, conversations, attachments, events, sink, advance: (ms: number) => (clock.t += ms), now };
}

export const conversationOf = (events: ChatEvent[]) => (events.find((e) => e.type === "conversation") as { id: string } | undefined)?.id;
export const confirmOf = (events: ChatEvent[]) => events.find((e) => e.type === "confirm") as Extract<ChatEvent, { type: "confirm" }> | undefined;
