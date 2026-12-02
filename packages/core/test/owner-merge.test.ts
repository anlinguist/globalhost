// The release-time owner-merge check (ADR-0022 §1): only a commit GitHub reports as an owner's PR merge into the
// default branch may be released. Fixtures are GitHub's response shapes for `commits/{sha}/pulls` and `pulls/{n}`.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkOwnerMergedPull,
  COMMIT_PULLS_PAGE_SIZE,
  furthestOwnerMergeFailure,
  MAX_OWNER_MERGE_CANDIDATES,
  ownerMergeCandidates,
  ownerMergeFailure,
  type OwnerMergeInput,
} from "../src/index.js";

const fixture = (name: string): Record<string, unknown> & { [k: string]: unknown } =>
  JSON.parse(readFileSync(new URL(`./fixtures/owner-merge/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
const list = () => fixture("commit-pulls.json") as unknown as Record<string, unknown>[];
const full = () => fixture("pull-42.json");

const SHA = "3f2c9a1b7d4e5f60718293a4b5c6d7e8f9012345";
const OWNER = 47403803;
const input: OwnerMergeInput = { repo: "example-owner/example-app", sha: SHA, defaultBranch: "main", ownerIds: [OWNER] };

const simple = (over: Record<string, unknown>) => ({ ...list()[0]!, ...over });
const withBase = (ref: string, fullName: string | null) => ({ ref, repo: fullName === null ? null : { full_name: fullName } });

describe("ownerMergeCandidates", () => {
  it("passes the recorded owner-merged PR on to step 2", () => {
    expect(ownerMergeCandidates(list(), input)).toEqual({ ok: true, candidates: [42] });
  });

  it("matches the repo name case-insensitively, as GitHub does", () => {
    expect(ownerMergeCandidates(list(), { ...input, repo: "Example-Owner/Example-App" })).toEqual({ ok: true, candidates: [42] });
  });

  it("refuses a commit with no PR (a direct push)", () => {
    expect(ownerMergeCandidates([], input)).toMatchObject({ ok: false, code: "no-pull-request" });
  });

  it.each([
    ["an open PR", { state: "open", merged_at: null, merge_commit_sha: SHA }, "not-merged"],
    ["a PR closed without merging", { state: "closed", merged_at: null }, "not-merged"],
    ["a merged PR whose merge commit is earlier (a push on top of it)", { merge_commit_sha: "0".repeat(40) }, "merge-commit-mismatch"],
    ["a merged PR with no merge commit", { merge_commit_sha: null }, "merge-commit-mismatch"],
    ["the SHA in another case", { merge_commit_sha: SHA.toUpperCase() }, "merge-commit-mismatch"],
    ["a merge into another branch", { base: withBase("release", "example-owner/example-app") }, "wrong-base"],
    ["a merge into a fork's default branch", { base: withBase("main", "attacker/example-app") }, "wrong-base"],
    ["a merge whose base repo is gone", { base: withBase("main", null) }, "wrong-base"],
  ])("refuses %s", (_n, over, code) => {
    expect(ownerMergeCandidates([simple(over)], input)).toMatchObject({ ok: false, code });
  });

  it("names the reason of the PR that got furthest", () => {
    const pulls = [simple({ state: "open", merged_at: null }), simple({ number: 43, base: withBase("dev", "example-owner/example-app") })];
    expect(ownerMergeCandidates(pulls, input)).toMatchObject({ ok: false, code: "wrong-base" });
  });

  it("keeps only the PRs that can vouch, once each", () => {
    const pulls = [simple({ number: 7, state: "open", merged_at: null }), simple({}), simple({})];
    expect(ownerMergeCandidates(pulls, input)).toEqual({ ok: true, candidates: [42] });
  });

  it("refuses a full page rather than paging, even if it holds a match", () => {
    const page = Array.from({ length: COMMIT_PULLS_PAGE_SIZE }, (_, i) => simple({ number: i + 1 }));
    expect(ownerMergeCandidates(page, input)).toMatchObject({ ok: false, code: "too-many-pull-requests" });
  });

  it("refuses more candidates than it will fetch", () => {
    const pulls = Array.from({ length: MAX_OWNER_MERGE_CANDIDATES + 1 }, (_, i) => simple({ number: i + 1 }));
    expect(ownerMergeCandidates(pulls, input)).toMatchObject({ ok: false, code: "too-many-pull-requests" });
  });

  it.each([
    ["null", null],
    ["an object instead of a list", { message: "Not Found" }],
    ["a PR without a number", [simple({ number: undefined })]],
    ["a negative PR number", [simple({ number: -1 })]],
    ["a merged_at of the wrong type", [simple({ merged_at: 1 })]],
    ["a missing merge_commit_sha", [(() => { const p: Record<string, unknown> = simple({}); delete p.merge_commit_sha; return p; })()]],
    ["a missing base", [simple({ base: undefined })]],
  ])("fails closed on a malformed body: %s", (_n, body) => {
    expect(ownerMergeCandidates(body, input)).toMatchObject({ ok: false, code: "malformed-response" });
  });

  it.each([
    ["a short SHA", { sha: SHA.slice(0, 12) }],
    ["an uppercase SHA", { sha: SHA.toUpperCase() }],
    ["no default branch", { defaultBranch: "" }],
    ["a repo that isn't a slug", { repo: "example-app" }],
    ["a repo with a path in it", { repo: "a/b/../c" }],
    ["no owners", { ownerIds: [] }],
    ["an owner ID of 0", { ownerIds: [0] }],
    ["a fractional owner ID", { ownerIds: [1.5] }],
  ])("refuses bad input: %s", (_n, over) => {
    expect(ownerMergeCandidates(list(), { ...input, ...over })).toMatchObject({ ok: false, code: "bad-input" });
  });
});

describe("checkOwnerMergedPull", () => {
  const pull = (over: Record<string, unknown>) => ({ ...full(), ...over });

  it("passes the recorded PR merged by the owner", () => {
    expect(checkOwnerMergedPull(full(), 42, input)).toEqual({ ok: true, pr: 42 });
  });

  it("passes any listed owner", () => {
    expect(checkOwnerMergedPull(pull({ merged_by: { id: 5, type: "User" } }), 42, { ...input, ownerIds: [5, OWNER] })).toEqual({ ok: true, pr: 42 });
  });

  it.each([
    ["merged by another user", { merged_by: { id: 1, type: "User" } }, "not-merged-by-owner"],
    ["merged by a bot", { merged_by: { id: 200000001, type: "Bot" } }, "not-merged-by-owner"],
    ["merged by a bot that carries the owner's ID", { merged_by: { id: OWNER, type: "Bot" } }, "not-merged-by-owner"],
    ["merged by an organization", { merged_by: { id: OWNER, type: "Organization" } }, "not-merged-by-owner"],
    ["with no merged_by", { merged_by: null }, "not-merged-by-owner"],
    ["not merged", { merged: false }, "not-merged"],
    ["merged but still open", { state: "open" }, "not-merged"],
    ["merged with no merge time", { merged_at: null }, "not-merged"],
    ["merged at another commit", { merge_commit_sha: "f".repeat(40) }, "merge-commit-mismatch"],
    ["merged into another branch", { base: withBase("staging", "example-owner/example-app") }, "wrong-base"],
    ["merged into another repo", { base: withBase("main", "example-owner/other-app") }, "wrong-base"],
  ])("refuses a PR %s", (_n, over, code) => {
    expect(checkOwnerMergedPull(pull(over), 42, input)).toMatchObject({ ok: false, code });
  });

  it.each([
    ["the answer is about another PR", pull({}), 43],
    ["merged is missing", (() => { const p: Record<string, unknown> = pull({}); delete p.merged; return p; })(), 42],
    ["merged_by is missing", (() => { const p: Record<string, unknown> = pull({}); delete p.merged_by; return p; })(), 42],
    ["merged_by's ID is a string", pull({ merged_by: { id: String(OWNER), type: "User" } }), 42],
    ["merged is a string", pull({ merged: "true" }), 42],
    ["the body is an error", { message: "Not Found" }, 42],
  ])("fails closed when %s", (_n, body, n) => {
    expect(checkOwnerMergedPull(body, n, input)).toMatchObject({ ok: false, code: "malformed-response" });
  });

  it("refuses bad input before reading the PR", () => {
    expect(checkOwnerMergedPull(full(), 42, { ...input, ownerIds: [] })).toMatchObject({ ok: false, code: "bad-input" });
  });
});

describe("furthestOwnerMergeFailure", () => {
  it("prefers the reason furthest through the checks", () => {
    const got = furthestOwnerMergeFailure([ownerMergeFailure("not-merged"), ownerMergeFailure("not-merged-by-owner"), ownerMergeFailure("wrong-base")]);
    expect(got.code).toBe("not-merged-by-owner");
  });

  it("treats no failures as no PR", () => {
    expect(furthestOwnerMergeFailure([]).code).toBe("no-pull-request");
  });
});
