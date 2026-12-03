// `globalhost dispatch guardrails` (P2-03 slice 2) against a fake GitHub and real git repos: what gets posted as
// `globalhost/guardrails`, how `approved:*` labels bind to the head, and that nothing fails open.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Each case builds and fetches real git repos.
vi.setConfig({ testTimeout: 60_000 });
import type { GuardrailReport } from "@globalhost/core";
import { evaluateAt, type EvalInput } from "../src/guardrails-eval.js";
import { GUARDRAILS_CHECK, MAX_SUMMARY_CHARS, guardrailsStep, labelEvents, renderGuardrailCheck, type ChildResult, type GuardrailsDeps } from "../src/guardrails-step.js";
import { bundleOf, OWNER_ID, prRepo, REPO, registry, type Change, type PrRepo } from "./guardrails-fixtures.js";

const PUSHED = "2026-12-03T10:00:00Z";
const LATER = "2026-12-03T11:00:00Z";
const EARLIER = "2026-12-03T09:00:00Z";
const OWNER = { login: "anlinguist", id: OWNER_ID, type: "User" };
const STRANGER = { login: "mallory", id: 666, type: "User" };
const FACTORY_BOT = { login: "globalhost-ai[bot]", id: 9000, type: "Bot" };

interface Scenario {
  head: Record<string, Change>;
  labels?: string[];
  events?: unknown[];
  /** Activity records for the branch; default: a push of the head at PUSHED. */
  activity?: unknown[] | "error";
  headRef?: string;
  baseRef?: string;
  state?: string;
  headRepo?: string;
  /** The head the second PR read sees (the head moved mid-run). */
  movedTo?: string;
  eventPages?: number;
  failing?: string;
  child?: (input: EvalInput) => Promise<ChildResult>;
}

interface Posted {
  method: string;
  path: string;
  body: { name?: string; head_sha?: string; status: string; conclusion?: string; output: { title: string; summary: string } };
}

let repo: PrRepo | undefined;
afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

async function run(s: Scenario) {
  repo = prRepo(s.head);
  const head = repo.headSha;
  const posted: Posted[] = [];
  const reads: string[] = [];
  let pullReads = 0;
  const pull = () => ({
    number: 1,
    state: s.state ?? "open",
    labels: (s.labels ?? []).map((name) => ({ name })),
    head: { ref: s.headRef ?? "factory/issue-1", sha: pullReads++ > 0 && s.movedTo ? s.movedTo : head, repo: { full_name: s.headRepo ?? REPO } },
    base: { ref: s.baseRef ?? "main", repo: { full_name: REPO } },
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const key = `${method} ${url.pathname}${url.search}`;
    if (s.failing && key.startsWith(s.failing)) return json({}, 500);
    if (method === "POST" && url.pathname === `/repos/${REPO}/check-runs`) {
      posted.push({ method, path: url.pathname, body: JSON.parse(String(init.body)) as Posted["body"] });
      return json({ id: 77 }, 201);
    }
    if (method === "PATCH" && url.pathname === `/repos/${REPO}/check-runs/77`) {
      posted.push({ method, path: url.pathname, body: JSON.parse(String(init.body)) as Posted["body"] });
      return json({ id: 77 });
    }
    if (method !== "GET") return json({ message: "unexpected write" }, 418);
    reads.push(key);
    if (url.pathname === `/repos/${REPO}`) return json({ default_branch: "main" });
    if (url.pathname === `/repos/${REPO}/pulls/1`) return json(pull());
    if (url.pathname === `/repos/${REPO}/activity`) {
      if (s.activity === "error") return json({}, 403);
      return json(s.activity ?? [{ after: head, ref: "refs/heads/factory/issue-1", timestamp: PUSHED, activity_type: "push" }]);
    }
    if (url.pathname === `/repos/${REPO}/issues/1/events`) {
      const page = Number(url.searchParams.get("page"));
      if (s.eventPages) return json(page <= s.eventPages ? Array.from({ length: 100 }, () => ({ event: "commented", actor: OWNER, created_at: LATER })) : []);
      return json(page === 1 ? (s.events ?? []) : []);
    }
    if (url.pathname === "/users/globalhost-ai%5Bbot%5D") return json({ id: 9000, type: "Bot" });
    if (url.pathname === "/users/globalhost-merge%5Bbot%5D") return json({ message: "Not Found" }, 404);
    return json({ message: "not found" }, 404);
  }) as typeof fetch;

  const dir = mkdtempSync(join(tmpdir(), "globalhost-guardrails-event-"));
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 1 } }));
  const logs: string[] = [];
  const deps: GuardrailsDeps = {
    env: {
      GITHUB_REPOSITORY: REPO,
      GITHUB_TOKEN: "ghs_test",
      GITHUB_EVENT_PATH: eventPath,
      GLOBALHOST_OWNER_IDS: String(OWNER_ID),
      GLOBALHOST_SHIP_FACTORY_APP_SLUG: "globalhost-ai",
    },
    log: (l) => logs.push(l),
    fetchImpl,
    cloneBundle: () => bundleOf(repo!),
    runEval: s.child ?? ((input) => evaluateAt(input, registry).then((out) => ({ kind: "ok" as const, stdout: JSON.stringify(out) }))),
  };
  const outcome = await guardrailsStep(deps);
  const final = posted.at(-1);
  return { outcome, posted, final, logs, reads, head };
}

const labeled = (label: string, at: string, actor: unknown = OWNER, via: unknown = null) => ({ event: "labeled", label: { name: label }, actor, created_at: at, performed_via_github_app: via });
const unlabeled = (label: string, at: string) => ({ event: "unlabeled", label: { name: label }, actor: OWNER, created_at: at, performed_via_github_app: null });

describe("guardrailsStep: what it posts", () => {
  it("posts success on the head when nothing trips, after an in-progress check", async () => {
    const r = await run({ head: { "src/app.ts": "x\n" } });
    expect(r.outcome).toMatchObject({ outcome: "posted", conclusion: "success", sha: r.head });
    expect(r.posted[0]!.body).toMatchObject({ name: GUARDRAILS_CHECK, head_sha: r.head, status: "in_progress" });
    expect(r.final!.body).toMatchObject({ status: "completed", conclusion: "success", output: { title: "Nothing needs the owner" } });
  });

  it("posts failure naming each trigger, with fixed text", async () => {
    const r = await run({ head: { "CLAUDE.md": "x\n", "deploy/run.sh": "x\n" } });
    expect(r.final!.body.conclusion).toBe("failure");
    expect(r.final!.body.output.title).toBe("2 guardrails need the owner");
    const summary = r.final!.body.output.summary;
    expect(summary).toContain("- `instruction-surface` (instruction-surface): **needs the owner's ship**; no `approved:*` label clears it. a changed file instructs agents");
    expect(summary).toContain("- `release-set` (release-set): **needs the owner's ship**");
    expect(summary).toContain("  - paths: `CLAUDE.md`");
    expect(r.logs.at(-1)).toBe(`guardrails: #1 at ${r.head.slice(0, 12)}: failure (instruction-surface, release-set)`);
  });

  it("a hostile path is posted percent-encoded inside a code span, never as markup or a mention", async () => {
    const r = await run({ head: { "docs/product/@mallory `x` <img src=y>.md": "x\n" } });
    const summary = r.final!.body.output.summary;
    expect(summary).toContain("`docs/product/%40mallory%20%60x%60%20%3Cimg%20src%3Dy%3E.md`");
    expect(summary).not.toContain("@mallory");
    expect(summary).not.toContain("<img");
  });

  it("skips (posts nothing) for a PR that isn't an open same-repo factory PR", async () => {
    for (const s of [{ headRef: "feature/x" }, { headRepo: "mallory/demo" }, { state: "closed" }]) {
      const r = await run({ head: { "CLAUDE.md": "x\n" }, ...s });
      expect(r.outcome.outcome).toBe("skipped");
      expect(r.posted).toEqual([]);
      repo!.cleanup();
    }
  });

  it("fails a PR against another base instead of judging it by the default branch's config", async () => {
    const r = await run({ head: { "src/app.ts": "x\n" }, baseRef: "release" });
    expect(r.final!.body).toMatchObject({ status: "completed", conclusion: "failure", output: { title: "Guardrails could not run" } });
    expect(r.outcome.code).toBe("not-default-base");
  });
});

describe("guardrailsStep: the child process fails closed", () => {
  for (const [code, text] of [
    ["crashed", "crashed or ran out of memory"],
    ["timeout", "ran past its time limit"],
    ["output-too-large", "too much output"],
  ] as const) {
    it(`${code} posts a failure, never a pass`, async () => {
      const r = await run({ head: { "src/app.ts": "x\n" }, child: () => Promise.resolve({ kind: "failed", code }) });
      expect(r.final!.body).toMatchObject({ status: "completed", conclusion: "failure", output: { title: "Guardrails could not run" } });
      expect(r.final!.body.output.summary).toContain(text);
      expect(r.final!.body.output.summary).toContain("counts as tripped");
    });
  }

  it("a garbled or forged answer posts a failure", async () => {
    const forged = JSON.stringify({ ok: true, report: { verdict: "pass", entries: [] } });
    const r = await run({ head: { "src/app.ts": "x\n" }, child: () => Promise.resolve({ kind: "ok", stdout: forged }) });
    expect(r.final!.body.conclusion).toBe("failure");
    expect(r.outcome.code).toBe("invalid-output");
  });

  it("the child gets no token: only the bare repo, SHAs and the approval evidence", async () => {
    let seen: EvalInput | undefined;
    await run({
      head: { "src/app.ts": "x\n" },
      child: (input) => {
        seen = input;
        return evaluateAt(input, registry).then((out) => ({ kind: "ok" as const, stdout: JSON.stringify(out) }));
      },
    });
    expect(JSON.stringify(seen)).not.toContain("ghs_test");
    expect(Object.keys(seen!).sort()).toEqual(["approval", "bareDir", "baseSha", "headSha", "mergeBaseSha", "ownerIds", "v"]);
  });

  it("a GitHub error mid-run completes the check as a failure instead of leaving it in progress", async () => {
    const r = await run({ head: { "src/app.ts": "x\n" }, failing: `GET /repos/${REPO}/issues/1/events` });
    expect(r.outcome.outcome).toBe("error");
    expect(r.final!.body).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(r.logs).toContain("guardrails: #1: error (HTTP 500)");
  });

  it("a head that moves while the run reads labels fails this head's check (the new head gets its own run)", async () => {
    const r = await run({ head: { "src/app.ts": "x\n" }, movedTo: "e".repeat(40) });
    expect(r.outcome.code).toBe("head-moved");
    expect(r.final!.body.conclusion).toBe("failure");
  });
});

describe("guardrailsStep: approved:* labels", () => {
  const sample = { "lock.sample": "v2\n" };

  it("an owner's label applied after the push clears its own guardrail on this head", async () => {
    const r = await run({ head: sample, labels: ["approved:sample"], events: [labeled("approved:sample", LATER)] });
    expect(r.final!.body.conclusion).toBe("success");
    expect(r.final!.body.output.summary).toContain("- `sample-change` (guardrail): cleared by `approved:sample` on this head.");
  });

  it("is bound to the head: a label from before the latest push is stale", async () => {
    const r = await run({ head: sample, labels: ["approved:sample"], events: [labeled("approved:sample", EARLIER)] });
    expect(r.final!.body.conclusion).toBe("failure");
    expect(r.final!.body.output.summary).toContain("the label was applied before the latest push");
  });

  it("a label in the same second as the push doesn't count (GitHub's timestamps are whole seconds)", async () => {
    const r = await run({ head: sample, labels: ["approved:sample"], events: [labeled("approved:sample", PUSHED)] });
    expect(r.final!.body.conclusion).toBe("failure");
  });

  it("without GitHub's push record for this head nothing clears", async () => {
    for (const activity of ["error", [], [{ after: "f".repeat(40), ref: "refs/heads/factory/issue-1", timestamp: PUSHED, activity_type: "push" }]] as const) {
      const r = await run({ head: sample, labels: ["approved:sample"], events: [labeled("approved:sample", LATER)], activity: activity as Scenario["activity"] });
      expect(r.final!.body.conclusion).toBe("failure");
      expect(r.final!.body.output.summary).toContain("could not be read completely");
      repo!.cleanup();
    }
  });

  it("only an owner's label counts: not a stranger's, not a bot's, not one made through an App", async () => {
    const cases = [
      labeled("approved:sample", LATER, STRANGER),
      labeled("approved:sample", LATER, FACTORY_BOT),
      labeled("approved:sample", LATER, { ...FACTORY_BOT, id: OWNER_ID }),
      labeled("approved:sample", LATER, OWNER, { slug: "globalhost-owner", id: 1 }),
      { ...labeled("approved:sample", LATER), performed_via_github_app: undefined },
      labeled("approved:sample", LATER, null),
    ];
    for (const ev of cases) {
      const r = await run({ head: sample, labels: ["approved:sample"], events: [ev] });
      expect(r.final!.body.conclusion).toBe("failure");
      expect(r.final!.body.output.summary).toContain("not applied by an owner directly");
      repo!.cleanup();
    }
  });

  it("a removal voids it, and so does a label that is no longer on the PR", async () => {
    const removed = await run({ head: sample, labels: ["approved:sample"], events: [labeled("approved:sample", LATER), unlabeled("approved:sample", "2026-12-03T11:30:00Z")] });
    expect(removed.final!.body.output.summary).toContain("the label was removed");
    repo!.cleanup();
    const absent = await run({ head: sample, labels: [], events: [labeled("approved:sample", LATER)] });
    expect(absent.final!.body.output.summary).toContain("the label is not on the PR");
  });

  it("an incomplete label history (a page limit) clears nothing", async () => {
    const r = await run({ head: sample, labels: ["approved:sample"], eventPages: 5 });
    expect(r.final!.body.conclusion).toBe("failure");
    expect(r.final!.body.output.summary).toContain("could not be read completely");
  });

  it("a label clears only its own guardrail", async () => {
    const r = await run({ head: { ...sample, "proxy.ts": "y\n" }, labels: ["approved:sample"], events: [labeled("approved:sample", LATER)] });
    expect(r.final!.body.conclusion).toBe("failure");
    expect(r.final!.body.output.summary).toContain("**needs `approved:load-bearing` from an owner on this head**");
  });

  it("never clears instruction-surface, prod-credential, release-set or immutable, whatever labels an owner adds", async () => {
    const labels = ["approved:instruction-surface", "approved:prod-credential", "approved:release-set", "approved:immutable", "approved:sample", "approved:load-bearing"];
    const r = await run({
      head: { "CLAUDE.md": "x\n", ".github/w.yml": "x\n", "deploy/a.sh": "x\n", "secrets/k": "x\n", ...sample, "proxy.ts": "y\n" },
      labels,
      events: labels.map((l) => labeled(l, LATER)),
    });
    expect(r.final!.body.conclusion).toBe("failure");
    const summary = r.final!.body.output.summary;
    for (const id of ["instruction-surface", "prod-credential", "release-set", "immutable"]) {
      expect(summary).toContain(`- \`${id}\` (${id}): **needs the owner's ship**`);
    }
    expect(summary).toContain("cleared by `approved:sample`");
    expect(summary).toContain("cleared by `approved:load-bearing`");
  });
});

describe("labelEvents", () => {
  const sha = "a".repeat(40);
  it("binds an event to the head only after its push, and drops the actor of anything made through an App", () => {
    const events = labelEvents(
      [
        labeled("approved:x", LATER),
        labeled("approved:x", EARLIER),
        labeled("approved:x", LATER, OWNER, { id: 3 }),
        { event: "commented", actor: OWNER, created_at: LATER },
        unlabeled("approved:x", LATER),
      ] as Parameters<typeof labelEvents>[0],
      sha,
      PUSHED,
    );
    expect(events).toEqual([
      { action: "labeled", label: "approved:x", actor: { id: OWNER_ID, type: "User", login: "anlinguist" }, at: LATER, headSha: sha },
      { action: "labeled", label: "approved:x", actor: { id: OWNER_ID, type: "User", login: "anlinguist" }, at: EARLIER, headSha: null },
      { action: "labeled", label: "approved:x", actor: null, at: LATER, headSha: sha },
      { action: "unlabeled", label: "approved:x", actor: { id: OWNER_ID, type: "User", login: "anlinguist" }, at: LATER, headSha: sha },
    ]);
    expect(labelEvents([labeled("approved:x", LATER)] as Parameters<typeof labelEvents>[0], sha, null)[0]!.headSha).toBeNull();
  });
});

describe("renderGuardrailCheck", () => {
  it("stays under GitHub's summary limit with a note when there's too much to show", () => {
    const long = "p".repeat(300);
    const entries = Array.from({ length: 300 }, (_, i) => ({
      id: `check-${i}`,
      class: "guardrail" as const,
      verdict: "fail" as const,
      reason: "guardrail failed to run",
      paths: Array.from({ length: 50 }, () => long),
      pathsOmitted: 10,
      subjects: [],
      subjectsOmitted: 0,
      approvalLabel: null,
      approval: null,
    }));
    const report: GuardrailReport = { verdict: "fail", entries };
    const r = renderGuardrailCheck(report, "a".repeat(40));
    expect(r.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    expect(r.summary).toMatch(/more lines cut to fit GitHub's limit/);
    expect(r.title).toBe("300 guardrails failed");
    expect(r.conclusion).toBe("failure");
  });
});
