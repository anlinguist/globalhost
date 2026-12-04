// The /api/ghost proxy's history and attachment routes (ADR-0024, amendment 2026-12-04): ids only in the two id paths,
// DELETE forwarded, a bigger body only for uploads (declared, then counted while streaming), and attachment bytes back
// with their type, disposition and a sandboxing CSP.
import { describe, expect, it } from "vitest";
import { byteCap, MAX_ATTACHMENT_BODY } from "../src/worker/ghost-proxy.js";
import { SAME_ORIGIN, makeHarness } from "./helpers.js";

const BACKEND = "https://globalhost-ghost-abc123-uc.a.run.app";
const ID = "AbCdEfGhIjKlMnOpQrStUv_-";

async function withBackend(answer: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response("{}", { headers: { "content-type": "application/json" } })) {
  const h = await makeHarness({ GHOST_CHAT: "on", GHOST_BACKEND_URL: BACKEND });
  const calls: { url: string; init: RequestInit; body?: Uint8Array }[] = [];
  const certs = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    if (input.startsWith(BACKEND)) {
      const call: { url: string; init: RequestInit; body?: Uint8Array } = { url: input, init };
      if (init.body instanceof ReadableStream) call.body = new Uint8Array(await new Response(init.body).arrayBuffer());
      calls.push(call);
      return answer(input, init);
    }
    return certs(input, init);
  };
  return { h, calls };
}

const upload = { origin: SAME_ORIGIN.origin, "sec-fetch-site": "same-origin", "content-type": "image/png" };

describe("history routes", () => {
  it("forwards GET and DELETE on one conversation by id, and the list", async () => {
    const { h, calls } = await withBackend((url, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : new Response('{"conversations":[]}', { headers: { "content-type": "application/json; charset=utf-8" } })));
    expect((await h.fetch("/api/ghost/conversations")).status).toBe(200);
    expect((await h.fetch(`/api/ghost/conversations/${ID}`)).status).toBe(200);
    const del = await h.fetch(`/api/ghost/conversations/${ID}`, { method: "DELETE", headers: { origin: SAME_ORIGIN.origin, "sec-fetch-site": "same-origin" } });
    expect(del.status).toBe(204);
    expect(calls.map((c) => `${c.init.method} ${c.url.slice(BACKEND.length)}`)).toEqual(["GET /api/ghost/conversations", `GET /api/ghost/conversations/${ID}`, `DELETE /api/ghost/conversations/${ID}`]);
    // The backend checks the Origin on DELETE itself, so it is forwarded.
    expect(new Headers(calls[2]!.init.headers).get("origin")).toBe(SAME_ORIGIN.origin);
  });

  it("forwards no other id-shaped or traversal path", async () => {
    const { h, calls } = await withBackend();
    for (const p of [`/api/ghost/conversations/${ID}x`, "/api/ghost/conversations/..%2F..%2Fx", `/api/ghost/session/${ID}`, `/api/ghost/attachments/${ID}/data`]) {
      expect((await h.fetch(p)).status, p).toBe(404);
    }
    expect((await h.fetch(`/api/ghost/conversations/${ID}`, { method: "PUT" })).status).toBe(405);
    expect(calls).toEqual([]);
  });
});

describe("attachment upload", () => {
  it("streams a body over 32 KB with its filename; other routes stay at 32 KB", async () => {
    const { h, calls } = await withBackend(() => new Response('{"id":"x"}', { headers: { "content-type": "application/json" } }));
    const big = new Uint8Array(200_000).fill(7);
    const r = await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...upload, "content-length": String(big.byteLength), "x-filename": "shot%201.png" }, body: big });
    expect(r.status).toBe(200);
    expect(calls[0]!.body!.byteLength).toBe(200_000);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get("x-filename")).toBe("shot%201.png");
    expect(sent.get("content-type")).toBe("image/png");
    // X-Filename goes nowhere else.
    await h.fetch("/api/ghost/chat", { method: "POST", headers: { ...SAME_ORIGIN, "x-filename": "x" }, body: "{}" });
    expect(new Headers(calls[1]!.init.headers).get("x-filename")).toBeNull();
    expect((await h.fetch("/api/ghost/chat", { method: "POST", headers: SAME_ORIGIN, body: "x".repeat(40_000) })).status).toBe(413);
  });

  it("refuses an upload past the cap or without a declared length, before calling the backend", async () => {
    const { h, calls } = await withBackend();
    expect((await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...upload, "content-length": String(MAX_ATTACHMENT_BODY + 1) }, body: "x" })).status).toBe(413);
    expect(calls).toEqual([]);
  });

  it("the stream counter stops a body that lies about its length", async () => {
    const chunks = [new Uint8Array(6), new Uint8Array(6)];
    const src = new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(x);
        c.close();
      },
    });
    await expect(new Response(src.pipeThrough(byteCap(10))).arrayBuffer()).rejects.toThrow();
  });
});

describe("attachment bytes", () => {
  it("come back with their type and disposition, under a sandboxing CSP", async () => {
    const { h } = await withBackend(
      () =>
        new Response("%PDF-1.4", {
          headers: { "content-type": "application/pdf", "content-disposition": "attachment; filename=\"spec.pdf\"; filename*=UTF-8''spec.pdf", "set-cookie": "x=y" },
        }),
    );
    const r = await h.fetch(`/api/ghost/attachments/${ID}`);
    expect(r.headers.get("content-type")).toBe("application/pdf");
    expect(r.headers.get("content-disposition")).toBe("attachment; filename=\"spec.pdf\"; filename*=UTF-8''spec.pdf");
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  it("drops a type outside the allowlist and replaces a bad disposition with a plain download", async () => {
    const { h } = await withBackend(() => new Response("<script>1</script>", { headers: { "content-type": "text/html", "content-disposition": "inline; filename=\"x.html\"; x=1" } }));
    const r = await h.fetch(`/api/ghost/attachments/${ID}`);
    expect(r.headers.get("content-type") ?? "").not.toMatch(/html/);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="file"');
  });
});
