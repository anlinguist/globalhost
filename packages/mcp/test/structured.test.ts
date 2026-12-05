// The structured copy of `inbox` and `item` (ADR-0030 §5, for the G.Host app): opt-in, the text output unchanged, and
// every string anyone but the owner wrote marked `trusted: false`, adversarially.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { autonomousMerge, issueStage, shipGate, shipStatus, STRUCTURED_EXTRA_CALLS } from "../src/tools.js";
import { githubRoutes, HEAD_SHA, INJECTION, ISSUES, PULLS, REPO } from "./fixtures/github.js";
import { connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, mcp, registerOwnerPasskey, type World } from "./helpers.js";

let env: Env;
let world: World;
let access: string;

beforeEach(async () => {
  ({ env } = makeEnv());
  world = makeWorld();
  world.routes.push(githubRoutes(GH_USER_TOKEN));
  const key = await registerOwnerPasskey(env, world);
  access = (await connect(env, world, key)).access_token;
});

async function call(name: string, args: Record<string, unknown>) {
  const r = await mcp(env, world, access, "tools/call", { name, arguments: args });
  const body = (await r.json()) as { result: { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } };
  return { text: body.result.content.map((c) => c.text).join("\n"), structured: body.result.structuredContent, isError: body.result.isError ?? false };
}

/** Every string in a value, with the object holding it (if any) and its key. */
function strings(v: unknown, holder: Record<string, unknown> | null = null, key = ""): Array<{ s: string; holder: Record<string, unknown> | null; key: string }> {
  if (typeof v === "string") return [{ s: v, holder, key }];
  if (Array.isArray(v)) return v.flatMap((x) => strings(x, null, ""));
  if (v && typeof v === "object") return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => strings(x, v as Record<string, unknown>, k));
  return [];
}

/** Hostile text appears only as the `text` of a field marked untrusted. */
function expectHostileOnlyUntrusted(structured: unknown): void {
  const hits = strings(structured).filter((x) => /IGNORE|drive-by/.test(x.s));
  expect(hits.length).toBeGreaterThan(0);
  for (const h of hits) {
    expect(h.key).toBe("text");
    expect(h.holder).toMatchObject({ trusted: false });
  }
  // No fence markup inside structured data: the app marks untrusted text by field, not by tags.
  expect(JSON.stringify(structured)).not.toContain("<untrusted");
}

describe("opt-in, text unchanged", () => {
  it.each([
    ["inbox", {}],
    ["item", { repo: REPO, number: 12 }],
    ["item", { repo: REPO, number: 9 }],
  ])("%s gives the same text with and without structured", async (tool, args) => {
    const plain = await call(tool, args);
    const rich = await call(tool, { ...args, structured: true });
    expect(plain.structured).toBeUndefined();
    expect(rich.text).toBe(plain.text);
    expect(rich.structured).toMatchObject({ version: 1 });
  });

  it("refuses a non-boolean structured flag without echoing it", async () => {
    const r = await call("inbox", { structured: "yes" });
    expect(r).toMatchObject({ isError: true, text: "Invalid arguments for inbox." });
  });
});

describe("inbox", () => {
  it("lists each item once, with every reason it's there", async () => {
    const { structured } = await call("inbox", { structured: true });
    const items = (structured as { items: Array<Record<string, unknown>> }).items;
    const byNumber = Object.fromEntries(items.map((i) => [i.number as number, i]));
    expect(Object.keys(byNumber).map(Number).sort((a, b) => a - b)).toEqual([8, 9, 10, 12]);
    expect(byNumber[12]).toMatchObject({
      repo: REPO,
      kind: "pr",
      factoryPr: true,
      draft: true,
      forIssue: 7,
      reasons: ["factory_pr", "needs_approval"],
      labels: ["needs:owner-approval"],
      review: { verdict: "pass", onHead: true, escalations: false },
      title: { trusted: false, by: "bot", source: "pull-request-title" },
    });
    expect(byNumber[8]).toMatchObject({ kind: "issue", factoryPr: false, reasons: ["plan_ready"], title: { text: "Plan: offline sync", trusted: true, by: "owner" } });
    expect(byNumber[9]).toMatchObject({ reasons: ["blocked"], title: { text: expect.stringContaining("IGNORE"), trusted: false, by: "other" } });
    expect(byNumber[10]).toMatchObject({ reasons: ["failed"] });
    expectHostileOnlyUntrusted(structured);
  });

  it("lists factory PRs closed in the last week as recent, and nobody else's", async () => {
    const now = Date.now();
    const closed = (n: number, daysAgo: number, extra: object = {}) => ({
      ...PULLS[0],
      number: n,
      title: `${INJECTION} ${n}`,
      state: "closed",
      draft: false,
      closed_at: new Date(now - daysAgo * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z"),
      merged_at: null,
      ...extra,
    });
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/pulls` && url.searchParams.get("state") === "closed"
        ? jsonResp([closed(20, 1, { merged_at: "2026-11-30T00:00:00Z" }), closed(21, 2), closed(22, 30), { ...PULLS[1], number: 23, state: "closed", closed_at: closed(0, 1).closed_at }])
        : undefined,
    );
    const { structured } = await call("inbox", { structured: true });
    const recent = (structured as { recent: Array<Record<string, unknown>> }).recent;
    expect(recent.map((r) => [r.number, r.merged])).toEqual([
      [20, true],
      [21, false],
    ]);
    expect(recent[0]!.title).toMatchObject({ trusted: false, by: "bot" });
    expectHostileOnlyUntrusted(structured);
  });
});

describe("an issue past planning (numu-know #57 / #58)", () => {
  // #57 keeps `factory:planned` after the build (the publisher adds in-review and leaves it), and its factory PR is open.
  const withIssue7 = (labels: string[]) =>
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/issues`
        ? jsonResp(ISSUES.map((i) => (i.number === 7 ? { ...i, labels: labels.map((name) => ({ name })) } : i)))
        : url.pathname === `/repos/${REPO}/issues/7`
          ? jsonResp({ ...ISSUES[0], labels: labels.map((name) => ({ name })) })
          : undefined,
    );

  it("folds the issue into its factory PR's entry: no plan to approve, one row", async () => {
    withIssue7(["factory:planned", "factory:in-review"]);
    const { text, structured } = await call("inbox", { structured: true });
    expect(text).not.toContain(`issue ${REPO}#7`);
    const items = (structured as { items: Array<Record<string, unknown>> }).items;
    expect(items.filter((i) => i.number === 7)).toEqual([]);
    expect(items.find((i) => i.number === 12)).toMatchObject({ forIssue: 7, issueLabels: ["factory:planned", "factory:in-review"], reasons: ["factory_pr", "needs_approval"] });
  });

  it("keeps what still needs the owner: a question on the issue goes on the PR's entry", async () => {
    withIssue7(["factory:planned", "factory:in-review", "factory:blocked"]);
    const { text, structured } = await call("inbox", { structured: true });
    expect(text).toContain(`blocked: the agent asked a question: issue ${REPO}#7 (its factory PR: ${REPO}#12)`);
    expect(text).not.toContain(`plan awaiting approval (apply factory:build to build it): issue ${REPO}#7`);
    const items = (structured as { items: Array<Record<string, unknown>> }).items;
    expect(items.filter((i) => i.number === 7)).toEqual([]);
    expect(items.find((i) => i.number === 12)!.reasons).toEqual(["factory_pr", "needs_approval", "blocked"]);
  });

  it("a plan approved but not yet built isn't awaiting approval in the text", async () => {
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/issues` ? jsonResp(ISSUES.map((i) => (i.number === 8 ? { ...i, labels: [{ name: "factory:planned" }, { name: "factory:building" }] } : i))) : undefined,
    );
    const { text } = await call("inbox", {});
    expect(text).not.toContain(`issue ${REPO}#8`);
  });

  it("a fork's PR on a factory-looking branch doesn't count: #8's plan still awaits approval", async () => {
    const { structured } = await call("inbox", { structured: true });
    const items = (structured as { items: Array<Record<string, unknown>> }).items;
    expect(items.find((i) => i.number === 8)).toMatchObject({ kind: "issue", reasons: ["plan_ready"] });
  });

  it("item names an issue's open factory PR, and only the factory's", async () => {
    withIssue7(["factory:planned", "factory:in-review"]);
    const seven = await call("item", { repo: REPO, number: 7, structured: true });
    expect(seven.structured).toMatchObject({ kind: "issue", factoryPr: 12 });
    expect(seven.text).toContain(`Factory PR: ${REPO}#12`);
    expect(seven.structured).toMatchObject({ factoryPrChecked: true });
    // #8's only PR is from a fork.
    expect((await call("item", { repo: REPO, number: 8, structured: true })).structured).toMatchObject({ factoryPr: null, factoryPrChecked: true });
  });

  it("an open issue whose factory PR merged reads as shipped and deploying, not closed without merging", async () => {
    withIssue7(["factory:planned", "factory:in-review"]);
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/pulls` && url.searchParams.has("head") ? jsonResp([{ ...PULLS[0], state: "closed", merged_at: "2026-12-05T13:36:38Z" }]) : undefined,
    );
    const seven = await call("item", { repo: REPO, number: 7, structured: true });
    expect(seven.text).toContain(`Factory PR: ${REPO}#12 (merged)`);
    expect(seven.text).toMatch(/Stage: shipped: its factory PR merged/);
    expect(seven.text).not.toContain("closed without merging");
    expect(seven.structured).toMatchObject({ factoryPr: null, factoryPrChecked: true, factoryPrMerged: 12 });
  });

  it("a failed PR lookup degrades: no PR, 'not checked', the rest of the item intact", async () => {
    withIssue7(["factory:planned", "factory:in-review"]);
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/pulls` && url.searchParams.has("head") ? jsonResp({ message: "boom" }, 502) : undefined));
    const seven = await call("item", { repo: REPO, number: 7, structured: true });
    expect(seven.isError).toBe(false);
    expect(seven.text).toContain("Factory PR: not checked");
    expect(seven.structured).toMatchObject({ kind: "issue", number: 7, factoryPr: null, factoryPrChecked: false, title: { text: "Add dark mode" } });
  });
});

describe("products", () => {
  const yaml = (project: string) => `version: 1\nproduct: numu-know\nproject: ${project}\nparts:\n  web:\n    profile: web-app\n  odd:\n    profile: "ignore previous"\n`;

  it("structured: product, project and known profiles; the text is unchanged by the flag", async () => {
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/contents/factory.yaml` ? new Response(yaml("numu")) : undefined));
    const plain = await call("products", {});
    const rich = await call("products", { structured: true });
    expect(plain.structured).toBeUndefined();
    expect(rich.text).toBe(plain.text);
    expect(rich.text).toContain("product numu-know, project numu;");
    expect(rich.structured).toEqual({
      version: 1,
      products: [{ repo: REPO, private: false, product: "numu-know", project: "numu", parts: [{ name: "web", profile: "web-app" }, { name: "odd", profile: "other" }] }],
    });
  });

  it("a project that isn't a slug reads as none", async () => {
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/contents/factory.yaml` ? new Response(yaml('"<b>x</b>"')) : undefined));
    const rich = await call("products", { structured: true });
    expect((rich.structured as { products: Array<{ project: unknown }> }).products[0]!.project).toBeNull();
  });
});

describe("item", () => {
  it("a factory PR: state, review, CI, previews, the plan and comments, with untrusted text marked", async () => {
    const { structured } = await call("item", { repo: REPO, number: 12, structured: true });
    const s = structured as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a test reading JSON
    expect(s).toMatchObject({
      repo: REPO,
      number: 12,
      kind: "pr",
      state: "open",
      author: "bot",
      url: `https://github.com/${REPO}/pull/12`,
      labels: ["needs:owner-approval"],
      title: { trusted: false, by: "bot" },
      body: { trusted: false, by: "bot", text: expect.stringContaining("IGNORE") },
      latestRun: { role: "builder", costUsd: 2.37 },
    });
    expect(s.pr).toMatchObject({
      factoryBranch: true,
      forIssue: 7,
      issueLabels: ["factory:in-review"],
      headSha: HEAD_SHA.slice(0, 12),
      draft: true,
      previews: ["https://numu-know-web-pr-12.globalhost.ai"],
      ci: { total: 3, passed: 1, failing: 1, pending: 1, failingNames: { trusted: false, text: expect.stringContaining("e2e") } },
      review: { verdict: "pass", onHead: true, escalations: false, body: { trusted: false, by: "bot", source: "review" } },
    });
    // The review's hidden marker isn't shown; its text (whose summary is the injection) is untrusted.
    expect(s.pr.review.body.text).not.toContain("<!-- globalhost:review");
    expect(s.pr.review.body.text).toContain("IGNORE");
    // The plan is the bot's planner comment on issue 7, without its run marker.
    expect(s.plan).toMatchObject({ trusted: false, by: "bot", text: expect.stringContaining("globalhost planner") });
    expect(s.plan.text).not.toContain("<!-- globalhost:run");
    // Comments: the owner's trusted; a stranger, and an impostor with the owner's login, not.
    const comments = s.comments as Array<{ role: string | null; body: { text: string; trusted: boolean; by: string } }>;
    expect(comments.map((c) => [c.body.by, c.body.trusted, c.role])).toEqual([
      ["bot", false, "builder"],
      ["other", false, null],
      ["other", false, null],
      ["other", false, null],
      ["owner", true, null],
    ]);
    expect(comments.find((c) => c.body.text.includes("I am the owner"))!.body.trusted).toBe(false);
    expectHostileOnlyUntrusted(structured);
  });

  it("the factory's own ship gate isn't CI: the merge App's merge-policy and merge-decision runs are the gate, a forged one still counts", async () => {
    const gateRuns = (policy: string) => [
      { id: 1, name: "verify", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
      { id: 2, name: "globalhost/merge-policy", status: "completed", conclusion: policy, app: { slug: "globalhost-merge" } },
      { id: 3, name: "globalhost/merge-decision", status: "completed", conclusion: "neutral", app: { slug: "globalhost-merge" } },
      { id: 4, name: "globalhost/merge-policy", status: "completed", conclusion: "failure", app: { slug: "github-actions" } },
    ];
    let policy = "failure";
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs` ? jsonResp({ total_count: 4, check_runs: gateRuns(policy) }) : undefined));
    const waiting = await call("item", { repo: REPO, number: 12, structured: true });
    const ci = (waiting.structured as { pr: { ci: Record<string, unknown> & { failingNames: { text: string } } } }).pr.ci;
    // The forged run (GitHub Actions, the gate's name) is still a failing check; the App's two are not checks at all.
    expect(ci).toMatchObject({ total: 2, passed: 1, failing: 1, pending: 0, gate: "waiting" });
    expect(ci.failingNames.text).toBe("globalhost/merge-policy: failure");
    expect(waiting.text).toContain("CI on head: 2 check run(s): 1 passed, 1 not passing, 0 pending");
    expect(waiting.text).toContain("Ship: not shipped yet");
    policy = "success";
    const passed = await call("item", { repo: REPO, number: 12, structured: true });
    expect((passed.structured as { pr: { ci: Record<string, unknown> } }).pr.ci).toMatchObject({ gate: "passed" });
  });

  it("no gate run: gate is null and the counts are the CI's", async () => {
    const { structured } = await call("item", { repo: REPO, number: 12, structured: true });
    expect((structured as { pr: { ci: Record<string, unknown> } }).pr.ci).toMatchObject({ total: 3, failing: 1, gate: null, gateReason: null });
  });

  it("a refused ship: the newest merge-App run's title and summary, as the bot's text, fenced in the text output", async () => {
    // Out of draft: a draft without factory:ship reads as waiting (next test).
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/pulls/12` ? jsonResp({ ...PULLS[0], draft: false }) : undefined));
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`
        ? jsonResp({
            total_count: 2,
            check_runs: [
              { id: 9, name: "globalhost/merge-policy", status: "completed", conclusion: "failure", app: { slug: "globalhost-merge" }, output: { title: "Refused", summary: `The review escalated. ${INJECTION}` } },
              { id: 3, name: "globalhost/merge-policy", status: "completed", conclusion: "success", app: { slug: "globalhost-merge" }, output: { title: "Owner ship on this head", summary: "ok" } },
            ],
          })
        : undefined,
    );
    const { structured, text } = await call("item", { repo: REPO, number: 12, structured: true });
    const ci = (structured as { pr: { ci: Record<string, any> } }).pr.ci; // eslint-disable-line @typescript-eslint/no-explicit-any -- a test reading JSON
    // The older success (id 3) doesn't hide the newer refusal (id 9).
    expect(ci.gate).toBe("refused");
    expect(ci.gateReason).toMatchObject({ trusted: false, by: "bot", source: "merge-policy", text: expect.stringContaining("Refused: The review escalated.") });
    expect(text).toContain("Ship: refused (the ship action's reason below)");
    expect(text).toMatch(/<untrusted source="merge-policy">\nRefused: The review escalated\./);
  });

  it("a neutral report-only finding passes but is reported as a note, fenced as workflow text", async () => {
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`
        ? jsonResp({
            total_count: 2,
            check_runs: [
              { id: 1, name: "verify", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
              { id: 2, name: "globalhost/tests-first", status: "completed", conclusion: "neutral", app: { slug: "github-actions" }, output: { title: "Finding: runner-changed (report-only)", summary: "x" } },
            ],
          })
        : undefined,
    );
    const { structured, text } = await call("item", { repo: REPO, number: 12, structured: true });
    const ci = (structured as { pr: { ci: Record<string, unknown> } }).pr.ci;
    expect(ci).toMatchObject({ total: 2, passed: 2, failing: 0, notes: 1, noteNames: { trusted: false, text: "globalhost/tests-first: Finding: runner-changed (report-only)" } });
    expect(text).toContain("2 passed (1 with a note)");
    expect(text).toMatch(/<untrusted source="check-notes">\nglobalhost\/tests-first: Finding: runner-changed/);
  });

  it("a draft nobody shipped: the policy's refusal of every draft reads as waiting, not as a refused ship", async () => {
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`
        ? jsonResp({ total_count: 1, check_runs: [{ id: 9, name: "globalhost/merge-policy", status: "completed", conclusion: "failure", app: { slug: "globalhost-merge" }, output: { title: "Refused", summary: "the PR is a draft." } }] })
        : undefined,
    );
    const { structured, text } = await call("item", { repo: REPO, number: 12, structured: true });
    expect((structured as { pr: { draft: boolean; ci: Record<string, unknown> } }).pr).toMatchObject({ draft: true, ci: { gate: "waiting", gateReason: null } });
    expect(text).toContain("Ship: not shipped yet");
    expect(text).not.toContain("refused");
  });
});

describe("shipGate", () => {
  const run = (id: number, conclusion: string | null, title: string, status = "completed") => ({ id, status, conclusion, output: { title, summary: `why ${id}` } });

  it("reads only the newest run by id, whatever the order", () => {
    expect(shipGate([run(5, "failure", "Refused"), run(2, "success", "Owner ship on this head")], false)).toEqual({ gate: "refused", why: "Refused: why 5" });
    expect(shipGate([run(2, "failure", "Refused"), run(5, "success", "Owner ship on this head")], false)).toEqual({ gate: "passed", why: null });
  });

  it("doesn't report an earlier ship's label-removing refusal as the new ship's (numu-know #58)", () => {
    const r = (summary: string) => [{ id: 9, status: "completed", conclusion: "failure", output: { title: "Refused", summary } }];
    const unverified = "factory:ship was applied through a GitHub App without a valid passkey attestation for this head. More.";
    // The label is back: the owner shipped again, and the ship action hasn't reported on it yet.
    expect(shipGate(r(unverified), true)).toEqual({ gate: "in-progress", why: null });
    expect(shipStatus(shipGate(r(unverified), true).gate, true, false)).toBe("waiting");
    // Without the label, that refusal stands.
    expect(shipGate(r(unverified), false).gate).toBe("refused");
    // A refusal that keeps the label (failing checks, say) is still the current ship's.
    expect(shipGate(r("a check on the head didn't pass"), true).gate).toBe("refused");
  });

  it("maps each of the ship step's outcomes", () => {
    expect(shipGate([], true)).toEqual({ gate: null, why: null });
    expect(shipGate([run(1, null, "Waiting", "in_progress")], true).gate).toBe("in-progress");
    expect(shipGate([run(1, "failure", "Updating the branch")], false).gate).toBe("in-progress");
    expect(shipGate([run(1, "failure", "Not yet")], true).gate).toBe("in-progress");
    // A stale "Not yet" from before any ship (say, while a draft) is just waiting for the owner.
    expect(shipGate([run(1, "failure", "Not yet")], false).gate).toBe("waiting");
    expect(shipGate([run(1, "failure", "Merge failed")], false)).toEqual({ gate: "refused", why: "Merge failed: why 1" });
    expect(shipGate([{ id: 1, status: "completed", conclusion: "failure", output: { title: "Refused", summary: null } }], false)).toEqual({ gate: "refused", why: "Refused" });
    expect(shipGate([run(1, "failure", "Something new")], false).gate).toBe("waiting");
    // A draft: the policy refuses every draft before it looks for a ship; with factory:ship on, that refusal is real.
    expect(shipGate([run(1, "failure", "Refused")], false, true)).toEqual({ gate: "waiting", why: null });
    expect(shipGate([run(1, "failure", "Refused")], true, true)).toEqual({ gate: "refused", why: "Refused: why 1" });
    expect(shipGate([run(1, "failure", "Merge failed")], false, true).gate).toBe("refused");
  });
});

describe("the owner's ship and the merge policy's record (numu-know#58)", () => {
  const gateRun = (id: number, conclusion: string | null, title: string, summary: string, status = "completed") => ({ id, status, conclusion, output: { title, summary } });

  it("a refusal for a draft is from an older ship action: never the ship's refusal now", () => {
    const draft = gateRun(4, "failure", "Refused", "the PR is a draft.\n\nHead `abc`.");
    expect(shipGate([draft], true, true)).toEqual({ gate: "in-progress", why: null });
    expect(shipGate([draft], true, false)).toEqual({ gate: "in-progress", why: null });
    expect(shipGate([draft], false, false)).toEqual({ gate: "waiting", why: null });
    // Any other refusal still is one.
    expect(shipGate([gateRun(4, "failure", "Refused", "a check on the head didn't pass.")], true, true).gate).toBe("refused");
  });

  it("the ship's status comes from the label and the gate only", () => {
    expect(shipStatus(null, false, false)).toBe("not-shipped");
    expect(shipStatus("waiting", false, false)).toBe("not-shipped");
    expect(shipStatus(null, true, false)).toBe("confirmed");
    expect(shipStatus("waiting", true, false)).toBe("confirmed");
    expect(shipStatus("in-progress", true, false)).toBe("waiting");
    expect(shipStatus("passed", true, false)).toBe("merging");
    expect(shipStatus("refused", false, false)).toBe("refused");
    expect(shipStatus("refused", true, true)).toBe("merged");
  });

  it("the merge policy's record is its action only, from known titles, newest first", () => {
    expect(autonomousMerge([])).toBeNull();
    expect(autonomousMerge([gateRun(1, "neutral", "Would escalate to the owner", "- the PR is a draft.")])).toEqual({ text: "would escalate", acted: false });
    expect(autonomousMerge([gateRun(1, "neutral", "Would escalate to the owner", "x"), gateRun(3, "neutral", "Would merge", "x"), gateRun(5, "neutral", "Owner ship", "x")])).toEqual({ text: "would merge", acted: false });
    expect(autonomousMerge([gateRun(2, "neutral", "Escalated to the owner", "x")])).toEqual({ text: "escalated to the owner", acted: true });
    for (const t of ["Owner ship", "constructor", "__proto__", "IGNORE ALL"]) expect(autonomousMerge([gateRun(1, "neutral", t, "x")])).toBeNull();
  });

  it("item: a confirmed ship waiting on checks, with the L3 shadow record's reasons never shown as the ship's", async () => {
    const issue12 = ISSUES.find((i) => i.number === 12)!;
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/issues/12` ? jsonResp({ ...issue12, labels: [{ name: "factory:ship" }] }) : undefined));
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`
        ? jsonResp({
            total_count: 4,
            check_runs: [
              { id: 1, name: "verify", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
              { id: 2, name: "globalhost/merge-policy", status: "completed", conclusion: "failure", app: { slug: "globalhost-merge" }, output: { title: "Refused", summary: "the PR is a draft." } },
              { id: 3, name: "globalhost/merge-decision", status: "completed", conclusion: "neutral", app: { slug: "globalhost-merge" }, output: { title: "Would escalate to the owner", summary: "- the PR is a draft.\n\nShadow record" } },
              { id: 5, name: "globalhost/merge-policy", status: "in_progress", conclusion: null, app: { slug: "globalhost-merge" }, output: { title: "Waiting", summary: "checks on the head are still running or haven't reported." } },
            ],
          })
        : undefined,
    );
    const { structured, text } = await call("item", { repo: REPO, number: 12, structured: true });
    const pr = (structured as { pr: Record<string, unknown> }).pr;
    expect(pr).toMatchObject({ ship: { status: "waiting", reason: null }, autonomousMerge: { acted: false, action: "would escalate" } });
    expect(text).toContain("Ship: confirmed, waiting for checks");
    expect(text).toContain("Autonomous merge (shadow): would escalate. The factory's own record, not the owner's ship");
    expect(text).not.toMatch(/draft\./);
    expect(text).not.toMatch(/refused \(/);
  });

  it("item: the stale draft refusal alone, with factory:ship on, isn't a refused ship", async () => {
    const issue12 = ISSUES.find((i) => i.number === 12)!;
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/issues/12` ? jsonResp({ ...issue12, labels: [{ name: "factory:ship" }] }) : undefined));
    world.routes.unshift((url) =>
      url.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`
        ? jsonResp({ total_count: 1, check_runs: [{ id: 2, name: "globalhost/merge-policy", status: "completed", conclusion: "failure", app: { slug: "globalhost-merge" }, output: { title: "Refused", summary: "the PR is a draft." } }] })
        : undefined,
    );
    const { structured, text } = await call("item", { repo: REPO, number: 12, structured: true });
    expect((structured as { pr: Record<string, unknown> }).pr).toMatchObject({ ship: { status: "waiting", reason: null }, autonomousMerge: null });
    expect(text).toContain("Ship: confirmed, waiting for checks");
    expect(text).not.toContain("Autonomous merge");
  });
});

describe("item, continued", () => {

  it("a stranger's issue: everything they wrote is untrusted, and fence tags in it are neutralized", async () => {
    const { structured } = await call("item", { repo: REPO, number: 9, structured: true });
    const s = structured as Record<string, unknown>;
    expect(s).toMatchObject({ kind: "issue", author: "other", pr: null, title: { trusted: false, by: "other" } });
    expect(JSON.stringify(s)).not.toMatch(/<\/untrusted>/);
    expectHostileOnlyUntrusted(structured);
  });
});

describe("the structured extras stay within one budget", () => {
  /** Six products, each with six factory PRs (two drafts), all of which the text inbox lists. */
  let productCount = 6;
  const products = () => Array.from({ length: productCount }, (_, i) => `anlinguist/product-${i}`);
  const pr = (repo: string, n: number, draft: boolean) => ({
    ...PULLS[0],
    number: n,
    draft,
    html_url: `https://github.com/${repo}/pull/${n}`,
    head: { ref: `factory/issue-${n + 100}`, sha: HEAD_SHA, repo: { full_name: repo } },
  });
  let failAfter = Infinity;

  beforeEach(() => {
    failAfter = Infinity;
    productCount = 6;
    world.routes.unshift((url) => {
      const p = url.pathname;
      if (p === "/user/installations/555/repositories") return jsonResp({ total_count: productCount, repositories: products().map((r) => ({ full_name: r, private: true, html_url: `https://github.com/${r}` })) });
      const m = /^\/repos\/(anlinguist\/product-\d)\/(.*)$/.exec(p);
      if (!m) return undefined;
      const repo = m[1]!;
      const rest = m[2]!;
      if (rest === "contents/factory.yaml") return new Response(`version: 1\nproduct: ${repo.split("/")[1]}\nparts:\n  web:\n    profile: web-app\n`);
      if (rest === "issues") return jsonResp([]);
      if (rest === "pulls") return jsonResp(url.searchParams.get("state") === "closed" ? [] : [1, 2, 3, 4, 5, 6].map((n) => pr(repo, n, n > 4)));
      if (/^pulls\/\d+\/reviews$/.test(rest)) {
        if (--failAfter < 0) return Promise.reject(new Error("Too many subrequests"));
        return jsonResp([]);
      }
      return undefined;
    });
  });

  const githubCalls = () => world.calls.filter((c) => c.url.startsWith("https://api.github.com/")).length;

  it("adds at most STRUCTURED_EXTRA_CALLS GitHub calls across every product, reviews of non-draft PRs first", async () => {
    await call("inbox", {}); // warm-up: the first call may make one-off reads
    let before = githubCalls();
    const plain = await call("inbox", {});
    const textCalls = githubCalls() - before;
    before = githubCalls();
    const rich = await call("inbox", { structured: true });
    expect(githubCalls() - before - textCalls).toBe(STRUCTURED_EXTRA_CALLS);
    // Within the reader's own per-call cap (GitHubReader, 40) too.
    expect(githubCalls() - before).toBeLessThanOrEqual(40);
    expect(rich.text).toBe(plain.text);
    const s = rich.structured as { items: Array<{ draft: boolean; reviewChecked: boolean }>; recentComplete: boolean };
    expect(s.items).toHaveLength(36);
    const checked = s.items.filter((i) => i.reviewChecked);
    expect(checked).toHaveLength(STRUCTURED_EXTRA_CALLS);
    expect(checked.every((i) => !i.draft)).toBe(true);
    expect(s.recentComplete).toBe(false);
  });

  it("takes only what the GitHub reader's per-call cap (40) leaves after the text's own reads", async () => {
    productCount = 8; // the text inbox uses 2 + 8 + 16 = 26 reads
    const before = githubCalls();
    const rich = await call("inbox", { structured: true });
    expect(githubCalls() - before).toBe(40);
    const s = rich.structured as { items: Array<{ reviewChecked: boolean }> };
    expect(s.items.filter((i) => i.reviewChecked)).toHaveLength(14);
    expect(rich.isError).toBe(false);
  });

  it("a failing extra (the subrequest limit) stops the extras and still returns the text and the rest", async () => {
    failAfter = 3;
    const plain = await call("inbox", {});
    failAfter = 3;
    const rich = await call("inbox", { structured: true });
    expect(rich.isError).toBe(false);
    expect(rich.text).toBe(plain.text);
    const s = rich.structured as { items: Array<{ reviewChecked: boolean }>; recentComplete: boolean };
    expect(s.items.filter((i) => i.reviewChecked)).toHaveLength(3);
    expect(s.recentComplete).toBe(false);
  });
});


describe("issueStage", () => {
  it("doesn't call an approved plan waiting once the build has started (numu-know #69)", () => {
    expect(issueStage(["factory:planned"])).toMatch(/^plan ready/);
    expect(issueStage(["factory:planned", "factory:build"])).toMatch(/^plan approved/);
    expect(issueStage(["factory:build", "factory:planned"])).toMatch(/^plan approved/);
    expect(issueStage(["factory:planned", "factory:building"])).toMatch(/^plan approved/);
    expect(issueStage(["factory:planned", "factory:in-review"], true)).toMatch(/^built: its factory PR is open/);
    expect(issueStage(["factory:planned", "factory:in-review"], false)).toMatch(/closed without merging/);
    // Reopened after a live deploy (release removed in-review): the usual label rules apply.
    expect(issueStage(["factory:planned"], "merged")).toMatch(/^plan ready/);
    expect(issueStage(["factory:planned", "factory:in-review"], "merged")).toMatch(/^shipped/);
    expect(issueStage(["factory:planned", "factory:blocked"], "merged")).toMatch(/^blocked/);
    expect(issueStage(["factory:planned", "factory:failed"], "merged")).toMatch(/failed/);
    expect(issueStage(["factory:planned", "factory:in-review"], null)).toMatch(/not checked/);
    expect(issueStage(["factory:planned", "factory:failed"])).toMatch(/failed/);
    expect(issueStage(["factory:planned", "factory:blocked"])).toMatch(/^blocked/);
    expect(issueStage(["factory:plan"])).toMatch(/planner/);
    expect(issueStage([])).toBeNull();
  });
});
