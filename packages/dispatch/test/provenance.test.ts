// Taint from the globalhost-owner MCP server (ADR-0015 §7, ADR-0021 §5): owner actions made through an App pass
// the trust gate, and the run that follows is recorded as tainted, from the API rather than the webhook.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { taintAllowsAutoMerge } from "@globalhost/core";
import { gateStep, type DispatchDeps } from "../src/dispatch.js";
import { GitHubClient, latestMarker, marker } from "../src/github.js";
import { runProvenance } from "../src/provenance.js";
import { provenanceFlag } from "../src/publish.js";
import { BOT, FakeCloud, OWNER, REPO, STRANGER, registry } from "./fakes.js";

const VIA_APP = { id: 123, slug: "globalhost-owner" };
const OWNERS = [OWNER.id];

function eventFile(event: object): string {
  const path = join(mkdtempSync(join(tmpdir(), "event-")), "event.json");
  writeFileSync(path, JSON.stringify(event));
  return path;
}

function deps(cloud: FakeCloud, env: Record<string, string>): DispatchDeps {
  return { env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "read-token", ...env }, registry, log: () => undefined, fetchImpl: cloud.fetch };
}

describe("trust gate", () => {
  it("accepts an owner's label applied through the globalhost-owner App: the sender is the owner", async () => {
    const cloud = new FakeCloud();
    // A user-to-server label event: sender is the owner; the payload may or may not name the App.
    const event = { sender: OWNER, issue: { number: 12 }, label: { name: "factory:build" }, performed_via_github_app: VIA_APP };
    const out = await gateStep(deps(cloud, { GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: eventFile(event) }));
    expect(out).toEqual({ action: "start", role: "builder", issue: 12 });
  });
});

describe("runProvenance", () => {
  const gh = (cloud: FakeCloud) => new GitHubClient("read-token", cloud.fetch);
  const withIssue = (cloud: FakeCloud, issue: object = {}) => {
    cloud.routes.set(`GET /repos/${REPO}/issues/12`, { title: "t", performed_via_github_app: null, ...issue });
    return cloud;
  };

  it("is clean when the owner labelled directly on an issue they opened directly", async () => {
    const p = await runProvenance(gh(withIssue(new FakeCloud())), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:plan" });
    expect(p).toEqual({ viaOwnerApp: false, sources: [] });
  });

  it("is tainted when the start label went through the App", async () => {
    const cloud = withIssue(new FakeCloud());
    cloud.issueEvents.set(12, [
      { event: "labeled", actor: OWNER, label: { name: "factory:plan" }, performed_via_github_app: null },
      { event: "labeled", actor: OWNER, label: { name: "factory:build" }, performed_via_github_app: VIA_APP },
    ]);
    const p = await runProvenance(gh(cloud), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:build" });
    expect(p).toEqual({ viaOwnerApp: true, sources: ["label"] });
    // ...while the earlier, direct plan label is clean.
    expect(await runProvenance(gh(cloud), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:plan" })).toEqual({ viaOwnerApp: false, sources: [] });
  });

  it("reads the newest owner label event, ignoring other people's", async () => {
    const cloud = withIssue(new FakeCloud());
    cloud.issueEvents.set(12, [
      { event: "labeled", actor: OWNER, label: { name: "factory:build" }, performed_via_github_app: VIA_APP },
      { event: "labeled", actor: STRANGER, label: { name: "factory:build" }, performed_via_github_app: null },
    ]);
    expect((await runProvenance(gh(cloud), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:build" })).sources).toEqual(["label"]);
  });

  it("is tainted when the issue was opened through the App", async () => {
    const cloud = withIssue(new FakeCloud(), { performed_via_github_app: VIA_APP });
    expect((await runProvenance(gh(cloud), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:plan" })).sources).toEqual(["issue"]);
  });

  it("fails toward tainted when events can't be read or the label event isn't found", async () => {
    const cloud = withIssue(new FakeCloud());
    cloud.failing.set(`GET /repos/${REPO}/issues/12/events`, 500);
    expect(await runProvenance(gh(cloud), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:plan" })).toEqual({ viaOwnerApp: true, sources: ["unverified"] });
    const empty = withIssue(new FakeCloud());
    empty.issueEvents.set(12, []);
    expect((await runProvenance(gh(empty), { repo: REPO, issue: 12, ownerIds: OWNERS, startLabel: "factory:plan" })).sources).toEqual(["unverified"]);
  });

  it("carries comment and chain taint", async () => {
    const p = await runProvenance(gh(withIssue(new FakeCloud())), { repo: REPO, issue: 12, ownerIds: OWNERS, commentViaApp: true, earlierTainted: true });
    expect(p).toEqual({ viaOwnerApp: true, sources: ["comment", "earlier-run"] });
  });
});

describe("taint persists and blocks L3", () => {
  it("the run marker carries taint so later runs in the chain inherit it", () => {
    const body = marker({ role: "planner", session: "sesn_1", run: "r1", costUsd: 1, tainted: true });
    expect(latestMarker([{ id: 1, body, user: BOT }], BOT.login)?.marker.tainted).toBe(true);
    const clean = marker({ role: "planner", session: "sesn_1", run: "r1", costUsd: 1 });
    expect(clean).not.toContain("tainted");
  });

  it("no run marker says clean until the harness proves ADR-0015 §7's whole definition (ADR-0034 §3)", () => {
    // Owner actions all direct is only one part of clean; untrusted input and egress aren't recorded yet.
    expect(provenanceFlag({ viaOwnerApp: false, sources: [] })).toEqual({});
    expect(provenanceFlag(undefined)).toEqual({});
    expect(provenanceFlag({ viaOwnerApp: true, sources: ["label"] })).toEqual({ tainted: true });
    expect(provenanceFlag({ viaOwnerApp: false, sources: ["earlier-run"] })).toEqual({ tainted: true });
  });

  it("a run made through the App is never L3-eligible; neither is one without provenance", () => {
    const clean = { provenance: { viaOwnerApp: false, sources: [] } };
    const tainted = { provenance: { viaOwnerApp: true, sources: ["label" as const] } };
    expect(taintAllowsAutoMerge([clean, clean])).toBe(true);
    expect(taintAllowsAutoMerge([clean, tainted])).toBe(false);
    expect(taintAllowsAutoMerge([clean, {}])).toBe(false);
    expect(taintAllowsAutoMerge([])).toBe(false);
  });
});
