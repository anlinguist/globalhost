// G.Host chat in the app (ADR-0024): the Worker's /api/ghost/* proxy (off by default, Access first, only the headers
// the backend needs), the screen's SSE parsing, and its route.
import { describe, expect, it } from "vitest";
import { parseChatEvent, takeFrames } from "../src/client/chat-model.js";
import { parseRoute, routeHash } from "../src/client/routes.js";
import { ghostBackend } from "../src/worker/ghost-proxy.js";
import { SAME_ORIGIN, makeHarness } from "./helpers.js";

const BACKEND = "https://globalhost-ghost-abc123-uc.a.run.app";

async function withBackend(answer: (url: string, init: RequestInit) => Response = () => new Response("{}", { headers: { "content-type": "application/json" } })) {
  const h = await makeHarness({ GHOST_CHAT: "on", GHOST_BACKEND_URL: BACKEND });
  const calls: { url: string; init: RequestInit }[] = [];
  const certs = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    if (input.startsWith(BACKEND)) {
      calls.push({ url: input, init });
      return answer(input, init);
    }
    return certs(input, init);
  };
  return { h, calls };
}

describe("the /api/ghost proxy", () => {
  it("is off by default: 404, and the backend is never called", async () => {
    const h = await makeHarness();
    expect((await h.fetch("/api/ghost/session")).status).toBe(404);
    expect(ghostBackend({})).toBeNull();
    expect(ghostBackend({ GHOST_CHAT: "on" })).toBeNull();
    expect(ghostBackend({ GHOST_CHAT: "on", GHOST_BACKEND_URL: "https://evil.example" })).toBeNull();
    expect(ghostBackend({ GHOST_CHAT: "yes", GHOST_BACKEND_URL: BACKEND })).toBeNull();
    expect(ghostBackend({ GHOST_CHAT: "on", GHOST_BACKEND_URL: BACKEND })).toBe(BACKEND);
  });

  it("checks Access before forwarding anything", async () => {
    const { h, calls } = await withBackend();
    expect((await h.fetch("/api/ghost/session", { jwt: null })).status).toBe(403);
    expect((await h.fetch("/api/ghost/session", { jwt: "not-a-jwt" })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("forwards only the Access JWT, Origin, Fetch Metadata, content type and the flow cookie", async () => {
    const { h, calls } = await withBackend();
    const r = await h.fetch("/api/ghost/chat", {
      method: "POST",
      headers: { ...SAME_ORIGIN, cookie: "__Host-app-flow=other; __Host-ghost-agent-flow=abcDEF123_-; CF_Authorization=secret", "x-forwarded-for": "1.2.3.4", authorization: "Bearer x" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BACKEND}/api/ghost/chat`);
    const sent = new Headers(calls[0]!.init.headers);
    expect([...sent.keys()].sort()).toEqual(["cf-access-jwt-assertion", "content-type", "cookie", "origin", "sec-fetch-site"]);
    expect(sent.get("cookie")).toBe("__Host-ghost-agent-flow=abcDEF123_-");
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("passes back only the flow cookie and a redirect into the chat screen, with the app's security headers", async () => {
    const { h } = await withBackend(
      (url) =>
        new Response(null, {
          status: 303,
          headers: url.includes("callback")
            ? { location: "/#/chat", "set-cookie": "__Host-ghost-agent-flow=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0" }
            : { location: "https://evil.example/", "set-cookie": "__Host-app-flow=x; Path=/" },
        }),
    );
    const ok = await h.fetch("/api/ghost/oauth/callback?state=s&code=c");
    expect(ok.headers.get("location")).toBe("/#/chat");
    expect(ok.headers.get("set-cookie")).toMatch(/^__Host-ghost-agent-flow=;/);
    expect(ok.headers.get("content-security-policy")).toContain("default-src 'none'");
    const bad = await h.fetch("/api/ghost/oauth/other");
    expect(bad.headers.get("location")).toBeNull();
    expect(bad.headers.get("set-cookie")).toBeNull();
  });

  it("streams server-sent events through", async () => {
    const { h } = await withBackend(() => new Response('event: text\ndata: {"type":"text","text":"hi"}\n\n', { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    const r = await h.fetch("/api/ghost/chat", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ message: "hi" }) });
    expect(r.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.text()).toContain('"text":"hi"');
  });

  it("refuses big bodies and odd paths", async () => {
    const { h, calls } = await withBackend();
    expect((await h.fetch("/api/ghost/chat", { method: "POST", headers: SAME_ORIGIN, body: "x".repeat(40_000) })).status).toBe(413);
    expect((await h.fetch("/api/ghost/Chat%2F..")).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("chat events", () => {
  it("parses complete frames and keeps the partial one", () => {
    const { events, rest } = takeFrames('event: text\ndata: {"type":"text","text":"a"}\n\nevent: done\ndata: {"type":"done","stop":"end_turn","sessionUsd":0.1,"todayUsd":null,"limitUsd":2}\n\nevent: text\ndata: {"ty');
    expect(events).toEqual([
      { type: "text", text: "a" },
      { type: "done", stop: "end_turn", sessionUsd: 0.1, todayUsd: null, limitUsd: 2 },
    ]);
    expect(rest).toBe('event: text\ndata: {"ty');
  });

  it("drops anything malformed or unknown", () => {
    expect(parseChatEvent({ type: "confirm", action: "a b", tool: "ship", summary: "x", args: {} })).toBeNull();
    expect(parseChatEvent({ type: "tool_result", call: "c", name: "item", text: "t", isError: "no" })).toBeNull();
    expect(parseChatEvent({ type: "script", src: "x" })).toBeNull();
    expect(parseChatEvent({ type: "done", stop: "x", sessionUsd: -1, todayUsd: 0, limitUsd: 2 })).toBeNull();
    expect(takeFrames("data: not json\n\n").events).toEqual([]);
  });

  it("has a #/chat route", () => {
    expect(parseRoute("#/chat")).toEqual({ screen: "chat" });
    expect(parseRoute("#/chat?connect=issuer")).toEqual({ screen: "chat" });
    expect(routeHash({ screen: "chat" })).toBe("#/chat");
  });
});

describe("the chat screen's links", () => {
  it("makes one anchor in the file, the server-matched ship/share page button; G.Host's text never links", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../src/client/chat.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/renderToolText|innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment/);
    expect(src.match(/el\("a"/g)).toHaveLength(1);
    expect(src.match(/createElement(NS)?\(\s*["'`]a["'`]/g)).toBeNull();
    expect(src.match(/\.href\s*=/g)).toHaveLength(1);
    expect(src).toMatch(/const link = kind \? findConfirmLink\(e\.text, kind\) : null;/);
    // Its blocks come from the markdown subset and the fence parser only, never the linking tool-text renderer.
    const blocks = await readFile(new URL("../src/client/chat-blocks.ts", import.meta.url), "utf8");
    expect(blocks).not.toMatch(/renderToolText|renderTrusted|innerHTML|outerHTML|"a"|setAttribute/);
  });
});
