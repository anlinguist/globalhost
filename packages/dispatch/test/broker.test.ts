// The token broker client (ADR-0022 §2): when it's used, what it sends, and what it refuses to accept back.
import { describe, expect, it } from "vitest";
import { BROKER_AUDIENCE, BROKER_BACKOFF_MS, BROKER_RETRIES, brokerInstallationToken, brokerUrl } from "../src/broker.js";
import { PUBLISH_PERMISSIONS, REVIEW_PERMISSIONS } from "../src/github.js";

const OIDC_URL = "https://pipelines.actions.githubusercontent.com/oidc/token?api-version=2.0";
const BROKER = "https://globalhost-token-broker-abc-uc.a.run.app";
const ENV = {
  GITHUB_REPOSITORY_ID: "338675328",
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runtime-bearer",
};

function fake(answer: (body: unknown) => Response = () => Response.json({})) {
  const calls: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const auth = new Headers(init.headers).get("authorization");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method: init.method ?? "GET", auth, body });
    if (url.startsWith("https://pipelines.actions.githubusercontent.com/")) return Response.json({ value: "oidc.jwt.value" });
    return answer(body);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (over: Record<string, unknown> = {}) => () =>
  Response.json({ token: "ghs_broker", expires_at: "2027-01-15T08:00:00Z", permissions: PUBLISH_PERMISSIONS, repository_id: "338675328", job: "dispatch", ...over });

describe("brokerUrl", () => {
  it("is off unless the variable is set (an unset repo variable renders as empty)", () => {
    expect(brokerUrl({})).toBeUndefined();
    expect(brokerUrl({ GLOBALHOST_TOKEN_BROKER_URL: "" })).toBeUndefined();
    expect(brokerUrl({ GLOBALHOST_TOKEN_BROKER_URL: "  " })).toBeUndefined();
    expect(brokerUrl({ GLOBALHOST_TOKEN_BROKER_URL: BROKER })?.href).toBe(`${BROKER}/`);
  });
  it.each(["http://broker.example", "not a url", "https://u:p@broker.example", "https://broker.example/?x=1", "file:///etc/passwd"])("refuses %s", (v) => {
    expect(() => brokerUrl({ GLOBALHOST_TOKEN_BROKER_URL: v })).toThrow(/GLOBALHOST_TOKEN_BROKER_URL/);
  });
});

describe("brokerInstallationToken", () => {
  it("sends the job's OIDC token (broker audience) and its job name, and returns the token", async () => {
    const f = fake(ok());
    const token = await brokerInstallationToken({ url: new URL(BROKER), job: "dispatch", expected: PUBLISH_PERMISSIONS, env: ENV, fetchImpl: f.fetchImpl });
    expect(token).toBe("ghs_broker");
    expect(new URL(f.calls[0]!.url).searchParams.get("audience")).toBe(BROKER_AUDIENCE);
    expect(f.calls[0]!.auth).toBe("Bearer runtime-bearer");
    expect(f.calls[1]).toEqual({ url: `${BROKER}/token`, method: "POST", auth: "Bearer oidc.jwt.value", body: { job: "dispatch" } });
  });

  it("accepts a token narrower than expected", async () => {
    const f = fake(ok({ job: "review", permissions: { issues: "write", metadata: "read" } }));
    expect(await brokerInstallationToken({ url: new URL(BROKER), job: "review", expected: REVIEW_PERMISSIONS, env: ENV, fetchImpl: f.fetchImpl })).toBe("ghs_broker");
  });

  it.each([
    ["another repository", { repository_id: "900000001" }, /another repository/],
    ["another job", { job: "review" }, /another job/],
    ["wider permissions", { permissions: { ...PUBLISH_PERMISSIONS, workflows: "write" } }, /wider/],
    ["a malformed answer", { token: 5 }, /malformed/],
  ])("refuses %s", async (_name, over, err) => {
    const f = fake(ok(over));
    await expect(brokerInstallationToken({ url: new URL(BROKER), job: "dispatch", expected: PUBLISH_PERMISSIONS, env: ENV, fetchImpl: f.fetchImpl })).rejects.toThrow(err);
  });

  it("refuses review permissions that include contents (the review token can't push)", async () => {
    const f = fake(ok({ job: "review" })); // PUBLISH_PERMISSIONS includes contents: write
    await expect(brokerInstallationToken({ url: new URL(BROKER), job: "review", expected: REVIEW_PERMISSIONS, env: ENV, fetchImpl: f.fetchImpl })).rejects.toThrow(/wider/);
  });

  it("reports a refusal by status only", async () => {
    const f = fake(() => Response.json({ error: "not_allowed" }, { status: 403 }));
    await expect(brokerInstallationToken({ url: new URL(BROKER), job: "dispatch", expected: PUBLISH_PERMISSIONS, env: ENV, fetchImpl: f.fetchImpl })).rejects.toThrow(
      "token broker refused the dispatch job: HTTP 403",
    );
  });

  describe("retries", () => {
    const sequence = (steps: (number | "throw")[]) => {
      let i = 0;
      return fake(() => {
        const step = steps[Math.min(i++, steps.length - 1)]!;
        if (step === "throw") throw new TypeError("fetch failed");
        return step === 200 ? ok()() : Response.json({ error: "x" }, { status: step });
      });
    };
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const run = (f: ReturnType<typeof fake>) =>
      brokerInstallationToken({ url: new URL(BROKER), job: "dispatch", expected: PUBLISH_PERMISSIONS, env: ENV, fetchImpl: f.fetchImpl, sleep });
    const brokerCalls = (f: ReturnType<typeof fake>) => f.calls.filter((c) => c.url === `${BROKER}/token`).length;

    it("retries 429, 5xx and network errors with growing, jittered backoff, then succeeds", async () => {
      sleeps.length = 0;
      const f = sequence([503, 429, "throw", 200]);
      expect(await run(f)).toBe("ghs_broker");
      expect(brokerCalls(f)).toBe(4);
      expect(sleeps).toHaveLength(3);
      expect(sleeps[0]).toBeGreaterThanOrEqual(BROKER_BACKOFF_MS);
      expect(sleeps[0]).toBeLessThan(2 * BROKER_BACKOFF_MS);
      expect(sleeps[2]).toBeGreaterThanOrEqual(4 * BROKER_BACKOFF_MS);
    });

    it("gives up after BROKER_RETRIES retries", async () => {
      const f = sequence([502]);
      await expect(run(f)).rejects.toThrow(`token broker unavailable for the dispatch job after ${BROKER_RETRIES + 1} attempts: HTTP 502`);
      expect(brokerCalls(f)).toBe(BROKER_RETRIES + 1);
    });

    it.each([400, 401, 403, 404])("never retries a %i refusal", async (status) => {
      const f = sequence([status, 200]);
      await expect(run(f)).rejects.toThrow(`HTTP ${status}`);
      expect(brokerCalls(f)).toBe(1);
    });
  });

  it("needs the job's repository id and an OIDC token", async () => {
    const f = fake(ok());
    await expect(brokerInstallationToken({ url: new URL(BROKER), job: "dispatch", expected: PUBLISH_PERMISSIONS, env: { ...ENV, GITHUB_REPOSITORY_ID: "" }, fetchImpl: f.fetchImpl })).rejects.toThrow(/GITHUB_REPOSITORY_ID/);
    await expect(
      brokerInstallationToken({ url: new URL(BROKER), job: "dispatch", expected: PUBLISH_PERMISSIONS, env: { GITHUB_REPOSITORY_ID: "1" }, fetchImpl: f.fetchImpl }),
    ).rejects.toThrow(/id-token: write/);
  });
});
