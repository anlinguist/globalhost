// The nightly sweep of private repos' Managed Agents sessions (ADR-0022 §4): the policy, and cleanupStep driving a
// fake Managed Agents API. The SDK calls themselves are tested against recorded responses in packages/runner.
import { describe, expect, it } from "vitest";
import type { SessionSweepApi, SweepSession } from "@globalhost/runner";
import {
  MAX_CHANGES_PER_RUN,
  MAX_SESSIONS_LISTED,
  renderCleanupReport,
  SESSION_RETENTION_HOURS_RESUMABLE,
  SESSION_RETENTION_HOURS_UNRESUMED,
  sessionRepo,
  sessionVerdict,
} from "../src/cleanup.js";
import { cleanupStep, sessionSweepFromEnv, type CleanupDeps } from "../src/cleanup-step.js";
import { isRepoSlug } from "../src/gcp.js";
import { FakeCloud } from "./fakes.js";

const NOW = new Date("2026-11-20T03:00:00.000Z");
const NOW_MS = NOW.getTime();
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW_MS - hours * HOUR).toISOString();

const PRIVATE = "anlinguist/related";
const PUBLIC = "anlinguist/numu-know";
const STACK = "config:\n  gcp:region: us-central1\n";

const session = (id: string, over: Partial<SweepSession> & { repo?: string | null; role?: string } = {}): SweepSession => {
  const { repo = PRIVATE, role = "reviewer", ...rest } = over;
  const metadata: Record<string, string> = { globalhost_run: `run-${id}`, globalhost_role: role };
  if (repo !== null) metadata.globalhost_repo = repo;
  return { id, status: "idle", updatedAt: ago(48), metadata, ...rest };
};

/** A fake Managed Agents workspace: sessions by id, with failures to inject and every call recorded. */
class Workspace implements SessionSweepApi {
  sessions = new Map<string, SweepSession>();
  calls: string[] = [];
  malformed = 0;
  failList?: number;
  failStatus = new Map<string, number>();
  failRemove = new Map<string, number>();
  /** Status changes between listing and the re-read (an owner resuming a session). */
  statusNow = new Map<string, SweepSession["status"]>();

  constructor(list: SweepSession[]) {
    for (const s of list) this.sessions.set(s.id, s);
  }
  async list(limit: number) {
    this.calls.push("list");
    if (this.failList) throw new Error(`listing Managed Agents sessions: HTTP ${this.failList}`);
    const all = [...this.sessions.values()];
    return { sessions: all.slice(0, limit), malformed: this.malformed, truncated: all.length > limit };
  }
  async status(id: string) {
    this.calls.push(`status ${id}`);
    const fail = this.failStatus.get(id);
    if (fail) throw new Error(`reading a Managed Agents session: HTTP ${fail}`);
    const s = this.sessions.get(id);
    return s ? (this.statusNow.get(id) ?? s.status) : "gone";
  }
  async remove(id: string) {
    this.calls.push(`delete ${id}`);
    const fail = this.failRemove.get(id);
    if (fail) throw new Error(`deleting a Managed Agents session: HTTP ${fail}`);
    return this.sessions.delete(id) ? "deleted" : "gone";
  }
  deletes() {
    return this.calls.filter((c) => c.startsWith("delete "));
  }
}

function cloud() {
  const c = new FakeCloud();
  c.routes.set(`GET /repos/${PUBLIC}`, { full_name: PUBLIC, private: false, visibility: "public" });
  c.routes.set(`GET /repos/${PRIVATE}`, { full_name: PRIVATE, private: true, visibility: "private" });
  return c;
}

function deps(c: FakeCloud, sessions: SessionSweepApi | null, over: Partial<CleanupDeps> = {}): CleanupDeps {
  return {
    env: { GITHUB_TOKEN: "t", CLEANUP_APPLY: "true" },
    log: () => undefined,
    fetchImpl: c.fetch,
    gcpToken: async () => "gcp",
    now: () => NOW,
    readStack: async () => STACK,
    sessions,
    ...over,
  };
}

describe("sessionRepo", () => {
  it("reads the factory's repo metadata, lowercased", () => {
    expect(sessionRepo(session("a", { repo: "Anlinguist/Related" }), isRepoSlug)).toBe("anlinguist/related");
  });
  it.each([
    ["no repo metadata (not a factory session)", null],
    ["a repo that isn't a slug", "related"],
    ["a repo with a path in it", "anlinguist/../x"],
    ["an empty repo", ""],
  ])("is null for %s", (_n, repo) => {
    expect(sessionRepo(session("a", { repo }), isRepoSlug)).toBeNull();
  });
});

describe("sessionVerdict", () => {
  const unresumed = SESSION_RETENTION_HOURS_UNRESUMED;
  const resumable = SESSION_RETENTION_HOURS_RESUMABLE;

  it("never touches a public repo's session", () => {
    expect(sessionVerdict(session("a", { updatedAt: ago(10_000) }), true, NOW_MS)).toEqual({ kind: "public" });
  });

  it.each(["running", "rescheduling"] as const)("keeps a %s session, however old", (status) => {
    expect(sessionVerdict(session("a", { status, updatedAt: ago(10_000) }), false, NOW_MS)).toEqual({ kind: "keep", why: "running" });
  });

  it.each([
    ["a review", "reviewer", unresumed],
    ["an assessment", "assessor", unresumed],
    ["a plan", "planner", resumable],
    ["a build", "builder", resumable],
    ["a role this code doesn't know", "fixer", resumable],
    ["no role", "", resumable],
  ])("deletes %s only once strictly past its retention", (_n, role, hours) => {
    expect(sessionVerdict(session("a", { role, updatedAt: ago(hours) }), false, NOW_MS)).toEqual({ kind: "keep", why: "recent" });
    expect(sessionVerdict(session("a", { role, updatedAt: ago(hours + 0.01) }), false, NOW_MS)).toEqual({ kind: "delete" });
  });

  it.each(["idle", "terminated"] as const)("deletes an old %s session", (status) => {
    expect(sessionVerdict(session("a", { status, updatedAt: ago(resumable + 1), role: "builder" }), false, NOW_MS)).toEqual({ kind: "delete" });
  });

  it("keeps a session whose time can't be read, or is in the future", () => {
    expect(sessionVerdict(session("a", { updatedAt: "yesterday" }), false, NOW_MS)).toEqual({ kind: "keep", why: "unreadable time" });
    expect(sessionVerdict(session("a", { updatedAt: ago(-5) }), false, NOW_MS)).toEqual({ kind: "keep", why: "recent" });
  });
});

describe("cleanupStep: private repos' sessions", () => {
  it("deletes a private repo's finished session and leaves public, recent, running and foreign ones", async () => {
    const ws = new Workspace([
      session("sesn_private_old"),
      session("sesn_private_build", { role: "builder", updatedAt: ago(SESSION_RETENTION_HOURS_RESUMABLE + 1) }),
      session("sesn_private_recent", { updatedAt: ago(2) }),
      session("sesn_private_running", { status: "running", updatedAt: ago(500) }),
      session("sesn_public_old", { repo: PUBLIC, updatedAt: ago(5000) }),
      session("sesn_foreign", { repo: null, updatedAt: ago(5000) }),
    ]);
    const { report, markdown } = await cleanupStep(deps(cloud(), ws));
    expect(ws.deletes().sort()).toEqual(["delete sesn_private_build", "delete sesn_private_old"]);
    expect(report.sessions).toEqual({ configured: true, deleted: 2, kept: { recent: 1, running: 1 } });
    expect(report.failures).toEqual([]);
    expect(markdown).toContain("- Deleted private repos' Managed Agents sessions: 2");
  });

  it("treats a repo GitHub won't vouch for as private", async () => {
    const c = cloud();
    c.routes.delete(`GET /repos/${PRIVATE}`); // 404: what the factory's own token sees of a private repo
    c.routes.set("GET /repos/anlinguist/odd", { full_name: "anlinguist/odd", private: false, visibility: "internal" });
    c.routes.set("GET /repos/anlinguist/garbled", { private: "no" });
    c.failing.set("GET /repos/anlinguist/flaky", 500);
    const ws = new Workspace([
      session("sesn_404"),
      session("sesn_internal", { repo: "anlinguist/odd" }),
      session("sesn_garbled", { repo: "anlinguist/garbled" }),
      session("sesn_flaky", { repo: "anlinguist/flaky" }),
    ]);
    const { report } = await cleanupStep(deps(c, ws));
    expect(ws.deletes().sort()).toEqual(["delete sesn_404", "delete sesn_flaky", "delete sesn_garbled", "delete sesn_internal"]);
    expect(report.sessions.deleted).toBe(4);
  });

  it("asks GitHub once per repo", async () => {
    const c = cloud();
    const ws = new Workspace([session("s1"), session("s2"), session("s3", { repo: PUBLIC }), session("s4", { repo: "ANLINGUIST/RELATED" })]);
    await cleanupStep(deps(c, ws));
    expect(c.calls.filter((x) => x.method === "GET" && x.path.startsWith("/repos/")).map((x) => x.path).sort()).toEqual([`/repos/${PUBLIC}`, `/repos/${PRIVATE}`]);
  });

  it("re-reads before deleting: a session resumed since listing is kept, one already gone is left", async () => {
    const ws = new Workspace([session("sesn_resumed"), session("sesn_vanished"), session("sesn_due")]);
    ws.statusNow.set("sesn_resumed", "running");
    const list = ws.list.bind(ws);
    ws.list = async (limit) => {
      const out = await list(limit);
      ws.sessions.delete("sesn_vanished"); // deleted by hand between the listing and the apply
      return out;
    };
    const { report } = await cleanupStep(deps(cloud(), ws));
    expect(ws.deletes()).toEqual(["delete sesn_due"]);
    expect(report.sessions).toEqual({ configured: true, deleted: 1, kept: { running: 1 } });
    expect(report.failures).toEqual([]);
  });

  it("reports a failed deletion, carries on with the rest, and tries it again the next night", async () => {
    const ws = new Workspace([session("sesn_a"), session("sesn_b"), session("sesn_c")]);
    ws.failRemove.set("sesn_b", 500);
    ws.failStatus.set("sesn_c", 503);
    const first = await cleanupStep(deps(cloud(), ws));
    expect(first.report.sessions.deleted).toBe(1);
    expect(first.report.failures).toEqual(["deleting a Managed Agents session failed (HTTP 500)", "deleting a Managed Agents session failed (HTTP 503)"]);
    expect([...ws.sessions.keys()].sort()).toEqual(["sesn_b", "sesn_c"]);

    ws.failRemove.clear();
    ws.failStatus.clear();
    const second = await cleanupStep(deps(cloud(), ws));
    expect(second.report.sessions.deleted).toBe(2);
    expect(second.report.failures).toEqual([]);
    expect(ws.sessions.size).toBe(0);
  });

  it("fails the job when the listing fails, and deletes nothing", async () => {
    const ws = new Workspace([session("sesn_a")]);
    ws.failList = 401;
    const { report } = await cleanupStep(deps(cloud(), ws));
    expect(report.failures).toEqual(["listing Managed Agents sessions failed (HTTP 401)"]);
    expect(ws.deletes()).toEqual([]);
  });

  it("fails the job on sessions it can't read, since one could be private, but still sweeps the rest", async () => {
    const ws = new Workspace([session("sesn_a")]);
    ws.malformed = 2;
    const { report } = await cleanupStep(deps(cloud(), ws));
    expect(report.failures).toEqual(["listing Managed Agents sessions: 2 couldn't be read, so they can't be judged"]);
    expect(ws.deletes()).toEqual(["delete sesn_a"]);
  });

  it("fails the job past the listing limit, and sweeps what it listed", async () => {
    const ws = new Workspace(Array.from({ length: 3 }, (_, i) => session(`s${i}`, { repo: PUBLIC })));
    const list = ws.list.bind(ws);
    ws.list = async () => ({ ...(await list(2)), truncated: true });
    const { report } = await cleanupStep(deps(cloud(), ws));
    expect(report.failures).toEqual([`listing Managed Agents sessions: more than ${MAX_SESSIONS_LISTED}; the rest wait for a later run`]);
  });

  it("only plans in a dry run", async () => {
    const ws = new Workspace([session("sesn_a"), session("sesn_b")]);
    const { report, markdown } = await cleanupStep(deps(cloud(), ws, { env: { GITHUB_TOKEN: "t" } }));
    expect(report.mode).toBe("dry-run");
    expect(report.sessions.deleted).toBe(2);
    expect(ws.calls).toEqual(["list"]);
    expect(markdown).toContain("- Would delete private repos' Managed Agents sessions: 2");
  });

  it("deletes nothing while the factory is paused", async () => {
    const c = cloud();
    c.objects.set("globalhost-control/state.json", { body: JSON.stringify({ paused: true }), generation: 1 });
    const ws = new Workspace([session("sesn_a")]);
    const { report } = await cleanupStep(deps(c, ws));
    expect(report).toMatchObject({ mode: "dry-run", dryRunReason: "paused" });
    expect(ws.deletes()).toEqual([]);
  });

  it("counts deletions toward the cap, and deletes nothing above it", async () => {
    const ws = new Workspace(Array.from({ length: MAX_CHANGES_PER_RUN + 1 }, (_, i) => session(`s${i}`)));
    const { report } = await cleanupStep(deps(cloud(), ws));
    expect(report).toMatchObject({ overCap: true, planned: MAX_CHANGES_PER_RUN + 1 });
    expect(ws.deletes()).toEqual([]);
  });

  it("says so when the job has no federation for the sweep", async () => {
    const { report, markdown } = await cleanupStep(deps(cloud(), null));
    expect(report.sessions).toEqual({ configured: false, deleted: 0, kept: {} });
    expect(report.failures).toEqual([]);
    expect(markdown).toContain("not swept (this job has no Anthropic federation for the sweep)");
  });

  it("keeps repo names and session IDs out of the log and the summary", async () => {
    const ws = new Workspace([session("sesn_secretid1"), session("sesn_secretid2", { updatedAt: "garbage" })]);
    ws.failRemove.set("sesn_secretid1", 500);
    const lines: string[] = [];
    const { report, markdown } = await cleanupStep(deps(cloud(), ws, { log: (l) => lines.push(l) }));
    const everything = [...lines, markdown, ...report.failures, renderCleanupReport(report)].join("\n");
    for (const secret of ["related", "anlinguist", "sesn_", "secretid"]) expect(everything).not.toContain(secret);
  });
});

describe("sessionSweepFromEnv", () => {
  const full = { ANTHROPIC_ORGANIZATION_ID: "o", ANTHROPIC_FEDERATION_RULE_ID: "r", ANTHROPIC_SERVICE_ACCOUNT_ID: "s", ANTHROPIC_WORKSPACE_ID: "w" };
  it("is configured only with every federation ID", () => {
    expect(sessionSweepFromEnv(full, fetch)).not.toBeNull();
    for (const name of Object.keys(full)) expect(sessionSweepFromEnv({ ...full, [name]: "" }, fetch)).toBeNull();
    expect(sessionSweepFromEnv({}, fetch)).toBeNull();
  });
});
