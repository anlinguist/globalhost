// The merge policy's own decision (P2-01c, ADR-0015 §6–12, ADR-0034): fail closed, SHA-bound, provenance and taint,
// the trigger constant, and the level, demotion and promotion rules. Adversarial cases are named as such.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  actingBlocks,
  decideAutonomousMerge,
  DECISION_REASON_CODES,
  DECISION_REASONS,
  decisionExternalId,
  DEMOTED_LABEL,
  demotionState,
  intentExternalId,
  policyMergedFromRecords,
  shipExternalId,
  effectiveLevel,
  ESCALATION_TRIGGERS,
  INSTRUCTION_SURFACE_GLOBS,
  MAX_FIX_ROUNDS,
  MERGE_DECISION_CHECK,
  parseDecisionExternalId,
  PROD_CREDENTIAL_GLOBS,
  PROMOTION_AGREEMENTS,
  promotionTally,
  revertedPr,
  reviewForHead,
  ReviewLedgerSchema,
  ShadowEntrySchema,
  summarizeChecks,
  type AutonomousMergeInput,
  type ReviewLedger,
  type ShadowEntry,
} from "../src/index.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const PATCH = "c".repeat(40);
const OWNER = 47403803;

function entry(over: Partial<ShadowEntry> = {}): ShadowEntry {
  return ShadowEntrySchema.parse({
    sha: HEAD,
    patchId: PATCH,
    baseSha: "d".repeat(40),
    runId: `r-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: "s-1",
    agentVersion: 1,
    model: "claude-opus-5-5",
    ciRunId: 1,
    status: "completed",
    verdicts: { function: "pass", security: "pass", performance: "pass" },
    overall: "pass",
    escalations: [],
    taint: { tainted: false, reasons: [] },
    scanHits: [],
    costUsd: 1,
    prSpendUsd: 1,
    reviewPath: "x/review.json",
    postedReviewId: null,
    recordedAt: "2026-12-03T10:00:00.000Z",
    ...over,
  });
}

function ledger(runs: ShadowEntry[], reservedShas: string[] = []): ReviewLedger {
  const spend = runs.reduce((s, r) => s + r.costUsd, 0);
  const reservations = reservedShas.map((sha, i) => ({ runId: `held-${i}`, sha, reservedUsd: 1, reservedAt: "2026-12-03T11:00:00.000Z", day: "2026-12-03" }));
  return ReviewLedgerSchema.parse({ version: 1, reviewSpendUsd: spend, truncatedSpendUsd: 0, runs, reservations });
}

const green = summarizeChecks({
  checkRuns: [{ id: 1, name: "verify", status: "completed", conclusion: "success", appSlug: "github-actions", appId: 15368 }],
  statuses: [],
  required: [],
  ciChecks: ["verify"],
  mergeAppSlug: "globalhost-merge",
});

function input(over: Partial<AutonomousMergeInput> = {}): AutonomousMergeInput {
  return {
    factoryPr: true,
    open: true,
    draft: false,
    mergeable: true,
    mergeableState: "blocked",
    headSha: HEAD,
    headStable: true,
    origin: "owner",
    chain: { complete: true, runs: [{ tainted: false, clean: true }] },
    ledger: { status: "ok", ledger: ledger([entry()]) },
    reviewPerPrUsd: 8,
    headPatchId: PATCH,
    scanHits: [],
    guardrails: { ok: true, verdict: "pass", open: [] },
    checks: green,
    paused: false,
    ...over,
  };
}

describe("decideAutonomousMerge", () => {
  it("merges only when every condition holds", () => {
    expect(decideAutonomousMerge(input())).toEqual({ action: "merge", reasons: [], reviewedSha: HEAD, carried: false, needsFinalDiff: false });
  });

  it("never merges before the final diff has been evaluated", () => {
    const d = decideAutonomousMerge(input({ headPatchId: null, scanHits: null, guardrails: null }));
    expect(d.action).toBe("wait");
    expect(d.needsFinalDiff).toBe(true);
    // Escalating already: the expensive part isn't worth it.
    expect(decideAutonomousMerge(input({ origin: "untrusted", headPatchId: null, scanHits: null, guardrails: null })).needsFinalDiff).toBe(false);
  });

  it("the reason list is a closed set with fixed text and an effect", () => {
    for (const code of DECISION_REASON_CODES) {
      expect(["escalate", "fix", "wait"]).toContain(DECISION_REASONS[code][0]);
      expect(DECISION_REASONS[code][1]).toMatch(/^[A-Za-z][A-Za-z0-9 ,.:;()/'_-]+$/);
    }
  });

  describe("SHA binding (adversarial)", () => {
    it("a review still running on the head waits, even over an earlier pass (ADR-0034 §3)", () => {
      const d = decideAutonomousMerge(input({ ledger: { status: "ok", ledger: ledger([entry()], [HEAD]) } }));
      expect(d.action).toBe("wait");
      expect(d.reasons).toEqual(["review-in-flight"]);
      // So does one on the head a carried review came from; one on an unrelated head doesn't.
      const carried = ledger([entry({ sha: OLD })], [OLD]);
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: carried } })).reasons).toContain("review-in-flight");
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: ledger([entry()], ["f".repeat(40)]) } })).action).toBe("merge");
    });

    it("stale head: a review of an older head with a different patch doesn't count", () => {
      const d = decideAutonomousMerge(input({ ledger: { status: "ok", ledger: ledger([entry({ sha: OLD, patchId: "e".repeat(40) })]) } }));
      expect(d.action).toBe("wait");
      expect(d.reasons).toEqual(["verdict-pending"]);
    });

    it("a rebase with the same patch ID carries the review (ADR-0015 §6), only on the policy's own patch ID", () => {
      const l = ledger([entry({ sha: OLD, patchId: PATCH })]);
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: l } }))).toMatchObject({ action: "merge", reviewedSha: OLD, carried: true });
      // Without the policy's own patch ID nothing carries.
      expect(reviewForHead(l, HEAD, null)).toBeNull();
      // The zero patch ID (empty diff, or unknown) never carries.
      const zero = ledger([entry({ sha: OLD, patchId: "0".repeat(40) })]);
      expect(reviewForHead(zero, HEAD, "0".repeat(40))).toBeNull();
    });

    it("an escalated review of the head is final, whatever re-reviews passed since", () => {
      const l = ledger([
        entry({ overall: "escalate", verdicts: { function: "escalate", security: "pass", performance: "pass" }, escalations: ["reviewer-escalated"], recordedAt: "2026-12-03T09:00:00.000Z" }),
        entry({ recordedAt: "2026-12-03T11:00:00.000Z" }),
      ]);
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: l } })).reasons).toContain("review-escalated");
    });

    it("push after the decision: an unstable head waits", () => {
      expect(decideAutonomousMerge(input({ headStable: false }))).toMatchObject({ action: "wait", reasons: ["head-moved"] });
    });
  });

  describe("verdicts fail closed (adversarial)", () => {
    it.each([
      ["unavailable", "verdict-unavailable"],
      ["invalid", "verdict-invalid"],
    ] as const)("a ledger that is %s escalates", (status, reason) => {
      const d = decideAutonomousMerge(input({ ledger: { status } }));
      expect(d.action).toBe("escalate");
      expect(d.reasons).toContain(reason);
    });

    it("no ledger at all waits for a review and never merges", () => {
      expect(decideAutonomousMerge(input({ ledger: { status: "missing" } }))).toMatchObject({ action: "wait", reasons: ["verdict-pending"] });
    });

    it("an incomplete review escalates", () => {
      const e = entry({
        status: "timeout",
        overall: "escalate",
        verdicts: { function: "escalate", security: "escalate", performance: "escalate" },
        escalations: ["timeout"],
      });
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: ledger([e]) } })).reasons).toEqual(["verdict-incomplete", "review-escalated"]);
    });

    it("a tainted review escalates", () => {
      const e = entry({ taint: { tainted: true, reasons: ["registry-egress"] } });
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: ledger([e]) } })).reasons).toEqual(["review-tainted"]);
    });

    it("over budget escalates; an unread budget escalates too", () => {
      const e = entry({ costUsd: 9, prSpendUsd: 9 });
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: ledger([e]) } })).reasons).toEqual(["review-budget"]);
      expect(decideAutonomousMerge(input({ reviewPerPrUsd: null })).reasons).toEqual(["review-budget"]);
    });
  });

  describe("fix rounds", () => {
    const changes = (sha: string, at: string) =>
      entry({ sha, patchId: sha.replace(/./g, "f"), overall: "changes", verdicts: { function: "changes", security: "pass", performance: "pass" }, recordedAt: at });

    it("changes on the head sends it back while rounds are left", () => {
      const l = ledger([changes(HEAD, "2026-12-03T10:00:00.000Z")]);
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: l } }))).toMatchObject({ action: "fix", reasons: ["review-changes"] });
    });

    it(`a third round (after ${MAX_FIX_ROUNDS} sent back) escalates`, () => {
      const l = ledger([changes("1".repeat(40), "2026-12-03T08:00:00.000Z"), changes("2".repeat(40), "2026-12-03T09:00:00.000Z"), changes(HEAD, "2026-12-03T10:00:00.000Z")]);
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: l } })).reasons).toEqual(["fix-rounds-exceeded"]);
    });

    it("a pass after two rounds merges", () => {
      const l = ledger([changes("1".repeat(40), "2026-12-03T08:00:00.000Z"), changes("2".repeat(40), "2026-12-03T09:00:00.000Z"), entry()]);
      expect(decideAutonomousMerge(input({ ledger: { status: "ok", ledger: l } })).action).toBe("merge");
    });
  });

  describe("provenance and taint (adversarial)", () => {
    it.each([
      ["untrusted", "not-owner-originated"],
      ["owner-labelled", "not-owner-originated"],
      ["bot", "not-owner-originated"],
      ["unknown", "origin-unknown"],
    ] as const)("an issue whose origin is %s escalates", (origin, reason) => {
      expect(decideAutonomousMerge(input({ origin })).reasons).toEqual([reason]);
    });

    it("a tainted run anywhere in the chain escalates", () => {
      const d = decideAutonomousMerge(input({ chain: { complete: true, runs: [{ tainted: false, clean: true }, { tainted: true, clean: false }] } }));
      expect(d.reasons).toEqual(["run-tainted"]);
    });

    it("a run without recorded provenance, no runs, or an incomplete read counts as tainted", () => {
      for (const chain of [
        { complete: true, runs: [{ tainted: false, clean: false }] },
        { complete: true, runs: [] },
        { complete: false, runs: [{ tainted: false, clean: true }] },
      ]) {
        expect(decideAutonomousMerge(input({ chain })).reasons).toEqual(["provenance-unverified"]);
      }
    });
  });

  describe("the final diff (adversarial)", () => {
    it("reviewer-addressed text in the final diff escalates even if the review passed", () => {
      expect(decideAutonomousMerge(input({ scanHits: ["reviewer-address"] })).reasons).toEqual(["reviewer-text"]);
    });

    it("a guardrail trip or a guardrails failure escalates", () => {
      expect(decideAutonomousMerge(input({ guardrails: { ok: true, verdict: "needsApproval", open: ["instruction-surface"] } })).reasons).toEqual(["guardrails-tripped"]);
      expect(decideAutonomousMerge(input({ guardrails: { ok: true, verdict: "fail", open: ["integrity"] } })).reasons).toEqual(["guardrails-tripped"]);
      expect(decideAutonomousMerge(input({ guardrails: { ok: false } })).reasons).toEqual(["guardrails-failed"]);
    });
  });

  it("CI, mergeability and the kill switch", () => {
    const failing = { state: "failure" as const, failing: ["verify"], pending: [] };
    expect(decideAutonomousMerge(input({ checks: failing })).action).toBe("fix");
    expect(decideAutonomousMerge(input({ checks: { state: "pending", failing: [], pending: ["verify"] } })).action).toBe("wait");
    expect(decideAutonomousMerge(input({ checks: { state: "none", failing: [], pending: [] } })).action).toBe("wait");
    expect(decideAutonomousMerge(input({ mergeable: false, mergeableState: "dirty" })).reasons).toEqual(["conflict"]);
    expect(decideAutonomousMerge(input({ mergeableState: "behind" })).reasons).toEqual(["behind"]);
    expect(decideAutonomousMerge(input({ mergeable: null })).reasons).toEqual(["mergeability-unknown"]);
    expect(decideAutonomousMerge(input({ paused: true })).reasons).toEqual(["paused"]);
    expect(decideAutonomousMerge(input({ paused: null })).reasons).toEqual(["pause-unknown"]);
    expect(decideAutonomousMerge(input({ factoryPr: false })).action).toBe("escalate");
    expect(decideAutonomousMerge(input({ draft: true })).action).toBe("wait");
  });

  it("collects every reason, escalate winning over fix and wait", () => {
    const d = decideAutonomousMerge(input({ origin: "untrusted", checks: { state: "failure", failing: ["verify"], pending: [] }, paused: true }));
    expect(d.action).toBe("escalate");
    expect(d.reasons).toEqual(["not-owner-originated", "checks-failed", "paused"]);
  });
});

describe("the trigger constant (ADR-0015 §8)", () => {
  it("names every trigger the ADR lists, each mapped to a decision reason", () => {
    expect(Object.keys(ESCALATION_TRIGGERS).sort()).toEqual(
      [
        "instruction-surface",
        "prod-credential",
        "release-set",
        "load-bearing",
        "profile-guardrail",
        "security-category",
        "verifier-rejected-security",
        "invalid-verdict",
        "reviewer-addressed-text",
        "provenance",
        "taint",
        "review-budget",
        "third-fix-round",
      ].sort(),
    );
    for (const t of Object.values(ESCALATION_TRIGGERS)) expect(DECISION_REASONS[t.decidedBy][0]).toBe("escalate");
  });

  it("uses the guardrails engine's path globs, which match the ADR's text", () => {
    expect(ESCALATION_TRIGGERS["instruction-surface"].globs).toBe(INSTRUCTION_SURFACE_GLOBS);
    expect(ESCALATION_TRIGGERS["prod-credential"].globs).toBe(PROD_CREDENTIAL_GLOBS);
    const adr = readFileSync(new URL("../../../docs/decisions/0015-agent-review-and-merge.md", import.meta.url), "utf8");
    for (const g of [...INSTRUCTION_SURFACE_GLOBS, ...PROD_CREDENTIAL_GLOBS]) expect(adr).toContain(`\`${g}\``);
  });
});

describe("the level", () => {
  it("demotion caps at L2; the factory repo never goes above L2", () => {
    expect(effectiveLevel({ configured: "L3", demotion: "none", factoryRepo: false })).toBe("L3");
    expect(effectiveLevel({ configured: "L3", demotion: "demoted", factoryRepo: false })).toBe("L2");
    expect(effectiveLevel({ configured: "L3", demotion: "unknown", factoryRepo: false })).toBe("L2");
    expect(effectiveLevel({ configured: "L3", demotion: "none", factoryRepo: true })).toBe("L2");
    expect(effectiveLevel({ configured: "L1", demotion: "none", factoryRepo: false })).toBe("L1");
    expect(effectiveLevel({ configured: null, demotion: "none", factoryRepo: false })).toBeNull();
  });

  it("acts only in acting mode, at L3, not demoted, outside the factory repo, and release-safe", () => {
    const ok = { mode: "acting" as const, configured: "L3" as const, demotion: "none" as const, factoryRepo: false, releaseSafe: true };
    expect(actingBlocks(ok)).toEqual([]);
    expect(actingBlocks({ ...ok, mode: "shadow" })).toEqual(["mode-shadow"]);
    expect(actingBlocks({ ...ok, mode: "off" })).toEqual(["mode-off"]);
    expect(actingBlocks({ ...ok, configured: "L2" })).toEqual(["level-below-l3"]);
    expect(actingBlocks({ ...ok, configured: null })).toEqual(["level-unknown"]);
    expect(actingBlocks({ ...ok, demotion: "demoted" })).toEqual(["demoted"]);
    expect(actingBlocks({ ...ok, demotion: "unknown" })).toEqual(["demotion-unknown"]);
    expect(actingBlocks({ ...ok, factoryRepo: true })).toEqual(["factory-repo"]);
    expect(actingBlocks({ ...ok, releaseSafe: false })).toEqual(["not-release-safe"]);
    expect(actingBlocks({ ...ok, releaseSafe: null })).toEqual(["not-release-safe"]);
  });
});

describe("who merged a head: intent, acted and ship records (ADR-0034 §7)", () => {
  it("acted, or intent without an owner's ship record, is the policy's; a ship record or nothing isn't", () => {
    expect(policyMergedFromRecords([decisionExternalId({ action: "merge" }, true, HEAD)], HEAD)).toBe(true);
    expect(policyMergedFromRecords([intentExternalId(HEAD)], HEAD)).toBe(true);
    expect(policyMergedFromRecords([intentExternalId(HEAD), shipExternalId(HEAD)], HEAD)).toBe(false);
    expect(policyMergedFromRecords([shipExternalId(HEAD)], HEAD)).toBe(false);
    expect(policyMergedFromRecords([decisionExternalId({ action: "merge" }, false, HEAD), null], HEAD)).toBe(false);
    // Records about another head don't count.
    expect(policyMergedFromRecords([intentExternalId(OLD), decisionExternalId({ action: "merge" }, true, OLD)], HEAD)).toBe(false);
    // Neither new record parses as a decision, so neither counts toward promotion.
    expect(parseDecisionExternalId(intentExternalId(HEAD))).toBeNull();
    expect(parseDecisionExternalId(shipExternalId(HEAD))).toBeNull();
  });
});

describe("demotion (adversarial)", () => {
  const issue = (over: Partial<Parameters<typeof demotionState>[0][number]> = {}) => ({
    number: 1,
    state: "closed" as const,
    labels: [DEMOTED_LABEL],
    closedBy: { actor: { id: OWNER, type: "User" }, viaApp: false },
    ...over,
  });

  it("an open demotion issue demotes, whoever opened it", () => {
    expect(demotionState([issue({ state: "open", closedBy: null })], true, [OWNER])).toBe("demoted");
  });

  it("only an owner closing it directly restores the level", () => {
    expect(demotionState([issue()], true, [OWNER])).toBe("none");
    expect(demotionState([issue({ closedBy: { actor: { id: 666, type: "User" }, viaApp: false } })], true, [OWNER])).toBe("demoted");
    expect(demotionState([issue({ closedBy: { actor: { id: OWNER, type: "User" }, viaApp: true } })], true, [OWNER])).toBe("demoted");
    expect(demotionState([issue({ closedBy: { actor: { id: OWNER, type: "User" }, viaApp: null } })], true, [OWNER])).toBe("demoted");
    expect(demotionState([issue({ closedBy: { actor: { id: OWNER, type: "Bot" }, viaApp: false } })], true, [OWNER])).toBe("demoted");
    expect(demotionState([issue({ closedBy: null })], true, [OWNER])).toBe("demoted");
  });

  it("removing the label doesn't restore the level: an open issue that ever had it demotes, a closed one needs an owner's direct close", () => {
    expect(demotionState([issue({ state: "open", labels: [], everDemotion: true, closedBy: null })], true, [OWNER])).toBe("demoted");
    expect(demotionState([issue({ labels: [], everDemotion: true, closedBy: { actor: { id: OWNER, type: "User" }, viaApp: true } })], true, [OWNER])).toBe("demoted");
    expect(demotionState([issue({ labels: [], everDemotion: true })], true, [OWNER])).toBe("none");
  });

  it("an incomplete read is unknown; issues without the label don't count", () => {
    expect(demotionState([], false, [OWNER])).toBe("unknown");
    expect(demotionState([issue({ state: "open", labels: ["bug"] })], true, [OWNER])).toBe("none");
  });

  it("finds the PR a GitHub revert branch reverts", () => {
    expect(revertedPr("revert-42-factory/issue-7")).toBe(42);
    expect(revertedPr("factory/issue-7")).toBeNull();
    expect(revertedPr("revert-0-x")).toBeNull();
  });
});

describe("the decision record", () => {
  it("round-trips through the check's external_id and refuses anything else", () => {
    const id = decisionExternalId({ action: "merge" }, false, HEAD);
    expect(id).toMatch(new RegExp(`^v1:merge:shadow:${HEAD}:[0-9a-f]{8}$`));
    expect(decisionExternalId({ action: "wait", reasons: ["checks-pending"] }, false, HEAD)).not.toBe(decisionExternalId({ action: "wait", reasons: ["paused"] }, false, HEAD));
    expect(parseDecisionExternalId(id)).toEqual({ action: "merge", acted: false, sha: HEAD });
    expect(parseDecisionExternalId(`v1:merge:shadow:${HEAD}`)).toBeNull();
    expect(parseDecisionExternalId(`${id}x`)).toBeNull();
    expect(parseDecisionExternalId("v2:merge:shadow:" + HEAD)).toBeNull();
    expect(parseDecisionExternalId(null)).toBeNull();
    expect(() => decisionExternalId({ action: "merge" }, false, "nope")).toThrow();
  });

  it("the merge App's decision check never holds a ship (summarizeChecks skips it)", () => {
    const s = summarizeChecks({
      checkRuns: [
        { id: 1, name: "verify", status: "completed", conclusion: "success", appSlug: "github-actions", appId: 1 },
        { id: 2, name: MERGE_DECISION_CHECK, status: "in_progress", conclusion: null, appSlug: "globalhost-merge", appId: 2 },
      ],
      statuses: [],
      required: [],
      ciChecks: ["verify"],
      mergeAppSlug: "globalhost-merge",
    });
    expect(s.state).toBe("success");
  });
});

describe("promotion (ADR-0015 §12)", () => {
  const merged = (n: number) => ({ number: n, decision: { action: "merge" as const, acted: false, sha: HEAD }, mergedSha: HEAD, misses: [] });

  it(`needs ${PROMOTION_AGREEMENTS} agreements and every miss tagged`, () => {
    const prs = Array.from({ length: PROMOTION_AGREEMENTS }, (_, i) => merged(i + 1));
    expect(promotionTally(prs).countMet).toBe(true);
    expect(promotionTally(prs.slice(1)).countMet).toBe(false);
    // The policy said merge, the owner merged something else: an untagged miss blocks.
    const changed = { number: 99, decision: { action: "merge" as const, acted: false, sha: HEAD }, mergedSha: OLD, misses: [] };
    expect(promotionTally([...prs, changed])).toMatchObject({ untagged: [99], countMet: false });
    expect(promotionTally([...prs, { ...changed, misses: ["miss:function" as const] }]).countMet).toBe(true);
  });

  it("a miss:security blocks promotion; acted decisions and non-merge decisions don't count", () => {
    const prs = Array.from({ length: PROMOTION_AGREEMENTS }, (_, i) => merged(i + 1));
    expect(promotionTally([...prs, { ...merged(50), misses: ["miss:security" as const] }]).countMet).toBe(false);
    const acted = Array.from({ length: PROMOTION_AGREEMENTS }, (_, i) => ({ ...merged(i + 1), decision: { action: "merge" as const, acted: true, sha: HEAD } }));
    expect(promotionTally(acted).agreements).toEqual([]);
    expect(promotionTally([{ number: 1, decision: { action: "escalate", acted: false, sha: HEAD }, mergedSha: HEAD, misses: [] }]).agreements).toEqual([]);
  });
});
