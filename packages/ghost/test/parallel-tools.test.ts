// Tool batches (ADR-0030 amendment 2026-12-11 "Deep links, tool groups, parallel reads"): read-only calls run together
// (at most PARALLEL_READS at once) with results back in the batch's order; writes stay one at a time behind Confirm; a
// call refused for the turn's cap tells the model why, is logged with a reason code, and the turn ends with a notice.
import { describe, expect, it } from "vitest";
import type { CallOutcome } from "../src/grant.js";
import { PARALLEL_READS, runOrdered, type ChatEvent } from "../src/harness.js";
import type { LogFields } from "../src/log.js";
import { confirmOf, endTurn, needs, say, setup, use, type Brain } from "./fakes.js";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Replaces the fake grant's answers with ones that finish when the test says, counting how many run at once. */
function slowGrant(s: ReturnType<typeof setup>) {
  let active = 0;
  let peak = 0;
  const pending: Array<{ name: string; args: Record<string, unknown>; done: () => void }> = [];
  s.grant.call = async (name: string, args: Record<string, unknown>): Promise<CallOutcome> => {
    s.grant.calls.push({ name, args });
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>((done) => pending.push({ name, args, done }));
    active--;
    return { kind: "ok", text: `${name} ${String(args.path ?? args.query ?? "")}`.trim(), isError: false };
  };
  return { pending, peak: () => peak, active: () => active };
}

describe("runOrdered", () => {
  it("runs at most `limit` at once, starts in order and delivers in order", async () => {
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const delivered: number[] = [];
    // Later items finish first.
    await runOrdered(
      [0, 1, 2, 3, 4, 5, 6, 7, 8],
      3,
      async (n) => {
        started.push(n);
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20 - n * 2));
        active--;
        return n * 10;
      },
      async (r) => void delivered.push(r),
    );
    expect(peak).toBe(3);
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(delivered).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it("rethrows a failure after the others settle, delivering nothing past it", async () => {
    const delivered: number[] = [];
    await expect(
      runOrdered([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      }, async (r) => void delivered.push(r)),
    ).rejects.toThrow("boom");
    expect(delivered).toEqual([1]);
  });
});

describe("a batch of reads", () => {
  const reads = (n: number): Brain => (input) =>
    input.kind === "message"
      ? [...Array.from({ length: n }, (_, i) => use("read_file", { repo: "owner/pub-app", path: `src/f${i}.ts` }, `r${i}`)), needs(...Array.from({ length: n }, (_, i) => `r${i}`))]
      : [say("done"), endTurn()];

  it(`runs up to ${PARALLEL_READS} at once and answers the session in the batch's order`, async () => {
    const s = setup(reads(6));
    const g = slowGrant(s);
    const turn = s.harness.chat(undefined, "read them", s.sink);
    while (g.pending.length < PARALLEL_READS) await tick();
    await tick();
    // Four started together; the other two wait for a slot.
    expect(g.pending).toHaveLength(PARALLEL_READS);
    expect(g.active()).toBe(PARALLEL_READS);
    // Finish them out of order: the last first.
    for (const i of [3, 1, 2, 0]) g.pending[i]!.done();
    while (g.pending.length < 6) await tick();
    g.pending[5]!.done();
    g.pending[4]!.done();
    await turn;
    expect(g.peak()).toBe(PARALLEL_READS);
    const results = s.events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results.map((r) => r.call)).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
    expect(results.map((r) => r.text)).toEqual(Array.from({ length: 6 }, (_, i) => `read_file src/f${i}.ts`));
    expect(s.events.at(-1)).toMatchObject({ type: "done", stop: "end_turn" });
  });

  it("reads first, then the single write, checked against what the reads tainted", async () => {
    const s = setup((input) =>
      input.kind === "message"
        ? [
            use("file_idea", { repo: "owner/pub-app", title: "x" }, "w"),
            use("item", { repo: "owner/secret-app", number: 1 }, "r1"),
            use("steer", { repo: "owner/secret-app", number: 1, body: "x" }, "w2"),
            use("read_file", { repo: "owner/pub-app", path: "a.ts" }, "r2"),
            needs("w", "r1", "w2", "r2"),
          ]
        : [endTurn()],
    );
    const g = slowGrant(s);
    const turn = s.harness.chat(undefined, "go", s.sink);
    while (g.pending.length < 2) await tick();
    // Both reads run before either write is looked at.
    expect(g.pending.map((p) => p.name)).toEqual(["item", "read_file"]);
    g.pending[1]!.done();
    g.pending[0]!.done();
    await turn;
    // The write to the public repo is refused: the parallel read of a private one counted first.
    const told = s.api.sessions[0]!.inputs.filter((i) => i.kind === "tool_result");
    expect(told.find((i) => i.kind === "tool_result" && i.id === "w")).toMatchObject({ isError: true, text: expect.stringContaining("Refused") });
    // The second write waits for the owner; no write ran.
    expect(confirmOf(s.events)?.tool).toBe("steer");
    expect(s.grant.calls.map((c) => c.name)).toEqual(["item", "read_file"]);
  });

  it("never runs two writes, even in one batch", async () => {
    const s = setup((input) =>
      input.kind === "message"
        ? [use("plan", { repo: "owner/pub-app", number: 1 }, "a"), use("build", { repo: "owner/pub-app", number: 2 }, "b"), needs("a", "b")]
        : [endTurn()],
    );
    await s.harness.chat(undefined, "plan 1 and build 2", s.sink);
    expect(s.grant.calls).toEqual([]);
    expect(confirmOf(s.events)?.tool).toBe("plan");
    expect(s.api.sessions[0]!.inputs.find((i) => i.kind === "tool_result" && i.id === "b")).toMatchObject({ isError: true, text: expect.stringContaining("One write at a time") });
  });
});

describe("the per-turn tool-call cap", () => {
  it("tells the model why, logs the reason code, and ends the turn with a notice", async () => {
    const logs: Array<{ message: string; fields?: LogFields }> = [];
    const s = setup(
      (input) => {
        if (input.kind === "message") return [use("search_code", { repo: "owner/pub-app", query: "x" }, "s1"), use("read_file", { repo: "owner/pub-app", path: "a.ts" }, "r1"), use("read_file", { repo: "owner/pub-app", path: "b.ts" }, "r2"), needs("s1", "r1", "r2")];
        // The model gives up without a word: the worst case the owner saw.
        return [endTurn()];
      },
      { limits: { toolCallsPerTurn: 2 }, log: (_sev, message, fields) => void logs.push({ message, ...(fields ? { fields } : {}) }) },
    );
    await s.harness.chat(undefined, "how does it work?", s.sink);
    expect(s.grant.calls).toHaveLength(2);
    const told = s.api.sessions[0]!.inputs.find((i) => i.kind === "tool_result" && i.id === "r2");
    expect(told).toMatchObject({ isError: true, text: expect.stringContaining("limit of 2 tool calls") });
    expect((told as { text: string }).text).toContain("Answer the owner now");
    // The owner's row says the same, and a notice explains the turn.
    expect(s.events.find((e) => e.type === "tool_result" && e.call === "r2")).toMatchObject({ isError: true, text: expect.stringContaining("limit of 2 tool calls") });
    expect(s.events.find((e) => e.type === "notice")).toMatchObject({ code: "tool_cap", text: expect.stringContaining("Ask it to go on") });
    expect(logs).toContainEqual({ message: "tool", fields: { tool: "read_file", outcome: "refused", reason: "tool_cap" } });
    // Never the text.
    expect(JSON.stringify(logs)).not.toContain("Answer the owner");
  });

  it("logs a refused write once, at WARNING", async () => {
    const logs: Array<{ sev: string; message: string; fields?: LogFields }> = [];
    const s = setup(
      (input) => {
        if (input.kind === "message") return [use("item", { repo: "owner/secret-app", number: 1 }, "r"), needs("r")];
        if (input.id === "r") return [use("file_idea", { repo: "owner/pub-app", title: "x" }, "w"), needs("w")];
        return [endTurn()];
      },
      { log: (sev, message, fields) => void logs.push({ sev, message, ...(fields ? { fields } : {}) }) },
    );
    await s.harness.chat(undefined, "go", s.sink);
    const refusals = logs.filter((l) => l.fields?.outcome === "refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ sev: "WARNING", message: "tool", fields: { tool: "file_idea", outcome: "refused" } });
  });

  it("logs any refusal with a reason code, and an unknown tool's name never reaches the log", async () => {
    const logs: LogFields[] = [];
    const s = setup((input) => (input.kind === "message" ? [use("rm -rf /", {}, "a"), use("read_file", { repo: "owner/pub-app", path: "../x" }, "b"), needs("a", "b")] : [endTurn()]), {
      log: (_sev, message, fields) => void (message === "tool" && fields && logs.push(fields)),
    });
    await s.harness.chat(undefined, "go", s.sink);
    expect(logs).toEqual([
      { tool: "read_file", outcome: "refused", reason: "bad_args" },
      { tool: "unknown", outcome: "refused", reason: "bad_args" },
    ]);
    expect(s.events.some((e) => e.type === "notice")).toBe(false);
  });
});
