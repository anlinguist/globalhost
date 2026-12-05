// The ship action (P2-04): reads a PR fresh, applies the merge policy, posts globalhost/merge-policy, and merges
// only an owner's ship bound to the head. Adversarial cases first-class: every refusal must leave nothing merged.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_RP_ID, MAX_RUN_LOOKUPS, POLL_INTERVAL_MS, shipStep, type ShipDeps } from "../src/ship-step.js";
import {
  BOT,
  BROKER,
  HEAD,
  LABEL_AT,
  LABEL_S,
  OIDC_URL,
  OLD,
  OWNER,
  REPO,
  SoftPasskey,
  STRANGER,
  attestationComment,
  checkWrites,
  fakeGitHub,
  scenario,
  type Scenario,
} from "./ship-fixtures.js";

const passkey = new SoftPasskey();

function env(over: Record<string, string> = {}): Record<string, string> {
  return {
    GITHUB_REPOSITORY: REPO,
    GITHUB_REPOSITORY_ID: "338675328",
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runtime",
    GLOBALHOST_TOKEN_BROKER_URL: BROKER,
    GLOBALHOST_OWNER_IDS: String(OWNER.id),
    GLOBALHOST_SHIP_FACTORY_APP_SLUG: "globalhost-ai",
    GLOBALHOST_OWNER_PASSKEYS: JSON.stringify([passkey.config]),
    GLOBALHOST_SHIP_WAIT_MINUTES: "0",
    GLOBALHOST_SHIP_CI_CHECKS: "globalhost-ci",
    // Most cases here exercise direct labels; the default (on) is tested on its own below.
    GLOBALHOST_REQUIRE_ATTESTATION: "false",
    // The owner's ship on its own; the merge policy's own decision (default shadow) is merge-decision.test.ts.
    GLOBALHOST_MERGE_POLICY: "off",
    ...over,
  };
}

const run_ = (s: Scenario, over: Record<string, string> = {}) => run(s, over);

async function run(s: Scenario, over: Record<string, string> = {}, deps: Partial<ShipDeps> = {}) {
  const gh = fakeGitHub(s);
  const lines: string[] = [];
  const env0 = env(over);
  for (const [k, v] of Object.entries(over)) if (v === "<unset>") delete env0[k];
  const outcomes = await shipStep({ env: env0, log: (l) => lines.push(l), fetchImpl: gh.fetchImpl, sleep: async () => undefined, now: () => Date.parse(LABEL_AT) + 60_000, ...deps });
  const merges = gh.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/merge"));
  const removed = gh.calls.some((c) => c.method === "DELETE" && c.path.includes("/labels/"));
  return { outcomes, calls: gh.calls, lines, merges, removed, checks: checkWrites(gh.calls) };
}

/** A ship made through the MCP server: the label via the owner App, the attestation comment, and a clean verdict. */
async function viaMcp(over: Partial<Scenario> = {}, attestation?: Awaited<ReturnType<SoftPasskey["attest"]>>): Promise<Scenario> {
  const a = attestation ?? (await passkey.attest({}));
  return scenario({
    prEvents: [{ event: "labeled", actor: OWNER, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: { slug: "globalhost-owner" } }],
    comments: [attestationComment(a)],
    reviews: [{ user: BOT, body: `<!-- globalhost:review {"sha":"${HEAD}","run":"r1"} -->\n**globalhost review (shadow)** of \`${HEAD.slice(0, 12)}\`: **pass**\n` }],
    ...over,
  });
}

describe("ship: merging", () => {
  it("merges an owner's direct factory:ship on the head, pinned to the SHA, with the merge App's broker token", async () => {
    const r = await run(scenario());
    expect(r.outcomes).toEqual([{ pr: 12, sha: HEAD, action: "merged", code: "ok" }]);
    expect(r.merges).toHaveLength(1);
    expect(r.merges[0]!.body).toEqual({ sha: HEAD, merge_method: "merge" });
    expect(r.merges[0]!.auth).toBe("Bearer ghs_merge");
    expect(r.calls.find((c) => c.path === "broker")!.body).toEqual({ job: "merge" });
    expect(r.checks).toEqual([["completed", "success"]]);
    const created = r.calls.find((c) => c.method === "POST" && c.path.endsWith("/check-runs") && (c.body as { name: string }).name === "globalhost/merge-policy")!.body as { name: string; head_sha: string };
    // The ship record on the head, before the merge (ADR-0034 §7).
    expect(r.calls.find((c) => c.method === "POST" && (c.body as { external_id?: string }).external_id === `v1:ship:${HEAD}`)).toBeDefined();
    expect(created).toMatchObject({ name: "globalhost/merge-policy", head_sha: HEAD });
  });

  it("merges a ship confirmed with the owner's passkey through the MCP server", async () => {
    const r = await run(await viaMcp());
    expect(r.outcomes[0]).toMatchObject({ action: "merged" });
    expect(r.lines.join("\n")).toMatch(/passkey/);
  });

  it("does nothing at all without the broker URL (gated until the owner sets it up)", async () => {
    const r = await run(scenario(), { GLOBALHOST_TOKEN_BROKER_URL: "" });
    expect(r.outcomes).toEqual([]);
    expect(r.calls).toEqual([]);
    expect(r.lines).toEqual(["ship: not configured (GLOBALHOST_TOKEN_BROKER_URL is unset); nothing done"]);
  });

  it("waits for pending checks, then merges once they pass (polling, no fixed delay)", async () => {
    const s = scenario({ checkRuns: [{ id: 1, name: "globalhost-ci", status: "in_progress", conclusion: null, app: { slug: "github-actions" } }] });
    let clock = 0;
    const sleeps: number[] = [];
    const r = await run(s, { GLOBALHOST_SHIP_WAIT_MINUTES: "5" }, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        s.checkRuns = [{ id: 1, name: "globalhost-ci", status: "completed", conclusion: "success", app: { slug: "github-actions" } }];
      },
    });
    expect(sleeps).toEqual([POLL_INTERVAL_MS]);
    expect(r.checks).toEqual([["in_progress", null], ["completed", "success"]]);
    expect(r.merges).toHaveLength(1);
  });

  it("stops waiting at the limit and leaves a failing check, never one in progress, and merges nothing", async () => {
    const s = scenario({ checkRuns: [{ id: 1, name: "globalhost-ci", status: "queued", conclusion: null, app: { slug: "github-actions" } }] });
    const r = await run(s);
    expect(r.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
    expect(r.checks).toEqual([["completed", "failure"]]);
    expect(r.merges).toEqual([]);
  });

  describe("its own job on the head (numu-know#58)", () => {
    const RUN = "47447084207";
    const jobUrl = (run: string, repo = REPO) => `https://github.com/${repo}/actions/runs/${run}/job/145439194010`;
    const ci = { id: 1, name: "globalhost-ci", status: "completed", conclusion: "success", app: { slug: "github-actions" } };
    const ownJob = (url: string, over: Partial<{ status: string; conclusion: string | null; id: number }> = {}) => ({ id: 9, name: "merge", status: "in_progress", conclusion: null, app: { slug: "github-actions" }, details_url: url, ...over });

    it("doesn't wait on this run's own merge job: the owner's ship merges", async () => {
      const r = await run(scenario({ checkRuns: [ci, ownJob(jobUrl(RUN))] }), { GITHUB_RUN_ID: RUN, GITHUB_SERVER_URL: "https://github.com" });
      expect(r.outcomes).toEqual([{ pr: 12, sha: HEAD, action: "merged", code: "ok" }]);
      expect(r.merges).toHaveLength(1);
    });

    it("still waits on (or refuses for) a same-named job from another run, a look-alike URL, or without GITHUB_RUN_ID", async () => {
      for (const url of [jobUrl("47447084208"), jobUrl("4744708420"), jobUrl(RUN, "someone/else"), `https://evil.example/${REPO}/actions/runs/${RUN}/job/1`]) {
        const r = await run(scenario({ checkRuns: [ci, ownJob(url)] }), { GITHUB_RUN_ID: RUN });
        expect(r.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
        expect(r.merges).toEqual([]);
      }
      const failed = await run(scenario({ checkRuns: [ci, ownJob(jobUrl("47447084208"), { status: "completed", conclusion: "failure", id: 3 }), ownJob(jobUrl(RUN))] }), { GITHUB_RUN_ID: RUN });
      expect(failed.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
      expect(failed.merges).toEqual([]);
      const unset = await run(scenario({ checkRuns: [ci, ownJob(jobUrl(RUN))] }), { GITHUB_RUN_ID: "<unset>" });
      expect(unset.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
      const malformed = await run(scenario({ checkRuns: [ci, ownJob(jobUrl(RUN))] }), { GITHUB_RUN_ID: `${RUN}x` });
      expect(malformed.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
    });
  });

  describe("the ship workflow's earlier runs on the head (looked up with actions: read)", () => {
    const RUN = "47447084207";
    const OLD_RUN = "47400000001";
    const SHIP_PATH = ".github/workflows/globalhost-ship.yml";
    const WF = { GITHUB_RUN_ID: RUN, GITHUB_WORKFLOW_REF: `${REPO}/${SHIP_PATH}@refs/heads/main` };
    const ci = { id: 1, name: "globalhost-ci", status: "completed", conclusion: "success", app: { slug: "github-actions" } };
    const jobIn = (run: string, over: Partial<{ status: string; conclusion: string | null; id: number; name: string }> = {}) => ({
      id: 5, name: "merge", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, details_url: `https://github.com/${REPO}/actions/runs/${run}/job/77`, ...over,
    });
    const current = jobIn(RUN, { id: 9, status: "in_progress", conclusion: null });
    const wfRun = (over: Record<string, unknown> = {}) => ({ id: Number(OLD_RUN), path: SHIP_PATH, event: "pull_request_target", head_branch: "factory/issue-7", repository: { full_name: REPO }, pull_requests: [{ base: { ref: "main" } }], ...over });
    const lookups = (calls: Array<{ path: string }>) => calls.filter((c) => c.path.includes("/actions/runs/"));

    it("ignores an earlier ship run's failed or cancelled merge job (pull_request_target, or workflow_run on main), and merges", async () => {
      for (const [run, conclusion] of [[wfRun(), "failure"], [wfRun(), "cancelled"], [wfRun({ event: "workflow_run", head_branch: "main" }), "failure"]] as const) {
        const r = await run_(scenario({ checkRuns: [ci, jobIn(OLD_RUN, { conclusion }), current], workflowRuns: { [OLD_RUN]: run } }), WF);
        expect(r.outcomes).toEqual([{ pr: 12, sha: HEAD, action: "merged", code: "ok" }]);
        // The own run is the fast path: never looked up.
        expect(lookups(r.calls).map((c) => c.path)).toEqual([`/repos/${REPO}/actions/runs/${OLD_RUN}`]);
      }
    });

    it("still counts a failing merge job from a run that isn't the trusted ship workflow", async () => {
      const notTrusted = [
        // A PR that edits globalhost-ship.yml runs its own copy on pull_request: never trusted.
        wfRun({ event: "pull_request" }),
        wfRun({ event: "push" }),
        wfRun({ event: "workflow_dispatch" }),
        wfRun({ event: "workflow_run", head_branch: "factory/issue-7" }),
        // Another workflow with a job named merge.
        wfRun({ path: ".github/workflows/globalhost-ci.yml" }),
        wfRun({ path: ".github/workflows/globalhost-ship.yml@refs/heads/x" }),
        wfRun({ repository: { full_name: "someone/else" } }),
        wfRun({ id: 1 }),
      ];
      for (const run of notTrusted) {
        const r = await run_(scenario({ checkRuns: [ci, jobIn(OLD_RUN), current], workflowRuns: { [OLD_RUN]: run } }), WF);
        expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
        expect(r.merges).toEqual([]);
      }
    });

    it("fails closed: a lookup error, a missing or foreign GITHUB_WORKFLOW_REF, or no GITHUB_RUN_ID counts the job", async () => {
      for (const err of [403, 404, 500]) {
        const r = await run_(scenario({ checkRuns: [ci, jobIn(OLD_RUN), current], workflowRuns: { [OLD_RUN]: err } }), WF);
        expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
      }
      for (const ref of ["<unset>", `someone/else/${SHIP_PATH}@refs/heads/main`, `${REPO}/${SHIP_PATH}@refs/heads/feature`, `${REPO}/${SHIP_PATH}@refs/pull/12/merge`, `${REPO}/x/../${SHIP_PATH}@refs/heads/main`]) {
        const r = await run_(scenario({ checkRuns: [ci, jobIn(OLD_RUN), current], workflowRuns: { [OLD_RUN]: wfRun() } }), { ...WF, GITHUB_WORKFLOW_REF: ref });
        expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
        expect(lookups(r.calls)).toEqual([]);
      }
      const noRun = await run_(scenario({ checkRuns: [ci, jobIn(OLD_RUN), current], workflowRuns: { [OLD_RUN]: wfRun() } }), { ...WF, GITHUB_RUN_ID: "<unset>" });
      // Nothing left out: the newest merge (this run's, in progress) counts, so it waits; nothing merges.
      expect(noRun.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
      expect(noRun.merges).toEqual([]);
      expect(lookups(noRun.calls)).toEqual([]);
    });

    it("never looks up a run behind a look-alike URL, and caps lookups per step run (the rest count)", async () => {
      const spoof = { ...jobIn(OLD_RUN), details_url: `https://evil.example/${REPO}/actions/runs/${OLD_RUN}/job/1` };
      const r = await run_(scenario({ checkRuns: [ci, spoof, current], workflowRuns: { [OLD_RUN]: wfRun() } }), WF);
      expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
      expect(lookups(r.calls)).toEqual([]);
      const many = Array.from({ length: MAX_RUN_LOOKUPS + 5 }, (_, i) => jobIn(String(47500000000 + i), { id: 100 + i, name: `job${i}` }));
      const runs = Object.fromEntries(many.map((_, i) => [String(47500000000 + i), wfRun({ id: 47500000000 + i })]));
      const capped = await run_(scenario({ checkRuns: [ci, ...many, current], workflowRuns: runs }), WF);
      expect(lookups(capped.calls)).toHaveLength(MAX_RUN_LOOKUPS);
      expect(capped.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
    });
  });

  it("treats a missing required check as pending", async () => {
    const r = await run(scenario({ checkRuns: [] , statuses: [] }));
    expect(r.outcomes[0]!.code).toBe("checks-pending");
    expect(r.merges).toEqual([]);
  });

  it("turns the check back to failure when GitHub refuses the merge", async () => {
    const r = await run(scenario({ mergeStatus: 405 }));
    expect(r.outcomes[0]).toMatchObject({ action: "merge-failed", code: "http-405" });
    expect(r.checks).toEqual([["completed", "success"], ["completed", "failure"]]);
  });

  it("sweeps every open PR with factory:ship, and skips the ones without it", async () => {
    const s = scenario({ labelled: [12, 30] });
    const r = await run(s);
    // #30 isn't served by the fake: its failure is logged and doesn't stop the sweep.
    expect(r.outcomes.map((o) => [o.pr, o.action])).toEqual([[12, "merged"], [30, "refuse"]]);
    expect(r.lines.some((l) => /#30: error \(HTTP 404\)/.test(l))).toBe(true);
    const unlabelled = await run(scenario({ labels: [] }));
    expect(unlabelled.outcomes[0]).toMatchObject({ action: "skipped", code: "no-ship-label" });
    expect(unlabelled.checks).toEqual([]);
  });

  it("updates a PR that's behind, pinned to its head, and removes the label so the new head needs a new ship", async () => {
    const r = await run(scenario({ mergeableState: "behind" }));
    expect(r.calls.find((c) => c.path.endsWith("/update-branch"))!.body).toEqual({ expected_head_sha: HEAD });
    expect(r.removed).toBe(true);
    expect(r.merges).toEqual([]);
  });
});

describe("ship: refusals (adversarial)", () => {
  const refused = async (s: Scenario | Promise<Scenario>, code: string, removed: boolean, over: Record<string, string> = {}) => {
    const r = await run(await s, over);
    expect(r.outcomes[0]).toMatchObject({ action: "refuse", code });
    expect(r.merges).toEqual([]);
    expect(r.removed).toBe(removed);
    expect(r.checks.at(-1)).toEqual(["completed", "failure"]);
    // Posted text is fixed: no PR text, nothing from the scenario beyond codes and the SHA.
    for (const c of r.calls.filter((x) => x.method === "POST" && x.path.endsWith("/comments"))) expect(JSON.stringify(c.body)).not.toMatch(/<|@/);
    return r;
  };

  it("a push after the approval (the head's push is newer than the label)", async () => {
    await refused(scenario({ activity: [{ after: HEAD, ref: "refs/heads/factory/issue-7", timestamp: "2026-12-02T11:30:00Z", activity_type: "force_push" }] }), "stale-head", true);
  });

  it("a stale head: the newest push on the branch isn't the PR's head", async () => {
    await refused(scenario({ activity: [{ after: OLD, ref: "refs/heads/factory/issue-7", timestamp: PUSH_LATE, activity_type: "push" }] }), "invalid-evidence", false);
  });

  it("a label by a non-owner", async () => {
    await refused(scenario({ prEvents: [{ event: "labeled", actor: STRANGER, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: null }] }), "label-not-owner", true);
  });

  it("a label by the factory App's bot", async () => {
    await refused(scenario({ prEvents: [{ event: "labeled", actor: BOT, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: null }] }), "label-not-owner", true);
  });

  it("the owner's label through the owner App with no attestation (tainted)", async () => {
    await refused(viaMcp({ comments: [] }), "label-via-app-unverified", true);
  });

  it("a label whose performed_via_github_app field is absent counts as through an App", async () => {
    await refused(scenario({ prEvents: [{ event: "labeled", actor: OWNER, created_at: LABEL_AT, label: { name: "factory:ship" } }] }), "label-via-app-unverified", true);
  });

  it("an attestation replayed from another PR", async () => {
    await refused(viaMcp({}, await passkey.attest({ pr: 99 })), "label-via-app-unverified", true);
  });

  it("an attestation for an older head of this PR", async () => {
    await refused(viaMcp({}, await passkey.attest({ sha: OLD })), "stale-head", true);
  });

  it("an attestation signed by another key, with a wrong origin, RP or challenge, or without user verification", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    for (const tamper of [
      { signWith: other },
      { origin: "https://evil.example" },
      { rpId: "evil.example" },
      { challenge: "x".repeat(43) },
      { flags: 0x01 },
      { type: "webauthn.create" },
      { crossOrigin: true },
      { topOrigin: "https://evil.example" },
    ]) {
      await refused(viaMcp({}, await passkey.attest({}, tamper)), "label-via-app-unverified", true);
    }
  });

  it("an attestation made on the MCP Worker's own page (RP ID and origin mcp.globalhost.ai), from before the ship page", async () => {
    await refused(viaMcp({}, await passkey.attest({}, { rpId: "mcp.globalhost.ai", origin: "https://mcp.globalhost.ai" })), "label-via-app-unverified", true);
    // ...or for the registrable domain, which the Worker and every preview host could claim.
    await refused(viaMcp({}, await passkey.attest({}, { rpId: "globalhost.ai", origin: "https://mcp.globalhost.ai" })), "label-via-app-unverified", true);
    // ...or with the ship page's RP ID but the Worker's origin, or the other way round.
    await refused(viaMcp({}, await passkey.attest({}, { origin: "https://mcp.globalhost.ai" })), "label-via-app-unverified", true);
    await refused(viaMcp({}, await passkey.attest({}, { rpId: "mcp.globalhost.ai" })), "label-via-app-unverified", true);
  });

  it("an attestation in a comment someone other than the owner wrote", async () => {
    const a = await passkey.attest({});
    await refused(viaMcp({ comments: [attestationComment(a, STRANGER)] }), "label-via-app-unverified", true);
  });

  it("an attestation when no passkey is configured in the workflow", async () => {
    await refused(viaMcp(), "label-via-app-unverified", true, { GLOBALHOST_OWNER_PASSKEYS: "" });
  });

  it("an attestation made long before the label", async () => {
    await refused(viaMcp({}, await passkey.attest({ iat: LABEL_S - 3600 })), "label-via-app-unverified", true);
  });

  it("a ship through the MCP server with no review verdict on the head", async () => {
    await refused(viaMcp({ reviews: [] }), "verdict-missing", false);
    await refused(viaMcp({ reviews: [{ user: STRANGER, body: `<!-- globalhost:review {"sha":"${HEAD}","run":"r1"} -->\n**globalhost review (shadow)** of \`${HEAD.slice(0, 12)}\`: **pass**\n` }] }), "verdict-missing", false);
  });

  it("a non-factory branch", async () => {
    await refused(scenario({ headRef: "feature/x", activity: [{ after: HEAD, ref: "refs/heads/feature/x", timestamp: "2026-12-02T10:00:00Z", activity_type: "push" }] }), "not-factory-branch", false);
  });

  it("an untrusted origin: a stranger's issue only labelled through an App", async () => {
    await refused(
      scenario({ issue: { user: STRANGER }, issueEvents: [{ event: "labeled", actor: OWNER, created_at: "2026-12-01T09:00:00Z", label: { name: "factory:build" }, performed_via_github_app: { slug: "globalhost-owner" } }] }),
      "untrusted-origin",
      false,
    );
  });

  it("a pending check is never merged, and a failed check refuses without removing the label", async () => {
    await refused(scenario({ checkRuns: [{ id: 1, name: "globalhost-ci", status: "completed", conclusion: "failure", app: { slug: "github-actions" } }] }), "checks-failed", false);
  });

  it("a failing commit status", async () => {
    await refused(scenario({ statuses: [{ context: "external", state: "failure" }] }), "checks-failed", false);
  });

  it("paused, or a pause mirror it can't read", async () => {
    await refused(scenario({ pause: { status: 200, body: '{"paused":true}' } }), "paused", false);
    await refused(scenario({ pause: { status: 500, body: "" } }), "pause-unknown", false);
    await refused(scenario({ pause: { status: 200, body: '{"paused":false,"x":1}' } }), "pause-unknown", false);
  });

  it("a conflict", async () => {
    await refused(scenario({ mergeable: false, mergeableState: "dirty" }), "conflict", false);
  });

  it("a PR the factory App didn't open", async () => {
    await refused(scenario({ author: STRANGER }), "not-factory-author", false);
  });
});

describe("ship: a draft (ADR-0025, amended 2026-12-04)", () => {
  it("an owner's ship of a draft: every check judged first, then the merge App marks it ready, then merges at the head", async () => {
    const out = await run(await viaMcp({ draft: true }), { GLOBALHOST_REQUIRE_ATTESTATION: "true" });
    expect(out.outcomes[0]).toMatchObject({ action: "merged" });
    const paths = out.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
    const ready = paths.indexOf("POST /graphql");
    const merge = paths.findIndex((p) => p.endsWith("/merge"));
    expect(ready).toBeGreaterThan(-1);
    expect(ready).toBeLessThan(merge);
    // The merge App's token (the broker's), the PR's node ID, nothing else.
    const call = out.calls.find((c) => c.path === "/graphql")!;
    expect((call.body as { variables: unknown }).variables).toEqual({ id: `PR_node_${12}` });
    expect(out.merges).toHaveLength(1);
  });

  it("a draft without an owner's ship that counts is never marked ready", async () => {
    for (const s of [scenario({ draft: true, labels: [] }), scenario({ draft: true, prEvents: [{ event: "labeled", actor: STRANGER, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: null }] })]) {
      const out = await run(s);
      expect(out.calls.some((c) => c.path === "/graphql")).toBe(false);
      expect(out.merges).toEqual([]);
    }
  });

  it("a draft whose checks failed or are still running is refused or waits, and stays a draft", async () => {
    const failing = await run(scenario({ draft: true, statuses: [{ context: "external", state: "failure" }] }));
    expect(failing.outcomes[0]).toMatchObject({ action: "refuse", code: "checks-failed" });
    expect(failing.calls.some((c) => c.path === "/graphql")).toBe(false);
  });

  it("if GitHub won't mark it ready (error, still a draft, a new head), nothing merges and the check says why", async () => {
    for (const readyAnswer of [
      { status: 403, body: { message: "Resource not accessible by integration" } },
      { status: 200, body: { data: null, errors: [{ type: "FORBIDDEN" }] } },
      { status: 200, body: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: true, headRefOid: HEAD } } } } },
      { status: 200, body: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: OLD } } } } },
    ]) {
      const out = await run(scenario({ draft: true, readyAnswer }));
      expect(out.outcomes[0]).toMatchObject({ action: "merge-failed", code: "not-ready" });
      expect(out.merges).toEqual([]);
      expect(out.checks.at(-1)).toEqual(["completed", "failure"]);
    }
  });
});

describe("ship: require-attestation", () => {
  it("refuses a direct owner label without an attestation, and merges one with it", async () => {
    const direct = await run(scenario(), { GLOBALHOST_REQUIRE_ATTESTATION: "true" });
    expect(direct.outcomes[0]).toMatchObject({ action: "refuse", code: "label-via-app-unverified" });
    expect(direct.merges).toEqual([]);
    const s = await viaMcp();
    s.prEvents = [{ event: "labeled", actor: OWNER, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: null }];
    const withPasskey = await run(s, { GLOBALHOST_REQUIRE_ATTESTATION: "true" });
    expect(withPasskey.outcomes[0]).toMatchObject({ action: "merged" });
  });
});

describe("ship: review fixes", () => {
  it("requires the passkey for every ship by default (require-attestation unset)", async () => {
    const direct = await run(scenario(), { GLOBALHOST_REQUIRE_ATTESTATION: "<unset>" });
    expect(direct.outcomes[0]).toMatchObject({ action: "refuse", code: "label-via-app-unverified" });
    expect(direct.merges).toEqual([]);
    expect((await run(await viaMcp(), { GLOBALHOST_REQUIRE_ATTESTATION: "<unset>" })).outcomes[0]).toMatchObject({ action: "merged" });
  });

  it("by default, a stranger's issue started with a 'direct' owner label isn't owner-originated", async () => {
    const s = await viaMcp({ issue: { user: STRANGER } });
    const r = await run(s, { GLOBALHOST_REQUIRE_ATTESTATION: "<unset>" });
    expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "untrusted-origin" });
  });

  it("removing the label cancels a pending MCP ship: an attestation older than the removal doesn't count", async () => {
    const a = await passkey.attest({ iat: Date.parse("2026-12-02T10:50:00Z") / 1000 });
    const via = { slug: "globalhost-owner" };
    const s = await viaMcp(
      {
        prEvents: [
          { event: "labeled", actor: OWNER, created_at: "2026-12-02T10:51:00Z", label: { name: "factory:ship" }, performed_via_github_app: via },
          { event: "unlabeled", actor: OWNER, created_at: "2026-12-02T10:55:00Z", label: { name: "factory:ship" }, performed_via_github_app: null },
          { event: "labeled", actor: OWNER, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: via },
        ],
      },
      a,
    );
    const r = await run(s);
    expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "label-via-app-unverified" });
    expect(r.merges).toEqual([]);
  });

  it("accepts any verified attestation for the head that fits the label, not only the newest", async () => {
    const fits = await passkey.attest({});
    const later = await passkey.attest({ iat: LABEL_S + 600 });
    const s = await viaMcp({}, fits);
    s.comments = [attestationComment(fits), attestationComment(later)];
    expect((await run(s)).outcomes[0]).toMatchObject({ action: "merged" });
  });

  it("refuses an attestation more than 15 minutes old at merge time", async () => {
    const r = await run(await viaMcp(), {}, { now: () => Date.parse(LABEL_AT) + 16 * 60_000 });
    expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "label-via-app-unverified" });
  });

  it("refuses a label within a second of the head's push", async () => {
    const r = await run(scenario({ activity: [{ after: HEAD, ref: "refs/heads/factory/issue-7", timestamp: "2026-12-02T10:59:59Z", activity_type: "push" }] }));
    expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "stale-head" });
  });

  it("waits while the factory CI hasn't run, even with another check green", async () => {
    const r = await run(scenario({ checkRuns: [{ id: 1, name: "lint", status: "completed", conclusion: "success", app: { slug: "github-actions" } }], rules: [] }));
    expect(r.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
    expect(r.merges).toEqual([]);
  });

  it("counts a required context only from the App the ruleset names", async () => {
    const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "globalhost-ci", integration_id: 15368 }] } }];
    const impostor = await run(scenario({ rules, checkRuns: [{ id: 1, name: "globalhost-ci", status: "completed", conclusion: "success", app: { slug: "impostor", id: 7 } }] }));
    expect(impostor.outcomes[0]).toMatchObject({ action: "wait", code: "checks-pending" });
    const real = await run(scenario({ rules, checkRuns: [{ id: 1, name: "globalhost-ci", status: "completed", conclusion: "success", app: { slug: "github-actions", id: 15368 } }] }));
    expect(real.outcomes[0]).toMatchObject({ action: "merged" });
  });

  it("aborts if factory:ship is gone at the last look before merging", async () => {
    const r = await run(scenario({ labelsAtMerge: [] }));
    expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "label-removed" });
    expect(r.merges).toEqual([]);
    expect(r.checks).toEqual([["completed", "failure"]]);
  });

  it("refuses to run without ci-checks", async () => {
    await expect(run(scenario(), { GLOBALHOST_SHIP_CI_CHECKS: "" })).rejects.toThrow(/ci-checks/);
  });
});

describe("ship: configuration", () => {
  it("refuses to run without owner IDs or the factory App's slug, or with the merge App's slug equal to it", async () => {
    await expect(run(scenario(), { GLOBALHOST_OWNER_IDS: "" })).rejects.toThrow(/owner-ids/);
    await expect(run(scenario(), { GLOBALHOST_SHIP_FACTORY_APP_SLUG: "" })).rejects.toThrow(/factory-app-slug/);
    await expect(run(scenario(), { GLOBALHOST_MERGE_APP_SLUG: "globalhost-ai" })).rejects.toThrow(/merge-app-slug/);
    await expect(run(scenario(), { GLOBALHOST_OWNER_PASSKEYS: "[{}]" })).rejects.toThrow(/owner-passkeys/);
  });

  it("counts attestations only for the ship page's RP ID; another configured RP ID counts none but leaves direct ships working", async () => {
    expect(DEFAULT_RP_ID).toBe("ship.globalhost.ai");
    for (const rpId of ["mcp.globalhost.ai", "globalhost.ai", "evil.example"]) {
      // A genuine attestation for that RP ID, with its matching origin: still refused.
      const a = await passkey.attest({}, { rpId, origin: `https://${rpId}` });
      const r = await run(await viaMcp({}, a), { GLOBALHOST_REQUIRE_ATTESTATION: "true", GLOBALHOST_PASSKEY_RP_ID: rpId });
      expect(r.merges).toEqual([]);
      expect(r.outcomes[0]).toMatchObject({ action: "refuse", code: "label-via-app-unverified" });
      expect(r.lines.join("\n")).toContain("no passkey attestation will count");
      // An owner's direct label still ships with require-attestation off.
      expect((await run(scenario(), { GLOBALHOST_PASSKEY_RP_ID: rpId })).merges).toHaveLength(1);
    }
    // Set explicitly to the ship page's, as the template does, it verifies the same.
    const r = await run(await viaMcp(), { GLOBALHOST_REQUIRE_ATTESTATION: "true", GLOBALHOST_PASSKEY_RP_ID: "ship.globalhost.ai" });
    expect(r.merges).toHaveLength(1);
  });

  it("reads the event's PR first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ship-"));
    const path = join(dir, "event.json");
    writeFileSync(path, JSON.stringify({ pull_request: { number: 12 } }));
    const r = await run(scenario({ labelled: [] }), { GITHUB_EVENT_PATH: path });
    expect(r.outcomes.map((o) => o.pr)).toEqual([12]);
  });
});

const PUSH_LATE = "2026-12-02T10:30:00Z";
