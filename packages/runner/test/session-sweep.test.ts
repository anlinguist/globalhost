// The session sweep's Managed Agents calls over the real SDK (ADR-0022 §4), against response fixtures in the API's
// documented shapes: which requests go out (method, path, beta header) and how each answer is read.
import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { MANAGED_AGENTS_BETA } from "../src/auth.js";
import { SessionSweepError, sdkSessionSweepApi } from "../src/session-sweep.js";

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/sessions/${name}`, import.meta.url), "utf8"));
const ID = "sesn_011CZkZAtmR3yMPDzynEDxu7";

type Answer = { status: number; body: unknown };
interface Seen {
  method: string;
  url: URL;
  beta: string | null;
}

function client(answer: (req: Seen) => Answer) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: Seen = { method: init?.method ?? "GET", url: new URL(String(input instanceof Request ? input.url : input)), beta: new Headers(init?.headers).get("anthropic-beta") };
    seen.push(req);
    const a = answer(req);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const api = sdkSessionSweepApi(new Anthropic({ apiKey: "test-key", baseURL: "https://api.anthropic.com", fetch: fetchImpl, maxRetries: 0 }));
  return { api, seen };
}

const notFound = { status: 404, body: fixture("not-found.json") };

describe("sdkSessionSweepApi", () => {
  it("lists every page, archived sessions included, and counts what it can't read", async () => {
    const { api, seen } = client((req) => ({ status: 200, body: fixture(req.url.searchParams.get("page") === "page_cursor_2" ? "list-page-2.json" : "list-page-1.json") }));
    const out = await api.list(100);
    expect(out.truncated).toBe(false);
    expect(out.malformed).toBe(1); // a status this code doesn't know
    expect(out.sessions).toEqual([
      { id: ID, status: "idle", updatedAt: "2026-11-18T10:21:40.000Z", metadata: expect.objectContaining({ globalhost_repo: "example-owner/example-app", globalhost_role: "reviewer" }) },
      { id: "sesn_011CZnBuilderArchived", status: "terminated", updatedAt: "2026-11-10T09:12:00.000Z", metadata: expect.objectContaining({ globalhost_role: "builder" }) },
    ]);
    expect(seen.map((s) => [s.method, s.url.pathname])).toEqual([
      ["GET", "/v1/sessions"],
      ["GET", "/v1/sessions"],
    ]);
    expect(seen[0]!.url.searchParams.get("include_archived")).toBe("true");
    expect(seen.every((s) => s.beta?.includes(MANAGED_AGENTS_BETA))).toBe(true);
  });

  it("stops at the limit and says there were more", async () => {
    const { api, seen } = client(() => ({ status: 200, body: fixture("list-page-1.json") }));
    const out = await api.list(1);
    expect(out).toMatchObject({ truncated: true, malformed: 0 });
    expect(out.sessions).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it("deletes with DELETE /v1/sessions/{id} and the beta header", async () => {
    const { api, seen } = client(() => ({ status: 200, body: fixture("deleted.json") }));
    await expect(api.remove(ID)).resolves.toBe("deleted");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("DELETE");
    expect(seen[0]!.url.pathname).toBe(`/v1/sessions/${ID}`);
    expect(seen[0]!.beta).toContain(MANAGED_AGENTS_BETA);
  });

  it("reads a 404 on delete or retrieve as already gone", async () => {
    const { api } = client(() => notFound);
    await expect(api.remove(ID)).resolves.toBe("gone");
    await expect(api.status(ID)).resolves.toBe("gone");
  });

  it("re-reads a session's status", async () => {
    const session = (fixture("list-page-1.json") as { data: unknown[] }).data[0];
    const { api, seen } = client(() => ({ status: 200, body: session }));
    await expect(api.status(ID)).resolves.toBe("idle");
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.url.pathname).toBe(`/v1/sessions/${ID}`);
  });

  it.each([
    ["a delete answer about another session", "remove", { id: "sesn_other", type: "session_deleted" }],
    ["a delete answer of another type", "remove", { id: ID, type: "session" }],
    ["a retrieve answer about another session", "status", { id: "sesn_other", status: "idle" }],
    ["a retrieve answer with an unknown status", "status", { id: ID, status: "paused" }],
  ] as const)("refuses %s", async (_n, method, body) => {
    const { api } = client(() => ({ status: 200, body }));
    await expect(method === "remove" ? api.remove(ID) : api.status(ID)).rejects.toThrow(SessionSweepError);
  });

  it.each([
    [500, "listing"],
    [401, "listing"],
    [500, "deleting"],
    [409, "deleting"],
    [503, "reading"],
  ])("throws HTTP %d while %s with only the status in the message", async (status, what) => {
    const { api } = client(() => ({ status, body: { type: "error", error: { type: "api_error", message: `secret detail about example-owner/example-app ${ID}` } } }));
    const call = what === "listing" ? api.list(10) : what === "deleting" ? api.remove(ID) : api.status(ID);
    const err = await call.then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(SessionSweepError);
    expect(err!.message).toContain(`HTTP ${status}`);
    expect(err!.message).not.toContain("example-app");
    expect(err!.message).not.toContain(ID);
  });

  it.each(["../agents/x", "sesn_a/b", "", "sesn a"])("never sends a session ID outside its character set: %j", async (id) => {
    const { api, seen } = client(() => ({ status: 200, body: fixture("deleted.json") }));
    await expect(api.remove(id)).rejects.toThrow(SessionSweepError);
    await expect(api.status(id)).rejects.toThrow(SessionSweepError);
    expect(seen).toEqual([]);
  });
});
