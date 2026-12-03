// The sender side of push notifications (ADR-0027): off unless GLOBALHOST_NOTIFY_URL is set, a fresh OIDC token with
// the notify audience, a body of a kind and numbers only, factory.yaml's `none` respected, and never a thrown error.
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { dispatchStep, type DispatchDeps } from "../src/dispatch.js";
import { notifyOwner, notifyUrl, publishNotification, releaseNotifications, reviewNotification, MAX_RELEASE_NOTIFICATIONS } from "../src/notify.js";
import { FakeCloud, REPO, STRANGER, registry } from "./fakes.js";

const OIDC = "https://oidc.example/token";
const ON = { GLOBALHOST_NOTIFY_URL: "https://mcp.example", ACTIONS_ID_TOKEN_REQUEST_URL: OIDC, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runtime-bearer" };
const PLAN = { v: 1, kind: "plan_ready", number: 57 } as const;

function recorder(answer: (url: URL, init: RequestInit) => Response | Promise<Response> = () => new Response(JSON.stringify({ sent: 1 }), { status: 200 })) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), init });
    if (url.origin === "https://oidc.example") return Response.json({ value: `oidc-for-${url.searchParams.get("audience")}` });
    return answer(url, init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("notifyOwner", () => {
  it("does nothing at all while GLOBALHOST_NOTIFY_URL is unset", async () => {
    const r = recorder();
    const logs: string[] = [];
    expect(await notifyOwner(PLAN, { env: { ACTIONS_ID_TOKEN_REQUEST_URL: OIDC, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" }, log: (l) => logs.push(l), fetchImpl: r.fetchImpl })).toBe("off");
    expect(await notifyOwner(PLAN, { env: { GLOBALHOST_NOTIFY_URL: "  " }, log: (l) => logs.push(l), fetchImpl: r.fetchImpl })).toBe("off");
    expect(r.calls).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("posts the kind and number with a fresh OIDC token for the notify audience, never the broker's", async () => {
    const r = recorder();
    expect(await notifyOwner(PLAN, { env: ON, log: () => undefined, fetchImpl: r.fetchImpl })).toBe("sent");
    expect(r.calls.map((c) => c.url)).toEqual([`${OIDC}?audience=globalhost-notify`, "https://mcp.example/notify"]);
    const post = r.calls[1]!.init;
    expect(post.method).toBe("POST");
    expect(post.redirect).toBe("error");
    expect(new Headers(post.headers).get("authorization")).toBe("Bearer oidc-for-globalhost-notify");
    expect(JSON.parse(String(post.body))).toEqual({ v: 1, kind: "plan_ready", number: 57 });
  });

  it("skips a tier set to none in factory.yaml, and still sends digest tiers (no digest exists yet)", async () => {
    const r = recorder();
    const notifications = { blocking: "push", previews: "none", routine: "digest" } as const;
    expect(await notifyOwner({ v: 1, kind: "pr_opened", number: 3 }, { env: ON, log: () => undefined, notifications, fetchImpl: r.fetchImpl })).toBe("skipped");
    expect(r.calls).toEqual([]);
    expect(await notifyOwner({ v: 1, kind: "deployed", number: 3 }, { env: ON, log: () => undefined, notifications, fetchImpl: r.fetchImpl })).toBe("sent");
    expect(await notifyOwner(PLAN, { env: ON, log: () => undefined, notifications: { ...notifications, blocking: "none" }, fetchImpl: r.fetchImpl })).toBe("skipped");
  });

  it("never throws: a refusal, a network error, or no OIDC token is one log line", async () => {
    const logs: string[] = [];
    const refused = recorder(() => new Response('{"error":"forbidden"}', { status: 403 }));
    expect(await notifyOwner(PLAN, { env: ON, log: (l) => logs.push(l), fetchImpl: refused.fetchImpl })).toBe("failed");
    const down = recorder(() => {
      throw new TypeError("fetch failed");
    });
    expect(await notifyOwner(PLAN, { env: ON, log: (l) => logs.push(l), fetchImpl: down.fetchImpl })).toBe("failed");
    const noOidc = recorder();
    expect(await notifyOwner(PLAN, { env: { GLOBALHOST_NOTIFY_URL: "https://mcp.example" }, log: (l) => logs.push(l), fetchImpl: noOidc.fetchImpl })).toBe("failed");
    expect(noOidc.calls).toEqual([]);
    expect(logs).toEqual(["notify: plan_ready #57: HTTP 403", "notify: plan_ready #57 not sent (TypeError)", "notify: plan_ready #57 not sent (Error)"]);
    // The response body never reaches the log.
    expect(logs.join("\n")).not.toContain("forbidden");
  });

  it("gives up on a hung OIDC token request or a hung POST within its deadline, and says so in one line", async () => {
    const hang = (stall: (url: URL) => boolean) => {
      const seen: Array<AbortSignal | null | undefined> = [];
      const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        seen.push(init.signal);
        // Never resolves, and ignores the signal: only the deadline can end the wait.
        if (stall(url)) return new Promise<Response>(() => undefined);
        if (url.origin === "https://oidc.example") return Response.json({ value: "t" });
        return new Response("{}", { status: 200 });
      }) as typeof fetch;
      return { fetchImpl, seen };
    };
    for (const which of ["https://oidc.example", "https://mcp.example"]) {
      const logs: string[] = [];
      const h = hang((u) => u.origin === which);
      const started = Date.now();
      expect(await notifyOwner(PLAN, { env: ON, log: (l) => logs.push(l), fetchImpl: h.fetchImpl, timeoutMs: 50 })).toBe("failed");
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(logs).toEqual(["notify: plan_ready #57 not sent (TimeoutError)"]);
      // Every call carries the abort signal, so a real fetch is cancelled too.
      expect(h.seen.every((sig) => sig instanceof AbortSignal && sig.aborted)).toBe(true);
    }
  });

  it.each(["http://mcp.example", "https://user:pw@mcp.example", "https://mcp.example/notify", "https://mcp.example?x=1", "not a url"])(
    "refuses GLOBALHOST_NOTIFY_URL=%s without calling anything",
    async (value) => {
      const r = recorder();
      expect(await notifyOwner(PLAN, { env: { ...ON, GLOBALHOST_NOTIFY_URL: value }, log: () => undefined, fetchImpl: r.fetchImpl })).toBe("failed");
      expect(r.calls).toEqual([]);
    },
  );

  it("accepts a bare origin, with or without a trailing slash", () => {
    expect(notifyUrl({ GLOBALHOST_NOTIFY_URL: "https://mcp.globalhost.ai" })?.toString()).toBe("https://mcp.globalhost.ai/notify");
    expect(notifyUrl({ GLOBALHOST_NOTIFY_URL: "https://mcp.globalhost.ai/" })?.toString()).toBe("https://mcp.globalhost.ai/notify");
  });

  it("refuses a request that carries text, even if a caller's types were bypassed", async () => {
    const r = recorder();
    const bad = { ...PLAN, title: "hi" } as unknown as typeof PLAN;
    expect(await notifyOwner(bad, { env: ON, log: () => undefined, fetchImpl: r.fetchImpl })).toBe("failed");
    expect(r.calls).toEqual([]);
  });
});

describe("what each step announces", () => {
  it("the publisher", () => {
    const ctx = { issue: 12, target: 12, steering: false };
    expect(publishNotification({ outcome: "planned" }, ctx)).toEqual({ v: 1, kind: "plan_ready", number: 12 });
    expect(publishNotification({ outcome: "blocked" }, { issue: 12, target: 30, steering: true })).toEqual({ v: 1, kind: "blocked", number: 30 });
    expect(publishNotification({ outcome: "pr", pullRequest: 30 }, ctx)).toEqual({ v: 1, kind: "pr_opened", number: 30 });
    expect(publishNotification({ outcome: "pr", pullRequest: 30 }, { issue: 12, target: 30, steering: true })).toEqual({ v: 1, kind: "pr_updated", number: 30 });
    expect(publishNotification({ outcome: "failed" }, ctx)).toEqual({ v: 1, kind: "run_failed", number: 12 });
    expect(publishNotification({ outcome: "rejected" }, { issue: 12, target: 30, steering: true })).toEqual({ v: 1, kind: "run_failed", number: 30 });
    expect(publishNotification({ outcome: "pr" }, ctx)).toBeUndefined();
  });

  it("the reviewer", () => {
    expect(reviewNotification(30, "escalate")).toEqual({ v: 1, kind: "review_posted", number: 30, verdict: "escalate" });
  });

  it("the release observer: confirmed or failed only, a few PRs at most", () => {
    expect(releaseNotifications("succeeded", [30])).toEqual([{ v: 1, kind: "deployed", number: 30 }]);
    expect(releaseNotifications("failed", [30, 31])).toEqual([
      { v: 1, kind: "deploy_failed", number: 30 },
      { v: 1, kind: "deploy_failed", number: 31 },
    ]);
    expect(releaseNotifications("pending", [30])).toEqual([]);
    expect(releaseNotifications("unverified", [30])).toEqual([]);
    expect(releaseNotifications("succeeded", [1, 2, 3, 4, 5])).toHaveLength(MAX_RELEASE_NOTIFICATIONS);
  });
});

describe("the dispatcher's call sites", () => {
  const env = { GLOBALHOST_ACTION: "start", GLOBALHOST_ROLE: "builder", GLOBALHOST_ISSUE: "12", GLOBALHOST_APP_SLUG: "globalhost-ai", GITHUB_RUN_ID: "1", RUNNER_TEMP: tmpdir() };
  const sent: unknown[] = [];
  const deps = (cloud: FakeCloud, extra: Record<string, string>): DispatchDeps => {
    sent.length = 0;
    return {
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "read-token", ...env, ...extra },
      registry,
      log: () => undefined,
      // Records what was posted to /notify (the fake's raw routes don't keep bodies), then answers from the fake.
      fetchImpl: (async (input: string | URL, init: RequestInit = {}) => {
        if (String(input) === "https://mcp.example/notify") sent.push(JSON.parse(String(init.body)));
        return cloud.fetch(input, init);
      }) as typeof fetch,
      gcpToken: async () => "gcp-token",
      appToken: async () => "app-token",
    };
  };
  const notifyCalls = (cloud: FakeCloud) => cloud.calls.filter((c) => c.path === "https://mcp.example/notify");

  it("a factory error is announced as run_failed on the PR, after the failure comment", async () => {
    const cloud = new FakeCloud();
    cloud.routes.set(`GET /repos/${REPO}/issues/comments/555`, { id: 555, body: "push to main", user: STRANGER });
    cloud.raw.set(`GET ${OIDC}?audience=globalhost-notify`, () => Response.json({ value: "oidc" }));
    cloud.raw.set("POST https://mcp.example/notify", () => Response.json({ sent: 1, failed: 0, removed: 0 }));
    await expect(dispatchStep(deps(cloud, { ...ON, GLOBALHOST_ACTION: "resume", GLOBALHOST_PR: "30", GLOBALHOST_COMMENT: "555" }))).rejects.toThrow(/not by an owner/);
    expect(notifyCalls(cloud)).toHaveLength(1);
    expect(sent).toEqual([{ v: 1, kind: "run_failed", number: 30 }]);
    const paths = cloud.calls.map((c) => c.path);
    expect(paths.findIndex((p) => p.endsWith("/issues/30/comments"))).toBeLessThan(paths.indexOf("https://mcp.example/notify"));
  });

  it("a refusal (paused) answers the owner's own action and announces nothing", async () => {
    const cloud = new FakeCloud();
    cloud.objects.set("globalhost-control/state.json", { body: '{"paused":true}', generation: 1 });
    expect(await dispatchStep(deps(cloud, ON))).toBeUndefined();
    expect(notifyCalls(cloud)).toEqual([]);
  });

  it("still announces a factory error when the failure comment itself can't be posted", async () => {
    const cloud = new FakeCloud();
    cloud.routes.set(`GET /repos/${REPO}/issues/comments/555`, { id: 555, body: "x", user: STRANGER });
    cloud.failing.set(`POST /repos/${REPO}/issues/30/comments`, 502);
    cloud.raw.set(`GET ${OIDC}?audience=globalhost-notify`, () => Response.json({ value: "oidc" }));
    cloud.raw.set("POST https://mcp.example/notify", () => Response.json({ sent: 1, failed: 0, removed: 0 }));
    await expect(dispatchStep(deps(cloud, { ...ON, GLOBALHOST_ACTION: "resume", GLOBALHOST_PR: "30", GLOBALHOST_COMMENT: "555" }))).rejects.toThrow(/not by an owner/);
    expect(sent).toEqual([{ v: 1, kind: "run_failed", number: 30 }]);
  });

  it("a failed notification doesn't change the step's result", async () => {
    const cloud = new FakeCloud();
    cloud.routes.set(`GET /repos/${REPO}/issues/comments/555`, { id: 555, body: "x", user: STRANGER });
    cloud.raw.set(`GET ${OIDC}?audience=globalhost-notify`, () => Response.json({ value: "oidc" }));
    cloud.raw.set("POST https://mcp.example/notify", () => new Response("{}", { status: 503 }));
    await expect(dispatchStep(deps(cloud, { ...ON, GLOBALHOST_ACTION: "resume", GLOBALHOST_PR: "30", GLOBALHOST_COMMENT: "555" }))).rejects.toThrow(/not by an owner/);
  });
});
