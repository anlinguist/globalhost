// The guardrails child (P2-03 slice 2): the raw diff parser, the git readers and the evaluation over real bare repos,
// plus the child-process runner's crash, timeout and output limits.
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Most cases build and fetch real git repos.
vi.setConfig({ testTimeout: 60_000 });
import { removeTemp, type ReviewBundle } from "@globalhost/runner";
import {
  evaluateAt,
  gitReaders,
  guardrailsEvalMain,
  parseRawDiff,
  PathEncodingError,
  readRawDiff,
  type EvalInput,
  type EvalOutput,
} from "../src/guardrails-eval.js";
import { CHILD_FAILURE_CODES, parseEvalResult, runChild, type ParentEvidence } from "../src/guardrails-step.js";
import { bundleOf, OWNER_ID, prRepo, registry, type Change, type PrRepo } from "./guardrails-fixtures.js";

const PUSHED = "2026-12-03T10:00:00Z";
const LATER = "2026-12-03T11:00:00Z";
const owner = { id: OWNER_ID, type: "User", login: "anlinguist" };

describe("parseRawDiff", () => {
  const z40 = "0".repeat(40);
  const a40 = "a".repeat(40);
  const rec = (meta: string, ...paths: string[]) => Buffer.from([meta, ...paths].map((s) => `${s}\0`).join(""), "utf8");

  it("reads paths, modes and blob IDs, including a rename's old path", () => {
    const raw = Buffer.concat([rec(`:100644 100644 ${a40} ${a40} M`, "src/a.ts"), rec(`:000000 120000 ${z40} ${a40} A`, "link"), rec(`:100644 100644 ${a40} ${a40} R100`, "old.ts", "new.ts")]);
    expect(parseRawDiff(raw)).toEqual([
      { path: "src/a.ts", modes: ["100644", "100644"], baseBlob: a40, headBlob: a40 },
      { path: "link", modes: ["000000", "120000"], baseBlob: z40, headBlob: a40 },
      { path: "new.ts", previousPath: "old.ts", modes: ["100644", "100644"], baseBlob: a40, headBlob: a40 },
    ]);
  });

  it("keeps a path verbatim, newlines and all", () => {
    expect(parseRawDiff(rec(`:100644 100644 ${a40} ${a40} M`, "a\nb `c`.md"))[0]!.path).toBe("a\nb `c`.md");
  });

  it("refuses anything it can't read completely, so a short list never looks complete", () => {
    expect(() => parseRawDiff(Buffer.from(`:100644 100644 ${a40} ${a40} M\0path`))).toThrow(/NUL/);
    expect(() => parseRawDiff(Buffer.from(`:100644 100644 ${a40} ${a40} R100\0only-one\0`))).toThrow(/truncated/);
    expect(() => parseRawDiff(Buffer.from(`garbage\0path\0`))).toThrow(/unexpected/);
    expect(() => parseRawDiff(Buffer.from(`:100644 100644 abc abc M\0path\0`))).toThrow(/unexpected/);
  });

  it("refuses a path that isn't UTF-8 instead of reading a lossy spelling of it", () => {
    const raw = Buffer.concat([Buffer.from(`:100644 100644 ${a40} ${a40} M\0`), Buffer.from([0x43, 0x4c, 0xff, 0x2e, 0x6d, 0x64, 0])]);
    expect(() => parseRawDiff(raw)).toThrow(PathEncodingError);
  });

  it("an empty diff is an empty list (the engine trips file-list on it)", () => {
    expect(parseRawDiff(Buffer.alloc(0))).toEqual([]);
  });
});

describe("evaluateAt over a real PR", () => {
  let repo: PrRepo | undefined;
  let bundle: ReviewBundle | undefined;
  async function reset() {
    if (bundle) await removeTemp(join(bundle.bareDir, ".."));
    repo?.cleanup();
    repo = undefined;
    bundle = undefined;
  }
  afterEach(reset);

  async function evaluate(head: Record<string, Change>, approval: Partial<EvalInput["approval"]> = {}, over: Partial<EvalInput> = {}, base: Record<string, Change> = {}) {
    repo = prRepo(head, base);
    bundle = await bundleOf(repo);
    const input: EvalInput = {
      v: 1,
      bareDir: bundle.bareDir,
      baseSha: bundle.baseSha,
      mergeBaseSha: bundle.mergeBaseSha,
      headSha: repo.headSha,
      ownerIds: [OWNER_ID],
      approval: { lastPushAt: PUSHED, appActorIds: [9000], currentLabels: [], events: [], eventsComplete: true, ...approval },
      ...over,
    };
    return evaluateAt(input, registry);
  }
  const ok = (out: EvalOutput) => {
    if (!out.ok) throw new Error(`not ok: ${out.code}`);
    return out.report;
  };
  const open = (out: EvalOutput) =>
    ok(out)
      .entries.filter((e) => e.verdict !== "pass" && !e.approval?.cleared)
      .map((e) => e.id);
  const labelled = (label: string, at = LATER, actor: typeof owner | null = owner) => ({
    currentLabels: [label],
    // Never bound to a head: these cases must fail on time or actor first.
    events: [{ action: "labeled" as const, label, actor, at, headSha: null }],
  });

  it("an ordinary change passes", async () => {
    const out = await evaluate({ "src/app.ts": "export const x = 1;\n" });
    expect(ok(out).verdict).toBe("pass");
  });

  it("each trigger class trips on its own paths", async () => {
    expect(open(await evaluate({ "CLAUDE.md": "be nice\n" }))).toEqual(["instruction-surface"]);
    await reset();
    expect(open(await evaluate({ ".github/workflows/ci.yml": "on: push\n" }))).toEqual(["prod-credential", "immutable"]);
    await reset();
    expect(open(await evaluate({ "deploy/run.sh": "echo\n" }))).toEqual(["release-set"]);
    await reset();
    expect(open(await evaluate({ "secrets/key.txt": "x\n" }))).toEqual(["immutable"]);
    await reset();
    expect(open(await evaluate({ "proxy.ts": "// changed\n" }))).toEqual(["load-bearing"]);
    await reset();
    expect(open(await evaluate({ "lock.sample": "v2\n" }))).toEqual(["sample-change"]);
  });

  it("a symlink trips redirecting-file even where its name looks harmless", async () => {
    const out = await evaluate({ "src/notes.txt": { symlink: "../CLAUDE.md" } });
    expect(open(out)).toEqual(["redirecting-file"]);
  });

  it("an empty diff fails file-list", async () => {
    const out = await evaluate({});
    expect(ok(out).verdict).toBe("fail");
    expect(open(out)).toEqual(["file-list"]);
  });

  it("guardrails read both sides through git: unchanged bytes pass, changed bytes trip", async () => {
    const out = await evaluate({ "lock.sample": "v2\n", "new.sample": "n\n" });
    const e = ok(out).entries.find((x) => x.id === "sample-change")!;
    expect(e.verdict).toBe("needsApproval");
    expect(e.subjects).toEqual(["lock.sample", "new.sample"]);
    // A readers check on the real bare repo: base and head contents, a deleted side is undefined.
    const readers = gitReaders(bundle!.bareDir, await readRawDiff(bundle!.bareDir, bundle!.mergeBaseSha, repo!.headSha), bundle!.mergeBaseSha, repo!.headSha);
    expect(await readers.readBase("lock.sample")).toBe("v1\n");
    expect(await readers.readHead("lock.sample")).toBe("v2\n");
    expect(await readers.readBase("new.sample")).toBeUndefined();
    expect(await readers.readHead("src/app.ts")).toBe("export {};\n");
    expect(await readers.readHead("does/not/exist")).toBeUndefined();
    expect(await readers.readHead("src")).toBeUndefined();
  });

  it("factory.yaml comes from the default branch: a PR can't drop its own loadBearing glob", async () => {
    const loosened = "version: 1\nproduct: demo\nowners:\n  - { login: anlinguist, id: 47403803 }\nparts:\n  web: { path: ., profile: web-app, preview: { enabled: false } }\nlimits: { perRunUsd: 2, dailyUsd: 5 }\n";
    const out = await evaluate({ "factory.yaml": loosened, "proxy.ts": "// changed\n", "deploy/run.sh": "x\n" });
    expect(open(out)).toEqual(expect.arrayContaining(["load-bearing", "release-set", "prod-credential", "immutable"]));
  });

  it("an owner's label after the push clears its own clearable guardrail, bound to this head", async () => {
    const out = await evaluate({ "proxy.ts": "// changed\n" }, {}, {});
    expect(open(out)).toEqual(["load-bearing"]);
    await reset();
    repo = prRepo({ "proxy.ts": "// changed\n" });
    bundle = await bundleOf(repo);
    const cleared = await evaluateAt(
      {
        v: 1,
        bareDir: bundle.bareDir,
        baseSha: bundle.baseSha,
        mergeBaseSha: bundle.mergeBaseSha,
        headSha: repo.headSha,
        ownerIds: [OWNER_ID],
        approval: { lastPushAt: PUSHED, appActorIds: [], eventsComplete: true, currentLabels: ["approved:load-bearing"], events: [{ action: "labeled", label: "approved:load-bearing", actor: owner, at: LATER, headSha: repo.headSha }] },
      },
      registry,
    );
    expect(ok(cleared).verdict).toBe("pass");
    expect(ok(cleared).entries.find((e) => e.id === "load-bearing")!.approval).toEqual({ cleared: true, code: "cleared" });
  });

  it("a label from before the push, from another account or for another head doesn't clear", async () => {
    const stale = await evaluate({ "lock.sample": "v2\n" }, labelled("approved:sample", "2026-12-03T09:00:00Z"));
    expect(ok(stale).entries.find((e) => e.id === "sample-change")!.approval?.code).toBe("before-last-push");
    await reset();
    const stranger = await evaluate({ "lock.sample": "v2\n" }, labelled("approved:sample", LATER, { id: 666, type: "User", login: "mallory" }));
    expect(ok(stranger).entries.find((e) => e.id === "sample-change")!.approval?.code).toBe("not-owner");
    await reset();
    const other = await evaluate(
      { "lock.sample": "v2\n" },
      { currentLabels: ["approved:sample"], events: [{ action: "labeled", label: "approved:sample", actor: owner, at: LATER, headSha: "c".repeat(40) }] },
    );
    expect(ok(other).entries.find((e) => e.id === "sample-change")!.approval?.code).toBe("wrong-sha");
  });

  it("an owner ID in the workflow file but not in factory.yaml doesn't count", async () => {
    const out = await evaluate(
      { "lock.sample": "v2\n" },
      { currentLabels: ["approved:sample"], events: [{ action: "labeled", label: "approved:sample", actor: { id: 5, type: "User" }, at: LATER, headSha: null }] },
      { ownerIds: [OWNER_ID, 5] },
    );
    expect(ok(out).entries.find((e) => e.id === "sample-change")!.approval?.code).toBe("not-owner");
  });

  it("no label clears instruction-surface, prod-credential, release-set, immutable or integrity triggers", async () => {
    const labels = ["approved:instruction-surface", "approved:prod-credential", "approved:release-set", "approved:immutable", "approved:redirecting-file", "approved:load-bearing", "approved:sample"];
    const out = await evaluate(
      { "CLAUDE.md": "x\n", ".github/x.yml": "x\n", "deploy/a.sh": "x\n", "secrets/k": "x\n", "src/l": { symlink: "x" }, "proxy.ts": "y\n", "lock.sample": "v2\n" },
      { currentLabels: labels, events: labels.map((label) => ({ action: "labeled" as const, label, actor: owner, at: LATER, headSha: null })) },
    );
    // Each of these entries is unclearable, so the events' head doesn't matter: no label gets looked at.
    const report = ok(out);
    for (const id of ["instruction-surface", "prod-credential", "release-set", "immutable", "redirecting-file"]) {
      const e = report.entries.find((x) => x.id === id)!;
      expect(e.verdict).toBe("needsApproval");
      expect(e.approvalLabel).toBeNull();
      expect(e.approval).toBeNull();
    }
    expect(report.verdict).toBe("needsApproval");
  });

  it("an unreadable or invalid factory.yaml on the default branch is a closed failure code", async () => {
    expect(await evaluate({ "src/app.ts": "x\n" }, {}, {}, { "factory.yaml": null })).toEqual({ ok: false, code: "config-unreadable" });
    await reset();
    expect(await evaluate({ "src/app.ts": "x\n" }, {}, {}, { "factory.yaml": "version: 9\n" })).toEqual({ ok: false, code: "config-invalid" });
  });

  it("a merge base or head that isn't in the repo fails the diff", async () => {
    expect(await evaluate({ "src/app.ts": "x\n" }, {}, { mergeBaseSha: "d".repeat(40) })).toEqual({ ok: false, code: "diff-failed" });
  });
});

describe("guardrailsEvalMain", () => {
  it("answers malformed input with a code instead of crashing", async () => {
    for (const stdin of ["", "{", "null", JSON.stringify({ v: 2 }), JSON.stringify({ v: 1, bareDir: "relative", baseSha: "x" })]) {
      expect(JSON.parse(await guardrailsEvalMain(stdin, registry))).toEqual({ ok: false, code: "bad-input" });
    }
  });
});

describe("runChild and parseEvalResult", () => {
  const node = (script: string, ...flags: string[]) => runChild(process.execPath, [...flags, "-e", script], "", { timeoutMs: 3000, maxOutputBytes: 1024, env: { PATH: process.env.PATH } });

  it("returns stdout from a clean exit", async () => {
    expect(await node("process.stdout.write('hi')")).toEqual({ kind: "ok", stdout: "hi" });
  });

  it("a crash, an exit code, a heap blow-up, a hang and too much output are all failures", async () => {
    expect(await node("throw new Error('boom')")).toEqual({ kind: "failed", code: "crashed" });
    expect(await node("process.stdout.write('{}'); process.exit(3)")).toEqual({ kind: "failed", code: "crashed" });
    expect(await node("const a = []; for (;;) a.push(new Array(1e6).fill(1))", "--max-old-space-size=32")).toEqual({ kind: "failed", code: "crashed" });
    expect(await node("for (;;) {}")).toEqual({ kind: "failed", code: "timeout" });
    expect(await node("process.stdout.write('x'.repeat(4096)); setTimeout(() => {}, 2000)")).toEqual({ kind: "failed", code: "output-too-large" });
  }, 20_000);

  it("a missing command is a spawn failure", async () => {
    expect(await runChild("/nonexistent/node", [], "", { timeoutMs: 1000, maxOutputBytes: 10, env: {} })).toEqual({ kind: "failed", code: "spawn-failed" });
  });

  it("every failure has fixed text", () => {
    for (const code of Object.keys(CHILD_FAILURE_CODES)) expect(CHILD_FAILURE_CODES[code as keyof typeof CHILD_FAILURE_CODES]).toMatch(/^[a-z ,']+$/);
  });

  const entry = (over: Record<string, unknown> = {}) => ({
    id: "instruction-surface",
    class: "instruction-surface",
    verdict: "needsApproval",
    reason: "a changed file instructs agents",
    paths: ["CLAUDE.md"],
    pathsOmitted: 0,
    subjects: [],
    subjectsOmitted: 0,
    approvalLabel: null,
    approval: null,
    ...over,
  });
  const answer = (entries: unknown[], verdict = "pass", ownerIds: number[] = [OWNER_ID]) => ({ kind: "ok" as const, stdout: JSON.stringify({ ok: true, report: { verdict, entries }, ownerIds }) });
  const HEAD = "c".repeat(40);
  /** The parent's own evidence: `approved:load-bearing` applied by the owner after the push, still on the PR. */
  const evidence = (over: Partial<ParentEvidence> = {}): ParentEvidence => ({
    headSha: HEAD,
    lastPushAt: PUSHED,
    workflowOwnerIds: [OWNER_ID],
    appActorIds: [9000],
    currentLabels: ["approved:load-bearing"],
    events: [{ action: "labeled", label: "approved:load-bearing", actor: owner, at: LATER, headSha: HEAD }],
    eventsComplete: true,
    ...over,
  });
  const loadBearing = (approval: unknown) => entry({ id: "load-bearing", class: "load-bearing", approvalLabel: "approved:load-bearing", approval });
  const cleared = { cleared: true, code: "cleared" };

  it("recomputes the verdict and ignores an approval on a class no label can clear", () => {
    const forged = parseEvalResult(answer([entry({ approvalLabel: "approved:instruction-surface", approval: cleared })], "pass"), evidence({ currentLabels: ["approved:instruction-surface"] }));
    expect(forged).toMatchObject({ ok: true, report: { verdict: "needsApproval" } });
    if (forged.ok) expect(forged.report.entries[0]!.approval).toBeNull();
    const fine = parseEvalResult(answer([loadBearing(cleared)], "needsApproval"), evidence());
    expect(fine).toMatchObject({ ok: true, report: { verdict: "pass" } });
  });

  it("recomputes each approval from its own evidence, never trusting the child's `cleared`", () => {
    // No label on the PR, no event: a child that says "cleared" (e.g. a parser bug corrupted its state) clears nothing.
    const noLabel = parseEvalResult(answer([loadBearing(cleared)], "pass"), evidence({ currentLabels: [], events: [] }));
    expect(noLabel).toMatchObject({ ok: true, report: { verdict: "needsApproval", entries: [{ approval: { cleared: false, code: "label-absent" } }] } });
    // The label was applied before the push, by a stranger, or through a list cut short: still not cleared.
    const stale = evidence({ events: [{ action: "labeled", label: "approved:load-bearing", actor: owner, at: "2026-12-03T09:00:00Z", headSha: null }] });
    expect(parseEvalResult(answer([loadBearing(cleared)], "pass"), stale)).toMatchObject({ ok: true, report: { verdict: "needsApproval" } });
    const stranger = evidence({ events: [{ action: "labeled", label: "approved:load-bearing", actor: { id: 666, type: "User", login: "mallory" }, at: LATER, headSha: HEAD }] });
    expect(parseEvalResult(answer([loadBearing(cleared)], "pass"), stranger)).toMatchObject({ ok: true, report: { verdict: "needsApproval" } });
    expect(parseEvalResult(answer([loadBearing(cleared)], "pass"), evidence({ eventsComplete: false }))).toMatchObject({ ok: true, report: { verdict: "needsApproval" } });
    // And an owner's real label clears even if the child said it didn't.
    expect(parseEvalResult(answer([loadBearing({ cleared: false, code: "no-event" })], "needsApproval"), evidence())).toMatchObject({ ok: true, report: { verdict: "pass" } });
  });

  it("lets the child narrow the owners but never add one", () => {
    // The child reports owner IDs factory.yaml lists; one the workflow file doesn't list is dropped.
    const added = evidence({ workflowOwnerIds: [OWNER_ID], events: [{ action: "labeled", label: "approved:load-bearing", actor: { id: 666, type: "User", login: "mallory" }, at: LATER, headSha: HEAD }] });
    expect(parseEvalResult(answer([loadBearing(cleared)], "pass", [OWNER_ID, 666]), added)).toMatchObject({ ok: true, report: { verdict: "needsApproval" } });
    // factory.yaml doesn't list the workflow's owner: the child reports none, and nothing clears.
    expect(parseEvalResult(answer([loadBearing(cleared)], "pass", []), evidence())).toMatchObject({ ok: true, report: { verdict: "needsApproval" } });
    // An answer without the owner list isn't a valid report.
    const noOwners = { kind: "ok" as const, stdout: JSON.stringify({ ok: true, report: { verdict: "pass", entries: [loadBearing(null)] } }) };
    expect(parseEvalResult(noOwners, evidence())).toEqual({ ok: false, code: "invalid-output" });
  });

  it("refuses an answer with raw text where only encoded paths and fixed text may be", () => {
    for (const bad of [
      [entry({ paths: ["a`b"] })],
      [entry({ paths: ["line\nbreak"] })],
      [entry({ reason: "<img src=x>" })],
      [entry({ id: "Not An Id" })],
      [entry({ class: "made-up" })],
      [entry({ extra: true })],
      [],
    ]) {
      expect(parseEvalResult(answer(bad), evidence())).toEqual({ ok: false, code: "invalid-output" });
    }
    expect(parseEvalResult({ kind: "ok", stdout: "not json" }, evidence())).toEqual({ ok: false, code: "invalid-output" });
    expect(parseEvalResult({ kind: "ok", stdout: JSON.stringify({ ok: false, code: "config-invalid" }) }, evidence())).toEqual({ ok: false, code: "config-invalid" });
    expect(parseEvalResult({ kind: "ok", stdout: JSON.stringify({ ok: false, code: "made-up" }) }, evidence())).toEqual({ ok: false, code: "invalid-output" });
    expect(parseEvalResult({ kind: "failed", code: "timeout" }, evidence())).toEqual({ ok: false, code: "timeout" });
  });
});
