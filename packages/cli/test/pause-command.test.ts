// `globalhost pause` / `resume`: the public mirror first, then state.json; a failed mirror write leaves
// state.json alone, and a failed resume puts the mirror back to paused (ADR-0021 §7).
import { describe, expect, it } from "vitest";
import { pauseCommand } from "../src/pause-command.js";

interface Call {
  method: string;
  url: string;
  body?: string;
  cacheControl?: string | null;
}

function fakeGcs(opts: { mirrorStatus?: number; stateWriteStatus?: number; state?: object } = {}) {
  const calls: Call[] = [];
  let state = JSON.stringify(opts.state ?? { paused: false, other: 1 });
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    calls.push({ method, url: url.toString(), body: typeof init.body === "string" ? init.body : undefined, cacheControl: headers.get("cache-control") });
    if (method === "PUT" && url.pathname === "/globalhost-public/pause.json") return new Response(null, { status: opts.mirrorStatus ?? 200 });
    if (method === "GET" && url.pathname === "/storage/v1/b/globalhost-control/o/state.json") {
      if (url.searchParams.get("alt") === "media") return new Response(state);
      return Response.json({ generation: "5" });
    }
    if (method === "POST" && url.pathname === "/upload/storage/v1/b/globalhost-control/o") {
      if (opts.stateWriteStatus && opts.stateWriteStatus !== 200) return new Response(null, { status: opts.stateWriteStatus });
      state = String(init.body);
      return Response.json({});
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, fetchImpl, state: () => JSON.parse(state) as Record<string, unknown> };
}

async function run(argv: string[], gcs: ReturnType<typeof fakeGcs>) {
  let out = "";
  let err = "";
  const code = await pauseCommand(argv, {
    out: (t) => (out += t),
    err: (t) => (err += t),
    token: async () => "owner-token",
    fetchImpl: gcs.fetchImpl,
    sleep: async () => undefined,
  });
  return { code, out, err };
}

const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${new URL(c.url).pathname}${c.body ? ` ${c.body.trim()}` : ""}`);

describe("globalhost pause / resume", () => {
  it("pause writes the mirror (no-store) before state.json and keeps the rest of the state", async () => {
    const gcs = fakeGcs();
    const r = await run(["pause"], gcs);
    expect(r.code).toBe(0);
    const w = writes(gcs.calls);
    expect(w[0]).toBe('PUT /globalhost-public/pause.json {"paused":true}');
    expect(w[1]).toMatch(/^POST \/upload\/storage\/v1\/b\/globalhost-control\/o /);
    expect(gcs.calls.find((c) => c.method === "PUT")?.cacheControl).toBe("no-store");
    expect(gcs.state()).toMatchObject({ paused: true, other: 1 });
  });

  it("resume writes the mirror then state.json", async () => {
    const gcs = fakeGcs({ state: { paused: true } });
    expect((await run(["resume"], gcs)).code).toBe(0);
    expect(writes(gcs.calls)[0]).toBe('PUT /globalhost-public/pause.json {"paused":false}');
    expect(gcs.state().paused).toBe(false);
  });

  it("refuses to touch state.json when the mirror can't be written", async () => {
    const gcs = fakeGcs({ mirrorStatus: 403 });
    const r = await run(["pause"], gcs);
    expect(r.code).toBe(1);
    expect(r.err).toContain("couldn't write gs://globalhost-public/pause.json (HTTP 403)");
    expect(gcs.calls.filter((c) => c.url.includes("globalhost-control"))).toEqual([]);
    expect(gcs.calls.filter((c) => c.method === "PUT")).toHaveLength(3);
  });

  it("puts the mirror back to paused when a resume can't write state.json", async () => {
    const gcs = fakeGcs({ state: { paused: true }, stateWriteStatus: 500 });
    const r = await run(["resume"], gcs);
    expect(r.code).toBe(1);
    expect(r.err).toContain("stays paused");
    const puts = gcs.calls.filter((c) => c.method === "PUT").map((c) => c.body?.trim());
    expect(puts).toEqual(['{"paused":false}', '{"paused":true}']);
    expect(gcs.state().paused).toBe(true);
  });

  it("takes no arguments", async () => {
    expect((await run(["pause", "now"], fakeGcs())).code).toBe(2);
  });
});
