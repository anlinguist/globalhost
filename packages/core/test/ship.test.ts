import { describe, expect, it } from "vitest";
import {
  evaluateMergePolicy,
  GUARDRAILS_CHECK,
  SHIP_IGNORED_CHECKS,
  TESTS_FIRST_CHECK,
  headPushTime,
  issueOrigin,
  MERGE_POLICY_CHECK,
  MERGE_POLICY_CODES,
  parseShipAttestations,
  renderShipAttestationMarker,
  SHIP_LABEL,
  shipChallenge,
  shipChallengeMessage,
  summarizeChecks,
  isSelfRunJob,
  isTrustedShipRun,
  shipWorkflowPath,
  type MergePolicyInput,
  type SelfRun,
  type ShipAttestation,
  type ShipLabelEvent,
} from "../src/index.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const OWNER = { id: 1001, type: "User", login: "owner" };
const BOT = "globalhost-ai[bot]";
const PUSH = "2026-12-02T10:00:00Z";
const LABEL_AT = "2026-12-02T11:00:00Z";
const LABEL_S = Date.parse(LABEL_AT) / 1000;

const label = (over: Partial<ShipLabelEvent> = {}): ShipLabelEvent => ({ action: "labeled", actor: OWNER, at: LABEL_AT, viaApp: false, ...over });

function input(over: Partial<MergePolicyInput> = {}, pr: Partial<MergePolicyInput["pr"]> = {}): MergePolicyInput {
  return {
    repo: "anlinguist/numu-know",
    defaultBranch: "main",
    ownerIds: [1001],
    appActorIds: [9001, 9002],
    factoryBotLogin: BOT,
    requireFactoryBranch: true,
    alwaysRequireVerdict: false,
    pr: {
      state: "open",
      merged: false,
      draft: false,
      mergeable: true,
      mergeableState: "blocked",
      headSha: HEAD,
      headRef: "factory/issue-12",
      headRepo: "anlinguist/numu-know",
      baseRef: "main",
      baseRepo: "anlinguist/numu-know",
      author: { id: 9001, type: "Bot", login: BOT },
      labels: [SHIP_LABEL],
      ...pr,
    },
    headPushedAt: PUSH,
    origin: "owner",
    events: [label()],
    eventsComplete: true,
    attestation: { status: "none" },
    verdict: undefined,
    checks: { state: "success", failing: [], pending: [] },
    paused: false,
    alwaysRequireAttestation: false,
    nowMs: Date.parse(LABEL_AT) + 60_000,
    ...over,
  };
}

const viaApp = (over: Partial<MergePolicyInput> = {}) =>
  input({
    events: [label({ viaApp: true })],
    attestation: { status: "verified", iats: [LABEL_S - 30] },
    verdict: { sha: HEAD, verdict: "pass", escalations: false },
    ...over,
  });

describe("evaluateMergePolicy", () => {
  it("merges an owner's direct ship on the head with green checks", () => {
    expect(evaluateMergePolicy(input())).toEqual({ action: "merge", code: "ok", clearLabel: false, viaApp: false });
  });

  it("merges a ship made through the MCP server with a verified attestation and a clean verdict", () => {
    expect(evaluateMergePolicy(viaApp())).toEqual({ action: "merge", code: "ok", clearLabel: false, viaApp: true });
  });

  describe("the head the approval is bound to", () => {
    it("refuses a label applied before the head was pushed (a push after approval) and clears it", () => {
      const d = evaluateMergePolicy(input({ headPushedAt: "2026-12-02T11:30:00Z" }));
      expect(d).toMatchObject({ action: "refuse", code: "stale-head", clearLabel: true });
    });

    it("refuses a label within a second of the push (both records have one-second resolution)", () => {
      expect(evaluateMergePolicy(input({ headPushedAt: "2026-12-02T10:59:59Z" })).code).toBe("stale-head");
      expect(evaluateMergePolicy(input({ headPushedAt: "2026-12-02T10:59:58Z" })).action).toBe("merge");
    });

    it("refuses a label in the same second as the push", () => {
      expect(evaluateMergePolicy(input({ headPushedAt: LABEL_AT })).code).toBe("stale-head");
    });

    it("refuses when the head's push time can't be read (the branch moved, or the record lags)", () => {
      expect(evaluateMergePolicy(input({ headPushedAt: null }))).toMatchObject({ action: "refuse", code: "invalid-evidence", clearLabel: false });
    });

    it("refuses an attestation for an older head (stale head through the MCP server)", () => {
      expect(evaluateMergePolicy(viaApp({ attestation: { status: "other-sha" } }))).toMatchObject({ code: "stale-head", clearLabel: true });
    });

    it("refuses an attestation made before the head was pushed, even if it names this SHA", () => {
      // A force-push back to an approved SHA: the label is newer, but the passkey approved the head before the push.
      const d = evaluateMergePolicy(viaApp({ headPushedAt: "2026-12-02T10:58:00Z", attestation: { status: "verified", iats: [Date.parse("2026-12-02T10:50:00Z") / 1000] } }));
      expect(d.code).toBe("stale-head");
    });
  });

  describe("who applied the label", () => {
    it.each([
      ["a non-owner", { id: 2002, type: "User", login: "stranger" }],
      ["the factory App's bot", { id: 9001, type: "Bot", login: BOT }],
      ["a bot with an owner's id", { id: 1001, type: "Bot", login: "owner[bot]" }],
      ["an owner id listed as an App actor", { id: 9002, type: "User", login: "x" }],
      ["a deleted account", null],
    ])("refuses %s and clears the label", (_, actor) => {
      const d = evaluateMergePolicy(input({ ownerIds: [1001, 9002], events: [label({ actor })] }));
      expect(d).toMatchObject({ action: "refuse", code: "label-not-owner", clearLabel: true });
    });

    it("refuses the owner's label made through the owner App with no attestation (tainted)", () => {
      const d = evaluateMergePolicy(input({ events: [label({ viaApp: true })] }));
      expect(d).toMatchObject({ action: "refuse", code: "label-via-app-unverified", clearLabel: true });
    });

    it("treats a label whose App provenance can't be read as made through an App", () => {
      expect(evaluateMergePolicy(input({ events: [label({ viaApp: null })] })).code).toBe("label-via-app-unverified");
      expect(evaluateMergePolicy(viaApp({ events: [label({ viaApp: null })] })).action).toBe("merge");
    });

    it("with alwaysRequireAttestation, needs the passkey even for a label GitHub reports as direct", () => {
      expect(evaluateMergePolicy(input({ alwaysRequireAttestation: true })).code).toBe("label-via-app-unverified");
      const d = evaluateMergePolicy(viaApp({ alwaysRequireAttestation: true, events: [label({ viaApp: false })] }));
      expect(d).toMatchObject({ action: "merge", viaApp: true });
    });

    it("refuses an attestation more than 15 minutes old when it would merge", () => {
      const d = evaluateMergePolicy(viaApp({ nowMs: (LABEL_S - 30 + 15 * 60 + 1) * 1000 }));
      expect(d).toMatchObject({ action: "refuse", code: "label-via-app-unverified", clearLabel: true });
    });

    it("accepts any verified attestation for the head that fits, not just the newest", () => {
      expect(evaluateMergePolicy(viaApp({ attestation: { status: "verified", iats: [LABEL_S + 600, LABEL_S - 60] } })).action).toBe("merge");
      expect(evaluateMergePolicy(viaApp({ attestation: { status: "verified", iats: [] } })).code).toBe("label-via-app-unverified");
    });

    it("a removal cancels a pending MCP ship: an attestation made before the label was removed doesn't count", () => {
      const app = (action: "labeled" | "unlabeled", at: string) => label({ action, at, viaApp: true });
      const events = [app("labeled", "2026-12-02T10:50:00Z"), app("unlabeled", "2026-12-02T10:55:00Z"), app("labeled", LABEL_AT)];
      const before = Date.parse("2026-12-02T10:49:30Z") / 1000;
      const after = Date.parse("2026-12-02T10:58:00Z") / 1000;
      expect(evaluateMergePolicy(viaApp({ events, attestation: { status: "verified", iats: [before] } })).code).toBe("label-via-app-unverified");
      expect(evaluateMergePolicy(viaApp({ events, attestation: { status: "verified", iats: [after] } })).action).toBe("merge");
    });

    it("refuses an attestation made too long before the label, or after it", () => {
      expect(evaluateMergePolicy(viaApp({ attestation: { status: "verified", iats: [LABEL_S - 16 * 60] } })).code).toBe("label-via-app-unverified");
      expect(evaluateMergePolicy(viaApp({ attestation: { status: "verified", iats: [LABEL_S + 120] } })).code).toBe("label-via-app-unverified");
    });

    it("refuses when the label was removed after it was applied, or isn't on the PR now", () => {
      const removed = evaluateMergePolicy(input({ events: [label(), label({ action: "unlabeled", at: "2026-12-02T11:05:00Z" })] }));
      expect(removed.code).toBe("label-removed");
      expect(evaluateMergePolicy(input({}, { labels: [] })).code).toBe("no-ship-label");
    });

    it("counts a removal in the same second as the label as last", () => {
      expect(evaluateMergePolicy(input({ events: [label({ action: "unlabeled" }), label()] })).code).toBe("label-removed");
    });

    it("approves when the owner re-applies the label after a removal", () => {
      const events = [label(), label({ action: "unlabeled", at: "2026-12-02T11:05:00Z" }), label({ at: "2026-12-02T11:06:00Z" })];
      expect(evaluateMergePolicy(input({ events })).action).toBe("merge");
    });

    it("refuses an incomplete or unreadable label history", () => {
      expect(evaluateMergePolicy(input({ eventsComplete: false })).code).toBe("invalid-evidence");
      expect(evaluateMergePolicy(input({ events: [label({ at: "yesterday" })] })).code).toBe("invalid-evidence");
      expect(evaluateMergePolicy(input({ events: [] })).code).toBe("invalid-evidence");
    });
  });

  describe("the PR", () => {
    it("refuses a non-factory branch, a fork's factory branch, and a PR the App didn't open", () => {
      expect(evaluateMergePolicy(input({}, { headRef: "feature/x" })).code).toBe("not-factory-branch");
      expect(evaluateMergePolicy(input({}, { headRepo: "stranger/numu-know" })).code).toBe("not-factory-branch");
      expect(evaluateMergePolicy(input({}, { headRepo: null })).code).toBe("not-factory-branch");
      expect(evaluateMergePolicy(input({}, { author: { id: 2002, type: "User", login: "x" } })).code).toBe("not-factory-author");
      expect(evaluateMergePolicy(input({}, { author: { id: 2002, type: "Bot", login: "evil[bot]" } })).code).toBe("not-factory-author");
    });

    it("refuses an untrusted origin, and an origin it can't read", () => {
      expect(evaluateMergePolicy(input({ origin: "untrusted" })).code).toBe("untrusted-origin");
      expect(evaluateMergePolicy(input({ origin: "unknown" })).code).toBe("origin-unknown");
      expect(evaluateMergePolicy(input({ origin: "owner-labelled" })).action).toBe("merge");
    });

    it("a draft merges only on an owner's ship bound to the head, and says to mark it ready (ADR-0025 amendment)", () => {
      expect(evaluateMergePolicy(input({}, { draft: true }))).toEqual({ action: "merge", code: "ok", clearLabel: false, viaApp: false, markReady: true });
      expect(evaluateMergePolicy(input({}, { mergeableState: "draft" }))).toMatchObject({ action: "merge", markReady: true });
      expect(evaluateMergePolicy(input())).not.toHaveProperty("markReady");
      // Without a ship that counts, a draft is never marked ready: no label, a stranger's label, a stale or removed one.
      expect(evaluateMergePolicy(input({}, { draft: true, labels: [] }))).toMatchObject({ action: "refuse", code: "no-ship-label" });
      expect(evaluateMergePolicy(input({ ownerIds: [1] }, { draft: true }))).toMatchObject({ action: "refuse" });
      expect(evaluateMergePolicy(input({ headPushedAt: undefined }, { draft: true }))).toMatchObject({ action: "refuse" });
      // Every other condition still applies to a draft, checks included, before anything un-drafts it.
      expect(evaluateMergePolicy(input({ checks: { state: "failure", failing: ["ci"], pending: [] } }, { draft: true }))).toMatchObject({ action: "refuse", code: "checks-failed" });
      expect(evaluateMergePolicy(input({ checks: { state: "pending", failing: [], pending: ["ci"] } }, { draft: true }))).toMatchObject({ action: "wait" });
      expect(evaluateMergePolicy(input({ paused: true }, { draft: true })).code).toBe("paused");
    });

    it("refuses closed, merged and wrong-base PRs", () => {
      expect(evaluateMergePolicy(input({}, { state: "closed" })).code).toBe("not-open");
      expect(evaluateMergePolicy(input({}, { merged: true })).code).toBe("not-open");
      expect(evaluateMergePolicy(input({}, { baseRef: "release" })).code).toBe("wrong-base");
      expect(evaluateMergePolicy(input({}, { baseRepo: "other/repo" })).code).toBe("wrong-base");
    });

    it("refuses a conflict, updates a PR that's behind (clearing the label), and waits while mergeability is unknown", () => {
      expect(evaluateMergePolicy(input({}, { mergeableState: "dirty", mergeable: false })).code).toBe("conflict");
      expect(evaluateMergePolicy(input({}, { mergeableState: "behind" }))).toMatchObject({ action: "update-branch", clearLabel: true });
      expect(evaluateMergePolicy(input({}, { mergeable: null, mergeableState: "unknown" })).action).toBe("wait");
    });

    it("lets requireFactoryBranch off ship an owner's own branch", () => {
      const d = evaluateMergePolicy(input({ requireFactoryBranch: false }, { headRef: "owner/fix", author: OWNER }));
      expect(d.action).toBe("merge");
    });
  });

  describe("pause, verdict and checks", () => {
    it("refuses while paused or when the pause state is unknown, without clearing the label", () => {
      expect(evaluateMergePolicy(input({ paused: true }))).toMatchObject({ action: "refuse", code: "paused", clearLabel: false });
      expect(evaluateMergePolicy(input({ paused: null }))).toMatchObject({ code: "pause-unknown", clearLabel: false });
    });

    it("requires a verdict on the head for a ship through the MCP server", () => {
      expect(evaluateMergePolicy(viaApp({ verdict: undefined })).code).toBe("verdict-missing");
      expect(evaluateMergePolicy(viaApp({ verdict: { sha: OLD, verdict: "pass", escalations: false } })).code).toBe("verdict-missing");
      expect(evaluateMergePolicy(viaApp({ verdict: { sha: HEAD, verdict: "escalate", escalations: true } })).code).toBe("verdict-escalated");
      expect(evaluateMergePolicy(viaApp({ verdict: { sha: HEAD, verdict: "changes", escalations: true } })).code).toBe("verdict-escalated");
    });

    it("doesn't require a verdict for a direct ship unless configured", () => {
      expect(evaluateMergePolicy(input()).action).toBe("merge");
      expect(evaluateMergePolicy(input({ alwaysRequireVerdict: true })).code).toBe("verdict-missing");
    });

    it("waits on pending checks and refuses failed checks or none at all", () => {
      expect(evaluateMergePolicy(input({ checks: { state: "pending", failing: [], pending: ["ci"] } })).action).toBe("wait");
      expect(evaluateMergePolicy(input({ checks: { state: "failure", failing: ["ci"], pending: [] } }))).toMatchObject({ code: "checks-failed", clearLabel: false });
      expect(evaluateMergePolicy(input({ checks: { state: "none", failing: [], pending: [] } })).code).toBe("no-checks");
    });
  });

  it("has fixed text for every code", () => {
    for (const text of Object.values(MERGE_POLICY_CODES)) expect(text).toMatch(/^[^<>@]+$/);
  });
});

describe("summarizeChecks", () => {
  const run = (id: number, name: string, status: string, conclusion: string | null, appSlug: string | null = "github-actions", appId: number | null = 15368) => ({ id, name, status, conclusion, appSlug, appId });

  it("passes when every check passed, ignoring the merge App's own check", () => {
    const s = summarizeChecks({ checkRuns: [run(1, "ci", "completed", "success"), run(2, MERGE_POLICY_CHECK, "completed", "failure", "globalhost-merge")], statuses: [], required: [{ context: MERGE_POLICY_CHECK }, { context: "ci" }], ciChecks: [], mergeAppSlug: "globalhost-merge" });
    expect(s.state).toBe("success");
  });

  it("counts a merge-policy check from any other App like any check", () => {
    const s = summarizeChecks({ checkRuns: [run(1, "ci", "completed", "success"), run(2, MERGE_POLICY_CHECK, "in_progress", null, "globalhost-ai")], statuses: [], required: [], ciChecks: [], mergeAppSlug: "globalhost-merge" });
    expect(s.state).toBe("pending");
  });

  it("uses the newest run of a re-run check", () => {
    expect(summarizeChecks({ checkRuns: [run(1, "ci", "completed", "failure"), run(5, "ci", "completed", "success")], statuses: [], required: [], ciChecks: [], mergeAppSlug: "m" }).state).toBe("success");
    expect(summarizeChecks({ checkRuns: [run(5, "ci", "completed", "success"), run(6, "ci", "queued", null)], statuses: [], required: [], ciChecks: [], mergeAppSlug: "m" }).state).toBe("pending");
  });

  it("fails on any failing conclusion or status, and waits for a missing required context", () => {
    for (const c of ["failure", "cancelled", "timed_out", "action_required", "stale", null]) {
      expect(summarizeChecks({ checkRuns: [run(1, "ci", "completed", c)], statuses: [], required: [], ciChecks: [], mergeAppSlug: "m" }).state).toBe("failure");
    }
    expect(summarizeChecks({ checkRuns: [], statuses: [{ context: "ext", state: "error" }], required: [], ciChecks: [], mergeAppSlug: "m" }).state).toBe("failure");
    const missing = summarizeChecks({ checkRuns: [run(1, "ci", "completed", "success")], statuses: [], required: [{ context: "ci" }, { context: "e2e" }], ciChecks: [], mergeAppSlug: "m" });
    expect(missing).toEqual({ state: "pending", failing: [], pending: ["e2e"] });
  });

  it("needs every factory CI check to have succeeded: a fast green check and CI not yet queued isn't enough", () => {
    const fast = summarizeChecks({ checkRuns: [run(1, "lint", "completed", "success")], statuses: [], required: [], ciChecks: ["verify"], mergeAppSlug: "m" });
    expect(fast).toEqual({ state: "pending", failing: [], pending: ["verify"] });
    expect(summarizeChecks({ checkRuns: [run(1, "verify", "completed", "skipped")], statuses: [], required: [], ciChecks: ["verify"], mergeAppSlug: "m" }).state).toBe("pending");
    expect(summarizeChecks({ checkRuns: [], statuses: [{ context: "verify", state: "success" }], required: [], ciChecks: ["verify"], mergeAppSlug: "m" }).state).toBe("pending");
    expect(summarizeChecks({ checkRuns: [run(1, "verify", "completed", "success")], statuses: [], required: [], ciChecks: ["verify"], mergeAppSlug: "m" }).state).toBe("success");
  });

  it("counts a required context only from the App the rule names", () => {
    const fromOther = summarizeChecks({ checkRuns: [run(1, "verify", "completed", "success", "impostor", 999)], statuses: [], required: [{ context: "verify", appId: 15368 }], ciChecks: [], mergeAppSlug: "m" });
    expect(fromOther.state).toBe("pending");
    const status = summarizeChecks({ checkRuns: [], statuses: [{ context: "verify", state: "success" }], required: [{ context: "verify", appId: 15368 }], ciChecks: [], mergeAppSlug: "m" });
    expect(status.state).toBe("pending");
    expect(summarizeChecks({ checkRuns: [run(1, "verify", "completed", "success")], statuses: [], required: [{ context: "verify", appId: 15368 }], ciChecks: [], mergeAppSlug: "m" }).state).toBe("success");
  });

  describe("the judging ship run's own job (numu-know#58: the ship waited on itself)", () => {
    const self: SelfRun = { serverUrl: "https://github.com", repo: "anlinguist/numu-know", runId: "47447084207" };
    const job = (id: number, name: string, status: string, conclusion: string | null, detailsUrl: string | null, appSlug: string | null = "github-actions") => ({
      ...run(id, name, status, conclusion, appSlug),
      detailsUrl,
    });
    const own = (id = 9) => job(id, "merge", "in_progress", null, "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/145439194010");
    const ci = job(1, "verify", "completed", "success", "https://github.com/anlinguist/numu-know/actions/runs/47338648908/job/145060439078");
    const sum = (checkRuns: ReturnType<typeof job>[], selfRun: typeof self | null | undefined = self) =>
      summarizeChecks({ checkRuns, statuses: [], required: [], ciChecks: ["verify"], mergeAppSlug: "globalhost-merge", selfRun });

    it("leaves out the running ship job, so the ship isn't pending on itself", () => {
      expect(sum([ci, own()])).toEqual({ state: "success", failing: [], pending: [] });
      // Without the run ID it counts, as before: pending.
      expect(sum([ci, own()], null).state).toBe("pending");
      expect(summarizeChecks({ checkRuns: [ci, own()], statuses: [], required: [], ciChecks: ["verify"], mergeAppSlug: "globalhost-merge" }).state).toBe("pending");
    });

    it("still counts a job named merge from any other run: pending, failing, or an older one behind ours", () => {
      const other = (status: string, conclusion: string | null, id = 5) => job(id, "merge", status, conclusion, "https://github.com/anlinguist/numu-know/actions/runs/47447084208/job/1");
      expect(sum([ci, other("in_progress", null), own()]).state).toBe("pending");
      expect(sum([ci, other("completed", "failure"), own()])).toEqual({ state: "failure", failing: ["merge"], pending: [] });
      // Our own (newer) run no longer masks an older failing `merge` from another run.
      expect(sum([ci, other("completed", "failure", 3), own(9)]).state).toBe("failure");
      expect(sum([ci, other("completed", "skipped", 3), own(9)]).state).toBe("success");
    });

    it("doesn't leave out look-alikes: another host, repo, run ID prefix or suffix, App, or URL shape", () => {
      const spoofs = [
        "https://github.com.evil.example/anlinguist/numu-know/actions/runs/47447084207/job/1",
        "https://evil.example/anlinguist/numu-know/actions/runs/47447084207/job/1",
        "http://github.com/anlinguist/numu-know/actions/runs/47447084207/job/1",
        "https://github.com/anlinguist/other/actions/runs/47447084207/job/1",
        "https://github.com/attacker/numu-know/actions/runs/47447084207/job/1",
        "https://github.com/anlinguist/numu-know/actions/runs/4744708420/job/1",
        "https://github.com/anlinguist/numu-know/actions/runs/474470842071/job/1",
        "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/1?x=1",
        "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/1#x",
        "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/1/../2",
        "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/",
        "https://github.com/anlinguist/numu-know/actions/runs/47447084207",
        "https://github.com/x/anlinguist/numu-know/actions/runs/47447084207/job/1",
        " https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/1",
        "https://github.com/anlinguist/numu-know/runs/47447084207",
        "",
      ];
      for (const u of spoofs) {
        expect(isSelfRunJob({ appSlug: "github-actions", detailsUrl: u }, self)).toBe(false);
        expect(sum([ci, job(9, "merge", "in_progress", null, u)]).state).toBe("pending");
      }
      const exact = "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/145439194010";
      for (const app of ["globalhost-merge", "github-actionz", null]) expect(isSelfRunJob({ appSlug: app, detailsUrl: exact }, self)).toBe(false);
      expect(isSelfRunJob({ appSlug: "github-actions", detailsUrl: null }, self)).toBe(false);
      expect(isSelfRunJob({ appSlug: "github-actions", detailsUrl: exact }, self)).toBe(true);
      // The repo's case doesn't matter; a malformed self run matches nothing.
      expect(isSelfRunJob({ appSlug: "github-actions", detailsUrl: exact.replace("anlinguist/numu-know", "Anlinguist/Numu-Know") }, self)).toBe(true);
      for (const bad of [{ ...self, runId: "" }, { ...self, runId: "0" }, { ...self, runId: "4744708420*" }, { ...self, repo: "" }, { ...self, serverUrl: "http://github.com" }, { ...self, serverUrl: "" }]) {
        expect(isSelfRunJob({ appSlug: "github-actions", detailsUrl: exact }, bad)).toBe(false);
      }
    });

    it("leaves out jobs of the other ship runs it's given, by strict run ID only", () => {
      const other = job(4, "merge", "completed", "failure", "https://github.com/anlinguist/numu-know/actions/runs/47400000001/job/1");
      expect(sum([ci, other, own()], { ...self, shipRunIds: new Set(["47400000001"]) }).state).toBe("success");
      expect(sum([ci, other, own()], { ...self, shipRunIds: new Set(["4740000000"]) }).state).toBe("failure");
      expect(sum([ci, other, own()], { ...self, shipRunIds: new Set(["47400000001"]), runId: "" }).state).toBe("pending");
    });

    it("trusts only the ship workflow's own path, this repo, and pull_request_target or workflow_run on the default branch", () => {
      const want = { runId: "5", repo: "anlinguist/numu-know", workflowPath: ".github/workflows/globalhost-ship.yml", defaultBranch: "main" };
      const run = (over: Record<string, unknown> = {}) => ({ id: 5, path: want.workflowPath, event: "pull_request_target", head_branch: "factory/issue-7", repository: { full_name: "Anlinguist/Numu-Know" }, pull_requests: [{ base: { ref: "main" } }], ...over });
      expect(isTrustedShipRun(run(), want)).toBe(true);
      expect(isTrustedShipRun(run({ event: "workflow_run", head_branch: "main" }), want)).toBe(true);
      for (const bad of [{ event: "pull_request" }, { event: "push" }, { event: "workflow_dispatch" }, { event: "workflow_run", head_branch: "factory/issue-7" }, { event: "workflow_run", head_branch: null }, { pull_requests: [] }, { pull_requests: undefined }, { pull_requests: [{ base: { ref: "dev" } }] }, { pull_requests: [{ base: { ref: "main" } }, { base: { ref: "dev" } }] }, { path: ".github/workflows/globalhost-ci.yml" }, { id: 6 }, { repository: { full_name: "x/numu-know" } }]) {
        expect(isTrustedShipRun(run(bad), want)).toBe(false);
      }
      expect(shipWorkflowPath("anlinguist/numu-know/.github/workflows/globalhost-ship.yml@refs/heads/main", "anlinguist/numu-know", "main")).toBe(".github/workflows/globalhost-ship.yml");
      for (const ref of [undefined, "", "anlinguist/numu-know/.github/workflows/globalhost-ship.yml@refs/heads/dev", "other/numu-know/.github/workflows/globalhost-ship.yml@refs/heads/main", "anlinguist/numu-know/.github/workflows/../x.yml@refs/heads/main", "anlinguist/numu-know/.github/workflows/globalhost-ship.yml"]) {
        expect(shipWorkflowPath(ref, "anlinguist/numu-know", "main")).toBeNull();
      }
    });

    it("only ever removes runs: a required or CI check can't be met by leaving ours out", () => {
      const s = summarizeChecks({ checkRuns: [job(9, "verify", "completed", "success", "https://github.com/anlinguist/numu-know/actions/runs/47447084207/job/2")], statuses: [], required: [], ciChecks: ["verify"], mergeAppSlug: "m", selfRun: self });
      expect(s).toEqual({ state: "pending", failing: [], pending: ["verify"] });
      expect(summarizeChecks({ checkRuns: [own()], statuses: [], required: [], ciChecks: [], mergeAppSlug: "m", selfRun: self }).state).toBe("none");
    });
  });

  describe("the guardrails check (shadow mode, ADR-0028)", () => {
    const base = { statuses: [], ciChecks: [], mergeAppSlug: "m" };
    it("doesn't block a ship when it failed, is stuck in progress, or is a status, while no rule requires it", () => {
      for (const g of [run(2, GUARDRAILS_CHECK, "completed", "failure"), run(2, GUARDRAILS_CHECK, "in_progress", null), run(2, GUARDRAILS_CHECK, "completed", "cancelled")]) {
        const checks = summarizeChecks({ ...base, checkRuns: [run(1, "ci", "completed", "success"), g], required: [{ context: "ci" }] });
        expect(checks).toEqual({ state: "success", failing: [], pending: [] });
        // An instruction-surface trip posts failure and needs the owner's ship: that ship must not be refused for it.
        expect(evaluateMergePolicy(input({ checks })).action).toBe("merge");
      }
      const status = summarizeChecks({ ...base, statuses: [{ context: GUARDRAILS_CHECK, state: "failure" }], checkRuns: [run(1, "ci", "completed", "success")], required: [] });
      expect(status.state).toBe("success");
      expect(summarizeChecks({ ...base, checkRuns: [run(2, GUARDRAILS_CHECK, "completed", "success")], required: [] }).state).toBe("none");
    });

    it("counts once a rule requires it, and only from the App the rule pins", () => {
      const pinned = [{ context: GUARDRAILS_CHECK, appId: 4242 }];
      expect(summarizeChecks({ ...base, checkRuns: [run(1, GUARDRAILS_CHECK, "completed", "failure", "globalhost-ai", 4242)], required: pinned }).state).toBe("failure");
      expect(summarizeChecks({ ...base, checkRuns: [run(1, GUARDRAILS_CHECK, "completed", "success", "github-actions", 15368)], required: pinned }).state).toBe("pending");
      expect(summarizeChecks({ ...base, checkRuns: [run(1, GUARDRAILS_CHECK, "completed", "success", "globalhost-ai", 4242)], required: pinned }).state).toBe("success");
    });

    it("refuses a rule that requires it without pinning its App: any workflow could post it", () => {
      const forged = summarizeChecks({ ...base, checkRuns: [run(1, GUARDRAILS_CHECK, "completed", "success")], required: [{ context: GUARDRAILS_CHECK }] });
      expect(forged).toEqual({ state: "failure", failing: [GUARDRAILS_CHECK], pending: [] });
    });
  });

  describe("the tests-first check (report-only, ADR-0029)", () => {
    const base = { ciChecks: [], mergeAppSlug: "m" };
    const ci = run(1, "ci", "completed", "success");
    it("doesn't block a ship: a legacy failing commit status or run of that name, from anyone, counts for nothing (numu-know #58)", () => {
      for (const st of ["failure", "error", "pending"]) {
        const checks = summarizeChecks({ ...base, checkRuns: [ci], statuses: [{ context: TESTS_FIRST_CHECK, state: st }], required: [{ context: "ci" }] });
        expect(checks).toEqual({ state: "success", failing: [], pending: [] });
        expect(evaluateMergePolicy(input({ checks })).action).toBe("merge");
      }
      for (const t of [run(2, TESTS_FIRST_CHECK, "completed", "failure"), run(2, TESTS_FIRST_CHECK, "in_progress", null), run(2, TESTS_FIRST_CHECK, "completed", "neutral", "impostor", 999)]) {
        expect(summarizeChecks({ ...base, checkRuns: [ci, t], statuses: [], required: [] })).toEqual({ state: "success", failing: [], pending: [] });
      }
      // On its own it isn't a check at all: nothing ran.
      expect(summarizeChecks({ ...base, checkRuns: [run(2, TESTS_FIRST_CHECK, "completed", "success")], statuses: [], required: [] }).state).toBe("none");
      expect(SHIP_IGNORED_CHECKS).toEqual([GUARDRAILS_CHECK, TESTS_FIRST_CHECK]);
    });

    it("a spoofed passing run or status doesn't satisfy a rule that requires it from another App", () => {
      const pinned = [{ context: TESTS_FIRST_CHECK, appId: 4242 }];
      const spoofed = summarizeChecks({ ...base, checkRuns: [ci, run(2, TESTS_FIRST_CHECK, "completed", "success", "impostor", 999)], statuses: [{ context: TESTS_FIRST_CHECK, state: "success" }], required: pinned });
      expect(spoofed).toEqual({ state: "pending", failing: [], pending: [TESTS_FIRST_CHECK] });
      expect(summarizeChecks({ ...base, checkRuns: [ci, run(2, TESTS_FIRST_CHECK, "completed", "success", "globalhost-ai", 4242)], statuses: [], required: pinned }).state).toBe("success");
    });

    it("once a rule requires it, normal rules apply: a failure from anyone blocks, and an unpinned rule is refused", () => {
      const pinned = [{ context: TESTS_FIRST_CHECK, appId: 4242 }];
      expect(summarizeChecks({ ...base, checkRuns: [ci, run(2, TESTS_FIRST_CHECK, "completed", "failure", "globalhost-ai", 4242)], statuses: [], required: pinned }).state).toBe("failure");
      const withStatus = summarizeChecks({ ...base, checkRuns: [ci, run(3, TESTS_FIRST_CHECK, "completed", "success", "globalhost-ai", 4242)], statuses: [{ context: TESTS_FIRST_CHECK, state: "failure" }], required: pinned });
      expect(withStatus.failing).toEqual([TESTS_FIRST_CHECK]);
      const unpinned = summarizeChecks({ ...base, checkRuns: [ci, run(2, TESTS_FIRST_CHECK, "completed", "success")], statuses: [], required: [{ context: TESTS_FIRST_CHECK }] });
      expect(unpinned).toEqual({ state: "failure", failing: [TESTS_FIRST_CHECK], pending: [] });
    });

    it("only the exact name is ignored: lookalikes (case, padding, homoglyphs, prefix, suffix) still count and still block", () => {
      const lookalikes = [
        "Globalhost/Tests-First",
        "GLOBALHOST/TESTS-FIRST",
        " globalhost/tests-first",
        "globalhost/tests-first ",
        "globalhost/tests-first\t",
        "globalhost/tеsts-first", // Cyrillic е
        "globalhost/tests‐first", // U+2010 hyphen
        "globalhost／tests-first", // fullwidth solidus
        "globalhost/tests-first​", // zero-width space
        "ci/globalhost/tests-first",
        "globalhost/tests-first-required",
        "globalhost/tests",
        "globalhost/guardrails ",
        "Globalhost/Guardrails",
      ];
      for (const name of lookalikes) {
        expect(SHIP_IGNORED_CHECKS, name).not.toContain(name);
        expect(summarizeChecks({ ...base, checkRuns: [ci, run(2, name, "completed", "failure")], statuses: [], required: [] }), name).toEqual({ state: "failure", failing: [name], pending: [] });
        expect(summarizeChecks({ ...base, checkRuns: [ci], statuses: [{ context: name, state: "failure" }], required: [] }).state, name).toBe("failure");
        expect(summarizeChecks({ ...base, checkRuns: [ci, run(2, name, "in_progress", null)], statuses: [], required: [] }).state, name).toBe("pending");
      }
    });

    it("a rule requiring guardrails doesn't make tests-first count, and the other way round", () => {
      const g = [{ context: GUARDRAILS_CHECK, appId: 4242 }];
      const s = summarizeChecks({ ...base, checkRuns: [ci, run(2, GUARDRAILS_CHECK, "completed", "success", "globalhost-ai", 4242)], statuses: [{ context: TESTS_FIRST_CHECK, state: "failure" }], required: g });
      expect(s.state).toBe("success");
      const t = [{ context: TESTS_FIRST_CHECK, appId: 4242 }];
      const s2 = summarizeChecks({ ...base, checkRuns: [ci, run(2, TESTS_FIRST_CHECK, "completed", "success", "globalhost-ai", 4242), run(3, GUARDRAILS_CHECK, "completed", "failure")], statuses: [], required: t });
      expect(s2.state).toBe("success");
    });
  });

  it("is none with nothing on the head", () => {
    expect(summarizeChecks({ checkRuns: [], statuses: [], required: [], ciChecks: [], mergeAppSlug: "m" }).state).toBe("none");
  });
});

describe("headPushTime", () => {
  const act = (after: string, timestamp: string, activity_type = "push") => ({ after, ref: "refs/heads/factory/issue-12", timestamp, activity_type });

  it("is the newest push's time when it pushed the head", () => {
    expect(headPushTime([act(OLD, "2026-12-02T09:00:00Z"), act(HEAD, PUSH, "force_push")], "factory/issue-12", HEAD)).toBe(PUSH);
  });

  it("is null when the branch moved past the head, when nothing is recorded, or for another ref", () => {
    expect(headPushTime([act(HEAD, PUSH), act(OLD, "2026-12-02T10:30:00Z")], "factory/issue-12", HEAD)).toBeNull();
    expect(headPushTime([], "factory/issue-12", HEAD)).toBeNull();
    expect(headPushTime([{ ...act(HEAD, PUSH), ref: "refs/heads/main" }], "factory/issue-12", HEAD)).toBeNull();
    expect(headPushTime([act(HEAD, PUSH, "branch_deletion")], "factory/issue-12", HEAD)).toBeNull();
  });
});

describe("issueOrigin", () => {
  const bot = { id: 9001, type: "Bot", login: BOT };
  it("is the owner's or the bot's issue by author", () => {
    expect(issueOrigin({ issueAuthor: OWNER, labelEvents: [], eventsComplete: true }, [1001], BOT, true)).toBe("owner");
    expect(issueOrigin({ issueAuthor: bot, labelEvents: [], eventsComplete: true }, [1001], BOT, true)).toBe("bot");
  });

  it("is owner-labelled only for a start label an owner applied directly", () => {
    const stranger = { id: 2002, type: "User", login: "s" };
    const ev = (viaApp: boolean | null, label = "factory:build", actor: { id: number; type: string } = OWNER) => ({ issueAuthor: stranger, labelEvents: [{ label, actor, viaApp }], eventsComplete: true });
    expect(issueOrigin(ev(false), [1001], BOT, true)).toBe("owner-labelled");
    expect(issueOrigin(ev(true), [1001], BOT, true)).toBe("untrusted");
    expect(issueOrigin(ev(null), [1001], BOT, true)).toBe("untrusted");
    expect(issueOrigin(ev(false, "bug"), [1001], BOT, true)).toBe("untrusted");
    expect(issueOrigin(ev(false, "factory:plan", stranger), [1001], BOT, true)).toBe("untrusted");
    expect(issueOrigin({ ...ev(true), eventsComplete: false }, [1001], BOT, true)).toBe("unknown");
    // Until performed_via_github_app is proven on label events, no start label counts as direct.
    expect(issueOrigin(ev(false), [1001], BOT, false)).toBe("untrusted");
    expect(issueOrigin({ issueAuthor: OWNER, labelEvents: [], eventsComplete: true }, [1001], BOT, false)).toBe("owner");
  });
});

describe("the passkey attestation format", () => {
  const att: ShipAttestation = {
    v: 1,
    repo: "anlinguist/numu-know",
    pr: 12,
    sha: HEAD,
    iat: 1_790_000_000,
    nonce: "n".repeat(32),
    credentialId: "cred",
    authenticatorData: "ad",
    clientDataJSON: "cd",
    signature: "sig",
  };

  it("round-trips through a comment, among hostile text", () => {
    const body = `x <!-- globalhost:ship {"v":1} --> ${renderShipAttestationMarker(att)} <!-- globalhost:ship {not json} -->`;
    expect(parseShipAttestations(body)).toEqual([att]);
  });

  it("refuses extra keys and bad shapes", () => {
    expect(parseShipAttestations(`<!-- globalhost:ship ${JSON.stringify({ ...att, extra: 1 })} -->`)).toEqual([]);
    expect(parseShipAttestations(`<!-- globalhost:ship ${JSON.stringify({ ...att, sha: "z" })} -->`)).toEqual([]);
    expect(parseShipAttestations(`<!-- globalhost:ship ${JSON.stringify({ ...att, repo: "Anlinguist/Numu" })} -->`)).toEqual([]);
  });

  it("binds the challenge to repo, PR, SHA, time and nonce", async () => {
    const base = await shipChallenge(att);
    expect(base).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(shipChallengeMessage({ ...att, repo: "Anlinguist/Numu-Know" })).toBe(shipChallengeMessage(att));
    for (const change of [{ pr: 13 }, { sha: OLD }, { iat: att.iat + 1 }, { nonce: "m".repeat(32) }, { repo: "anlinguist/other" }]) {
      expect(await shipChallenge({ ...att, ...change })).not.toBe(base);
    }
  });
});
