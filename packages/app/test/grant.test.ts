// The grant's refresh discipline (ADR-0030 §3): the MCP server treats a rotated-out refresh token coming back as theft
// and wipes the owner's GitHub sign-in, so the app must present each refresh token at most once, whatever happens.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_GRANT_S, REFRESH_MARGIN_S } from "../src/worker/grant.js";
import { MCP, SAME_ORIGIN, connect, jsonResp, makeHarness, ownerClaims, rpcText, tokenBody, type Harness } from "./helpers.js";

let h: Harness;
let t0: number;
beforeEach(async () => {
  t0 = Date.now();
  vi.useFakeTimers({ now: t0, toFake: ["Date"] });
  h = await makeHarness();
  await connect(h, 1);
});
afterEach(() => vi.useRealTimers());

const advance = (s: number) => vi.setSystemTime(Date.now() + s * 1000);

async function tool(name = "inbox"): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await h.fetch("/api/tool", {
    method: "POST",
    headers: SAME_ORIGIN,
    body: JSON.stringify({ name, arguments: {} }),
    jwt: await h.team.sign(ownerClaims(Math.floor(Date.now() / 1000))),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

/** Fails the test unless the grant was marked in flight (and persisted) before the refresh request went out. */
function assertMarked(): void {
  const g = h.storage.map.get("grant") as { inFlight?: boolean } | undefined;
  if (g?.inFlight !== true) throw new Error("a refresh went out before the grant was marked in flight");
}

/** A fake MCP that rotates refresh tokens like packages/mcp and fails the test on any reuse. */
function rotatingMcp(): { refreshes: string[] } {
  const live = { refresh: String(tokenBody(1).refresh_token), access: String(tokenBody(1).access_token), n: 1 };
  const used = new Set<string>();
  const refreshes: string[] = [];
  h.setMcp((path, init) => {
    if (path === "/token") {
      const f = new URLSearchParams(String(init.body));
      const rt = f.get("refresh_token")!;
      refreshes.push(rt);
      assertMarked();
      if (used.has(rt)) throw new Error("a rotated-out refresh token was presented again");
      if (rt !== live.refresh) return jsonResp({ error: "invalid_grant" }, 400);
      used.add(rt);
      live.n++;
      const b = tokenBody(live.n);
      live.refresh = String(b.refresh_token);
      live.access = String(b.access_token);
      return jsonResp(b);
    }
    const auth = new Headers(init.headers).get("authorization");
    if (auth !== `Bearer ${live.access}`) return new Response(JSON.stringify({ error: "invalid_token" }), { status: 401 });
    return rpcText(String(init.body), "ok");
  });
  return { refreshes };
}

describe("refresh", () => {
  it("uses the access token until it nears expiry, then refreshes once and rotates", async () => {
    const m = rotatingMcp();
    expect((await tool()).status).toBe(200);
    expect(m.refreshes).toEqual([]);
    advance(3600 - REFRESH_MARGIN_S + 1);
    expect((await tool()).status).toBe(200);
    expect(m.refreshes).toEqual([tokenBody(1).refresh_token]);
    expect((await tool()).status).toBe(200);
    advance(3600);
    expect((await tool()).status).toBe(200);
    expect(m.refreshes).toEqual([tokenBody(1).refresh_token, tokenBody(2).refresh_token]);
  });

  it("is single-flight: concurrent calls share one refresh", async () => {
    const m = rotatingMcp();
    advance(3600);
    const results = await Promise.all(Array.from({ length: 8 }, () => tool()));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(m.refreshes).toHaveLength(1);
  });

  for (const [name, answer] of [
    ["a network error", () => Promise.reject(new TypeError("network"))],
    ["a 5xx", () => new Response("upstream", { status: 502 })],
    ["a 200 it can't read", () => new Response("{not json", { status: 200 })],
    ["a 200 with the wrong shape", () => jsonResp({ access_token: "x" })],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } })],
    ["a 4xx without an OAuth error", () => new Response("nope", { status: 400 })],
  ] as const) {
    it(`after ${name}, drops the grant instead of presenting the token again`, async () => {
      const presented: string[] = [];
      const marked: boolean[] = [];
      h.setMcp((path, init) => {
        if (path === "/token") {
          presented.push(new URLSearchParams(String(init.body)).get("refresh_token")!);
          marked.push((h.storage.map.get("grant") as { inFlight?: boolean } | undefined)?.inFlight === true);
          return answer();
        }
        return rpcText(String(init.body), "ok");
      });
      advance(3600);
      expect(await tool()).toEqual({ status: 401, body: { ok: false, error: "not_connected", reason: "uncertain" } });
      // Every later call asks to reconnect; none presents the token again.
      expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "none" });
      expect(presented).toHaveLength(1);
      // Marked before it went out, so an eviction during the request would also have dropped it.
      expect(marked).toEqual([true]);
    });
  }

  it("a session read during a refresh waits for it and says connected, never 'not connected' over a live grant", async () => {
    advance(3600);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let sent!: () => void;
    const tokenSent = new Promise<void>((r) => (sent = r));
    let refreshes = 0;
    h.setMcp(async (path, init) => {
      if (path === "/token") {
        refreshes++;
        sent();
        await gate;
        return jsonResp(tokenBody(2));
      }
      return rpcText(String(init.body), "ok");
    });
    const call = tool();
    await tokenSent;
    const session = h.fetch("/api/session", { jwt: await h.team.sign(ownerClaims(Math.floor(Date.now() / 1000))) }).then((r) => r.json());
    release();
    expect((await call).status).toBe(200);
    expect(await session).toMatchObject({ connected: true });
    expect(refreshes).toBe(1);
  });

  it("an eviction while the refresh is out leaves the mark behind, and the next start sends nothing", async () => {
    let atRequest: unknown;
    let tokenCalls = 0;
    h.setMcp((path, init) => {
      if (path === "/token") {
        tokenCalls++;
        // What storage holds while the request is out: all that survives if the object is evicted now.
        atRequest = structuredClone(h.storage.map.get("grant"));
        throw new Error("evicted");
      }
      return rpcText(String(init.body), "ok");
    });
    advance(3600);
    await tool();
    expect(tokenCalls).toBe(1);
    // The eviction: the drop after the error never ran; storage is as it was when the request went out.
    h.storage.map.set("grant", atRequest);
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "uncertain" });
    expect(tokenCalls).toBe(1);
    expect(h.storage.map.has("grant")).toBe(false);
  });

  it("near the cap, takes a short access token and uses it up instead of refreshing again", async () => {
    const m = rotatingMcp();
    // The server caps the access token at the grant's end: here 45 seconds after this refresh.
    advance(MAX_GRANT_S - 45);
    h.setMcp((path, init) => {
      if (path === "/token") {
        m.refreshes.push(new URLSearchParams(String(init.body)).get("refresh_token")!);
        assertMarked();
        return jsonResp(tokenBody(2, 45));
      }
      return rpcText(String(init.body), "ok");
    });
    expect((await tool()).status).toBe(200);
    advance(20);
    expect((await tool()).status).toBe(200);
    advance(20);
    expect((await tool()).status).toBe(200);
    expect(m.refreshes).toHaveLength(1);
    advance(5);
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "expired" });
  });

  it("counts its 8 hours from before the code exchange, so they end no later than the server's", async () => {
    await h.fetch("/api/disconnect", { method: "POST", headers: SAME_ORIGIN, body: "{}" });
    const r = await h.fetch("/api/connect", { method: "POST", headers: SAME_ORIGIN, body: "{}" });
    const cookie = /__Host-ghost-flow=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!;
    const state = new URL(((await r.json()) as { authorizeUrl: string }).authorizeUrl).searchParams.get("state")!;
    const before = Math.floor(Date.now() / 1000);
    h.setMcp((path) => {
      // The server records its exchange time while the request is out; the answer arrives later.
      advance(5);
      return path === "/token" ? jsonResp(tokenBody(1)) : new Response(null, { status: 500 });
    });
    const cb = await h.fetch(`/oauth/callback?code=${"c".repeat(43)}&state=${state}&iss=${encodeURIComponent(MCP)}`, { headers: { cookie: `__Host-ghost-flow=${cookie}` } });
    expect(cb.status).toBe(303);
    expect(await (await h.fetch("/api/session")).json()).toEqual({ connected: true, connectedAt: before, endsAt: before + MAX_GRANT_S });
  });

  it("a definite refusal ends the grant", async () => {
    h.setMcp((path) => (path === "/token" ? jsonResp({ error: "invalid_grant", error_description: "x" }, 400) : new Response(null, { status: 500 })));
    advance(3600);
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "refresh_failed" });
  });

  it("the server's own slow_down leaves the grant (it never looked at the token) and doesn't loop", async () => {
    let n = 0;
    h.setMcp((path, init) => {
      if (path === "/token") {
        n++;
        return n === 1 ? jsonResp({ error: "slow_down", error_description: "Too many failed requests." }, 429) : jsonResp(tokenBody(2));
      }
      return rpcText(String(init.body), "ok");
    });
    advance(3600);
    expect((await tool()).status).toBe(502);
    expect((await tool()).status).toBe(200);
    expect(n).toBe(2);
  });

  it("an in-flight mark found later (evicted mid-refresh) drops the grant without a request", async () => {
    const g = h.storage.map.get("grant") as Record<string, unknown>;
    h.storage.map.set("grant", { ...g, inFlight: true });
    h.setMcp(() => {
      throw new Error("must not call MCP");
    });
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "uncertain" });
    expect(h.storage.map.has("grant")).toBe(false);
  });

  it("ends the grant 8 hours after connecting, without refreshing", async () => {
    const m = rotatingMcp();
    advance(MAX_GRANT_S - 60);
    expect((await tool()).status).toBe(200);
    advance(120);
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "expired" });
    // The refreshes before the cap are the only ones.
    expect(new Set(m.refreshes).size).toBe(m.refreshes.length);
  });
});

describe("a 401 from /mcp", () => {
  it("drops the grant (revoked or replaced at the server) and never refreshes", async () => {
    let tokenCalls = 0;
    h.setMcp((path) => {
      if (path === "/token") tokenCalls++;
      return new Response(JSON.stringify({ error: "invalid_token" }), { status: 401 });
    });
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "revoked" });
    expect((await tool()).body).toMatchObject({ error: "not_connected", reason: "none" });
    expect(tokenCalls).toBe(0);
  });
});

describe("answers from /mcp", () => {
  it("refuses a JSON-RPC answer for another request id, an RPC error, or junk", async () => {
    for (const make of [
      () => jsonResp({ jsonrpc: "2.0", id: "other", result: { content: [{ type: "text", text: "x" }] } }),
      (body: string) => jsonResp({ jsonrpc: "2.0", id: (JSON.parse(body) as { id: string }).id, error: { code: -32602, message: "Unknown tool" } }),
      () => new Response("<html>", { status: 200 }),
      () => new Response("x".repeat(300_000), { status: 200 }),
      () => new Response(null, { status: 500 }),
    ]) {
      h.setMcp((path, init) => make(String(init.body)));
      const r = await tool();
      expect(r.status).toBe(502);
      expect(r.body).toMatchObject({ ok: false, error: "upstream" });
    }
  });

  it("passes isError through and keeps text items only", async () => {
    h.setMcp((path, init) =>
      jsonResp({
        jsonrpc: "2.0",
        id: (JSON.parse(String(init.body)) as { id: string }).id,
        result: { content: [{ type: "text", text: "Invalid arguments for item." }, { type: "image", data: "x" }], isError: true },
      }),
    );
    expect((await tool("item")).body).toEqual({ ok: true, text: "Invalid arguments for item.", isError: true });
  });
});

describe("disconnect", () => {
  const disconnect = async () => {
    const r = await h.fetch("/api/disconnect", { method: "POST", headers: SAME_ORIGIN, body: "{}", jwt: await h.team.sign(ownerClaims(Math.floor(Date.now() / 1000))) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const session = async () => (await h.fetch("/api/session", { jwt: await h.team.sign(ownerClaims(Math.floor(Date.now() / 1000))) })).json();

  it("forgets the grant and revokes it at the MCP server with the refresh token, never at /token", async () => {
    const seen: Array<{ path: string; grantAtCall: boolean; body: URLSearchParams; ct: string | null }> = [];
    h.setMcp((path, init) => {
      seen.push({ path, grantAtCall: h.storage.map.has("grant"), body: new URLSearchParams(String(init.body)), ct: new Headers(init.headers).get("content-type") });
      return new Response(null, { status: 200 });
    });
    expect(await disconnect()).toEqual({ status: 200, body: { ok: true, revoked: true } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe("/revoke");
    // Local state goes first, before the request leaves.
    expect(seen[0]!.grantAtCall).toBe(false);
    expect(seen[0]!.ct).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(seen[0]!.body)).toEqual({ token: String(tokenBody(1).refresh_token), token_type_hint: "refresh_token", client_id: "ghost-app" });
    expect(await session()).toEqual({ connected: false });
    expect(h.logs.some((l) => l.step === "disconnect" && l.reason === "revoked")).toBe(true);
  });

  it("always forgets the grant locally, whatever the server answers or if it can't be reached", async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => new Response(null, { status: 500 }),
      () => jsonResp({ error: "invalid_client" }, 401),
      () => Promise.reject(new Error("network")),
    ];
    for (const answer of answers) {
      await connect(h, 1);
      h.setMcp(answer);
      expect(await disconnect()).toEqual({ status: 200, body: { ok: true, revoked: false } });
      expect(h.storage.map.has("grant")).toBe(false);
      expect(await session()).toEqual({ connected: false });
    }
  });

  it("sends nothing when there's no grant", async () => {
    h.setMcp(() => new Response(null, { status: 200 }));
    await disconnect();
    const before = h.mcpCalls.length;
    expect(await disconnect()).toEqual({ status: 200, body: { ok: true, revoked: false } });
    expect(h.mcpCalls.length).toBe(before);
  });

  it("a stored grant that can't be read or opened is still wiped, and the owner still disconnected (no revoke, no 500)", async () => {
    h.setMcp(() => new Response(null, { status: 200 }));
    // Ciphertext that doesn't open under the key.
    const g = h.storage.map.get("grant") as Record<string, unknown>;
    h.storage.map.set("grant", { ...g, ct: "AAAA" });
    let before = h.mcpCalls.length;
    expect(await disconnect()).toEqual({ status: 200, body: { ok: true, revoked: false } });
    expect(h.storage.map.has("grant")).toBe(false);
    expect(h.mcpCalls.length).toBe(before);

    // Storage that fails to read: the delete still runs.
    await connect(h, 1);
    const get = h.storage.get.bind(h.storage);
    h.storage.get = (async () => {
      throw new Error("storage read failed");
    }) as typeof h.storage.get;
    before = h.mcpCalls.length;
    try {
      expect(await disconnect()).toEqual({ status: 200, body: { ok: true, revoked: false } });
    } finally {
      h.storage.get = get;
    }
    expect(h.storage.map.has("grant")).toBe(false);
    expect(h.mcpCalls.length).toBe(before);
    expect(h.logs.map((l) => JSON.stringify(l)).join("\n")).not.toContain(String(tokenBody(1).refresh_token));
  });

  it("revokes even with a refresh left in flight (the server ends the grant for a rotated-out token too)", async () => {
    const g = h.storage.map.get("grant") as Record<string, unknown>;
    h.storage.map.set("grant", { ...g, inFlight: true });
    const paths: string[] = [];
    h.setMcp((path) => {
      paths.push(path);
      return new Response(null, { status: 200 });
    });
    expect((await disconnect()).body).toEqual({ ok: true, revoked: true });
    expect(paths).toEqual(["/revoke"]);
  });
});
