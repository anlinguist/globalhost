// Demotion (ADR-0015 §12, ADR-0034): an incident caused by a merge the policy made by itself opens factory:demoted.
import { describe, expect, it } from "vitest";
import { demotionTriggers, mergedByPolicy, openDemotionIssue } from "../src/demotion.js";
import { GitHubClient } from "../src/github.js";

const REPO = "anlinguist/numu-know";
const SHA = "a".repeat(40);

interface World {
  pulls: Record<number, { merged_by: { login: string; type: string } | null; merged_at: string | null }>;
  records: Record<number, Array<{ id: number; external_id: string | null; app: { slug: string } }>>;
  checksStatus?: number;
  openDemoted?: number[];
}

function fake(w: World) {
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const p = url.pathname;
    let m: RegExpExecArray | null;
    if (method !== "GET") {
      writes.push({ method, path: p, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return Response.json({ number: 77 }, { status: 201 });
    }
    if ((m = /\/pulls\/(\d+)$/.exec(p))) {
      const pr = w.pulls[Number(m[1])];
      return pr ? Response.json({ number: Number(m[1]), ...pr, head: { ref: "factory/issue-1", sha: SHA.replace(/a/g, String(Number(m[1]) % 10)) } }) : new Response("{}", { status: 404 });
    }
    if ((m = /\/commits\/([0-9a-f]{40})\/check-runs$/.exec(p))) {
      if (w.checksStatus) return new Response("{}", { status: w.checksStatus });
      const n = Object.keys(w.pulls).map(Number).find((k) => SHA.replace(/a/g, String(k % 10)) === m![1]);
      return Response.json({ check_runs: n !== undefined ? (w.records[n] ?? []) : [] });
    }
    if (p === `/repos/${REPO}/issues`) return Response.json((w.openDemoted ?? []).map((number) => ({ number })));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { gh: new GitHubClient("t", fetchImpl), writes };
}

const OWNER = { login: "anlinguist", type: "User" };
const MERGE_BOT = { login: "globalhost-merge[bot]", type: "Bot" };
const acted = (sha: string) => [{ id: 1, external_id: `v1:merge:acted:${sha}:00000000`, app: { slug: "globalhost-merge" } }];
const shaOf = (n: number) => SHA.replace(/a/g, String(n % 10));

describe("mergedByPolicy", () => {
  it("reads the merge App's own acted record on the merged head", async () => {
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" } }, records: { 5: acted(shaOf(5)) } });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBe(true);
  });

  it("an owner's ship (merged by the merge App, no acted record) isn't one", async () => {
    const shadow = [{ id: 1, external_id: `v1:merge:shadow:${shaOf(5)}:00000000`, app: { slug: "globalhost-merge" } }];
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" } }, records: { 5: shadow } });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBe(false);
  });

  it("an acted record from another App doesn't count (adversarial)", async () => {
    const forged = [{ id: 1, external_id: `v1:merge:acted:${shaOf(5)}:00000000`, app: { slug: "github-actions" } }];
    const { gh } = fake({ pulls: { 5: { merged_by: OWNER, merged_at: "x" } }, records: { 5: forged } });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBe(false);
  });

  it("an unreadable record never demotes (an owner's ship would otherwise count); a merge by anyone but the merge App isn't one", async () => {
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" }, 6: { merged_by: OWNER, merged_at: "x" } }, records: { 6: acted(shaOf(6)) }, checksStatus: 403 });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBeNull();
    const readable = fake({ pulls: { 6: { merged_by: OWNER, merged_at: "x" } }, records: { 6: acted(shaOf(6)) } });
    expect(await mergedByPolicy(readable.gh, REPO, 6, "globalhost-merge")).toBe(false);
    expect(await demotionTriggers(gh, REPO, [{ number: 5, head: { ref: "factory/issue-1" } }], true, "globalhost-merge")).toEqual({ triggers: [], unknown: [5] });
  });
});

describe("intent and ship records (ADR-0034 §7)", () => {
  const rec = (external_id: string, slug = "globalhost-merge") => ({ id: 1, external_id, app: { slug } });
  it("a merge-App merge with the policy's intent and no ship record is the policy's, even without acted", async () => {
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" } }, records: { 5: [rec(`v1:merge:intent:${shaOf(5)}`)] } });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBe(true);
  });
  it("an owner's ship record on the head wins over an earlier intent (a policy merge that failed, then the owner shipped)", async () => {
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" } }, records: { 5: [rec(`v1:merge:intent:${shaOf(5)}`), rec(`v1:ship:${shaOf(5)}`)] } });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBe(false);
  });
  it("intent from another App, or for another head, doesn't count (adversarial)", async () => {
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" } }, records: { 5: [rec(`v1:merge:intent:${shaOf(5)}`, "github-actions"), rec(`v1:merge:intent:${shaOf(6)}`)] } });
    expect(await mergedByPolicy(gh, REPO, 5, "globalhost-merge")).toBe(false);
  });
});

describe("demotionTriggers and the issue", () => {
  it("a failed release of a policy merge, and a GitHub revert of one, demote", async () => {
    const { gh } = fake({ pulls: { 5: { merged_by: MERGE_BOT, merged_at: "x" }, 9: { merged_by: OWNER, merged_at: "x" } }, records: { 5: acted(shaOf(5)) } });
    const t = async (pr: number, ref: string, failed: boolean) => (await demotionTriggers(gh, REPO, [{ number: pr, head: { ref } }], failed, "globalhost-merge")).triggers;
    expect(await t(5, "factory/issue-1", true)).toEqual([{ pr: 5, reason: "release-failed" }]);
    expect(await t(9, "revert-5-factory/issue-1", false)).toEqual([{ pr: 5, reason: "reverted" }]);
    // A confirmed release of a policy merge, or a revert of an owner's merge, doesn't.
    expect(await t(5, "factory/issue-1", false)).toEqual([]);
    expect(await t(10, "revert-9-x", false)).toEqual([]);
  });

  it("opens one labelled issue with fixed text, or comments on the open one", async () => {
    const first = fake({ pulls: {}, records: {} });
    expect(await openDemotionIssue(first.gh, REPO, [{ pr: 5, reason: "reverted" }])).toBe(77);
    expect(first.writes).toEqual([
      expect.objectContaining({ method: "POST", path: `/repos/${REPO}/issues`, body: expect.objectContaining({ labels: ["factory:demoted"] }) }),
    ]);
    const again = fake({ pulls: {}, records: {}, openDemoted: [40] });
    expect(await openDemotionIssue(again.gh, REPO, [{ pr: 6, reason: "release-failed" }])).toBe(40);
    expect(again.writes).toEqual([expect.objectContaining({ method: "POST", path: `/repos/${REPO}/issues/40/comments` })]);
    expect(await openDemotionIssue(again.gh, REPO, [])).toBeNull();
  });
});
