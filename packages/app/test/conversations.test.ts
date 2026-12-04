// Ghost's saved conversations and attachments (ADR-0024, ADR-0030 amendment 2026-12-04 "Chat home, history,
// attachments"): the composer's file rules, the parsers for the backend's answers, and the Worker's proxy for the new
// endpoints, adversarial inputs included. Fixtures stand in for the backend.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCEPT, checkFiles, filenameHeader, formatSize, LIMIT, MAX_PER_MESSAGE, shortName, typeOf } from "../src/client/attachments.js";
import { ERROR_TEXT, errorAction, historySections, parseAttachment, parseConversation, parseConversationList, type HistoryItem } from "../src/client/chat-model.js";
import { SAME_ORIGIN, makeHarness } from "./helpers.js";

const MB = 1024 * 1024;
const f = (name: string, type: string, size = 1000) => ({ name, type, size });

describe("which files the composer takes", () => {
  it("accepts the allowed types, by MIME type or, when the browser gives none, by extension", () => {
    expect(typeOf("a.png", "image/png")).toBe("image/png");
    expect(typeOf("a.JPG", "")).toBe("image/jpeg");
    expect(typeOf("notes.md", "")).toBe("text/markdown");
    expect(typeOf("notes.md", "text/x-markdown")).toBe("text/markdown");
    expect(typeOf("data.csv", "application/octet-stream")).toBe("text/csv");
    expect(typeOf("x.json", "application/json; charset=utf-8")).toBe("application/json");
    expect(typeOf("scan.pdf", "application/pdf")).toBe("application/pdf");
  });

  it("refuses everything else, and a declared type beats a friendly extension", () => {
    for (const [name, type] of [
      ["logo.svg", "image/svg+xml"],
      ["page.html", "text/html"],
      ["evil.png", "text/html"],
      ["photo.heic", "image/heic"],
      ["run.sh", ""],
      ["noext", ""],
      ["x.js", "text/javascript"],
      ["x.png.html", ""],
    ]) {
      expect(typeOf(name!, type!), name).toBeNull();
    }
    expect(ACCEPT).not.toMatch(/svg|html|javascript/);
  });

  it("holds each kind to its size, and says why in plain words", () => {
    const r = checkFiles([f("big.png", "image/png", 5 * MB + 1), f("ok.png", "image/png", 5 * MB), f("big.pdf", "application/pdf", 10 * MB + 1), f("ok.pdf", "application/pdf", 10 * MB), f("big.txt", "text/plain", MB + 1), f("empty.txt", "text/plain", 0)], 0);
    expect(r.accepted.map((a) => a.file.name)).toEqual(["ok.png", "ok.pdf"]);
    expect(r.errors).toEqual([
      "big.png is too large (over 5 MB). Images can be up to 5 MB.",
      "big.pdf is too large (over 10 MB). PDFs can be up to 10 MB.",
      "big.txt is too large (over 1 MB). Text files can be up to 1 MB.",
      "empty.txt is empty.",
    ]);
    expect(LIMIT).toEqual({ image: 5 * MB, pdf: 10 * MB, text: MB });
  });

  it("takes at most five per message, counting what's already attached", () => {
    const six = Array.from({ length: 6 }, (_, i) => f(`${i}.png`, "image/png"));
    expect(checkFiles(six, 0).accepted).toHaveLength(MAX_PER_MESSAGE);
    expect(checkFiles(six, 0).errors).toEqual(["Up to 5 files per message. 1 file wasn't added."]);
    const r = checkFiles(six, 3);
    expect(r.accepted.map((a) => a.file.name)).toEqual(["0.png", "1.png"]);
    expect(r.errors).toEqual(["Up to 5 files per message. 4 files weren't added."]);
  });

  it("names files in messages without controls or bidi tricks, and short", () => {
    expect(shortName("re‮port.pdf")).toBe("report.pdf");
    expect(shortName("a".repeat(100) + ".pdf")).toHaveLength(56);
    expect(shortName("​")).toBe("file");
    expect(checkFiles([f("x‮<img src=x>.svg", "image/svg+xml")], 0).errors[0]).toContain("x<img src=x>.svg can't be attached");
    expect(formatSize(1536)).toBe("2 KB");
    expect(formatSize(2.25 * MB)).toBe("2.3 MB");
  });

  it("sends the name URI-encoded, with no path or control characters", () => {
    expect(filenameHeader("Screenshot 2026-12-04 at 9.41.png")).toBe("Screenshot%202026-12-04%20at%209.41.png");
    expect(filenameHeader("../../etc/passwd")).toBe("....etcpasswd");
    expect(filenameHeader("a\r\nX-Evil: 1")).toBe("aX-Evil%3A%201");
    expect(filenameHeader("café 👻.md")).toBe("caf%C3%A9%20%F0%9F%91%BB.md");
    expect(filenameHeader("")).toBe("file");
    expect(decodeURIComponent(filenameHeader("x".repeat(500)))).toHaveLength(200);
  });
});

describe("the backend's answers", () => {
  it("reads the conversation list, newest first, dropping malformed entries", () => {
    const list = parseConversationList({
      conversations: [
        { id: "c1", title: "Ship numu-know", updatedAt: 1764800000000, preview: "Which PRs are ready?" },
        { id: "c2", title: "", updatedAt: "2026-12-04T09:00:00Z", preview: 7 },
        { id: "c3", title: "seconds", updatedAt: 1764900000 },
        { id: "bad id", title: "x", updatedAt: 1 },
        { id: "c4", title: "no time" },
        "junk",
      ],
    });
    expect(list!.map((c) => c.id)).toEqual(["c2", "c3", "c1"]);
    expect(list!.find((c) => c.id === "c2")).toMatchObject({ title: "Untitled chat", preview: "" });
    expect(list!.find((c) => c.id === "c3")!.updatedAt).toBe(1764900000000);
    expect(parseConversationList({ conversations: "x" })).toBeNull();
    expect(parseConversationList(null)).toBeNull();
  });

  it("reads a conversation: owner messages with attachments, and the stream's own events", () => {
    const c = parseConversation({
      id: "c1",
      title: "Ship it",
      updatedAt: 1764800000000,
      items: [
        { type: "owner", text: "What's this?", attachments: [{ id: "a1", name: "shot.png", type: "image/png", size: 1200 }, { id: "a2", name: "x.svg", type: "image/svg+xml", size: 10 }, { id: "../a3", name: "y.png", type: "image/png", size: 1 }] },
        { type: "user", text: "alias" },
        { type: "text", text: "A screenshot." },
        { type: "script", src: "x" },
        { type: "confirm", action: "a1", tool: "ship", summary: "Ship #61", args: { repo: "o/r", pr: 61 } },
      ],
    });
    expect(c!.items.map((i) => i.type)).toEqual(["owner", "owner", "text", "confirm"]);
    expect((c!.items[0] as Extract<HistoryItem, { type: "owner" }>).attachments).toEqual([{ id: "a1", name: "shot.png", type: "image/png", size: 1200 }]);
    expect(parseConversation({ id: "c1", items: "x" })).toBeNull();
    expect(parseConversation({ id: "a/b", items: [] })).toBeNull();
  });

  it("accepts an uploaded attachment's answer only with an allowed type and a sane size", () => {
    expect(parseAttachment({ id: "a1", name: "n.pdf", type: "application/pdf", size: 5 })).toEqual({ id: "a1", name: "n.pdf", type: "application/pdf", size: 5 });
    expect(parseAttachment({ id: "a1", name: "n", type: "text/html", size: 5 })).toBeNull();
    expect(parseAttachment({ id: "a1", name: "n", type: "toString", size: 5 })).toBeNull();
    expect(parseAttachment({ id: "a1", name: "n", type: "image/png", size: 11 * MB })).toBeNull();
    expect(parseAttachment({ id: "a1", name: "n", type: "image/png", size: 1.5 })).toBeNull();
  });

  it("says what the attachment errors mean, and offers the message back", () => {
    for (const code of ["attachment_unavailable", "attachments_over_budget"]) {
      expect(ERROR_TEXT[code]).toBeTruthy();
      expect(errorAction(code)).toBe("retry");
    }
  });

  it("sorts the list into Today, Yesterday, Previous 7 days and Older", () => {
    const now = new Date(2026, 11, 4, 15, 0).getTime();
    const at = (d: number, h = 10) => new Date(2026, 11, d, h).getTime();
    const s = historySections(
      [
        { id: "a", title: "a", updatedAt: at(4), preview: "" },
        { id: "b", title: "b", updatedAt: at(3, 23), preview: "" },
        { id: "c", title: "c", updatedAt: new Date(2026, 10, 30, 9).getTime(), preview: "" },
        { id: "d", title: "d", updatedAt: at(1) - 40 * 864e5, preview: "" },
      ],
      now,
    );
    expect(s.map((x) => [x.title, x.items.map((i) => i.id)])).toEqual([
      ["Today", ["a"]],
      ["Yesterday", ["b"]],
      ["Previous 7 days", ["c"]],
      ["Older", ["d"]],
    ]);
  });
});

describe("the client's own requests", () => {
  it("uploads only to /api/ghost/attachments, and builds thumbnail URLs from checked ids only", () => {
    const src = readFileSync(new URL("../src/client/ghost-api.ts", import.meta.url), "utf8");
    expect(src.match(/xhr\.open\(([^)]*)\)/g)).toEqual(['xhr.open("POST", "/api/ghost/attachments")']);
    expect(src).toMatch(/attachmentUrl = \(id: string\): string \| null => \(ID\.test\(id\) \?/);
    expect(src).toMatch(/if \(!ID\.test\(id\)\) return "gone";/);
    expect(src).toMatch(/if \(!ID\.test\(id\)\) return "failed";/);
  });

  it("previews only the owner's own files with blob: URLs, and revokes them", () => {
    const composer = readFileSync(new URL("../src/client/composer.ts", import.meta.url), "utf8");
    const chat = readFileSync(new URL("../src/client/chat.ts", import.meta.url), "utf8");
    expect(composer.match(/URL\.createObjectURL\(/g)).toHaveLength(1);
    expect(composer).toMatch(/a\.url = URL\.createObjectURL\(file\);/);
    expect(composer).toMatch(/URL\.revokeObjectURL\(a\.url\)/);
    expect(chat).toMatch(/for \(const u of sentUrls\) URL\.revokeObjectURL\(u\);/);
    for (const src of [composer, chat]) expect(src).not.toMatch(/FileReader|readAsDataURL|data:/);
  });
});

const BACKEND = "https://globalhost-ghost-abc123-uc.a.run.app";

async function withBackend(answer: (url: string, init: RequestInit) => Response) {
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

describe("the proxy's conversation and attachment paths", () => {
  it("lists, reads and deletes conversations, with only the methods each takes", async () => {
    const { h, calls } = await withBackend((url, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : new Response('{"conversations":[]}', { headers: { "content-type": "application/json" } })));
    expect((await h.fetch("/api/ghost/conversations")).status).toBe(200);
    expect((await h.fetch("/api/ghost/conversations/c_1-x")).status).toBe(200);
    const del = await h.fetch("/api/ghost/conversations/c_1-x", { method: "DELETE", headers: SAME_ORIGIN });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", `${BACKEND}/api/ghost/conversations`],
      ["GET", `${BACKEND}/api/ghost/conversations/c_1-x`],
      ["DELETE", `${BACKEND}/api/ghost/conversations/c_1-x`],
    ]);
    expect((await h.fetch("/api/ghost/conversations", { method: "DELETE", headers: SAME_ORIGIN })).status).toBe(405);
    expect((await h.fetch("/api/ghost/chat", { method: "DELETE", headers: SAME_ORIGIN })).status).toBe(405);
    expect((await h.fetch("/api/ghost/attachments/a1", { method: "DELETE", headers: SAME_ORIGIN })).status).toBe(405);
    expect((await h.fetch("/api/ghost/conversations/c1", { method: "PUT", headers: SAME_ORIGIN, body: "{}" })).status).toBe(405);
    for (const bad of ["/api/ghost/conversations/a.b", "/api/ghost/conversations/..%2Fsession", "/api/ghost/conversations/" + "x".repeat(65), "/api/ghost/other/abc1"]) {
      expect((await h.fetch(bad)).status, bad).toBe(404);
    }
    expect(calls).toHaveLength(3);
  });

  it("forwards an upload of an allowed type and name, and its X-Filename, up to 10 MB", async () => {
    const { h, calls } = await withBackend(() => new Response('{"id":"a1","name":"shot.png","type":"image/png","size":4}', { status: 200, headers: { "content-type": "application/json" } }));
    const r = await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...SAME_ORIGIN, "content-type": "image/png", "x-filename": "Screenshot%202026.png" }, body: new Uint8Array([1, 2, 3, 4]) });
    expect(r.status).toBe(200);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get("content-type")).toBe("image/png");
    expect(sent.get("x-filename")).toBe("Screenshot%202026.png");
    expect(new Uint8Array(calls[0]!.init.body as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3, 4]));
    // A big file passes the JSON cap but not the attachment cap.
    const ok = await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...SAME_ORIGIN, "content-type": "application/pdf", "x-filename": "a.pdf" }, body: new Uint8Array(200_000) });
    expect(ok.status).toBe(200);
    const big = await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...SAME_ORIGIN, "content-type": "application/pdf", "x-filename": "a.pdf" }, body: new Uint8Array(10 * MB + 1) });
    expect(big.status).toBe(413);
    expect(calls).toHaveLength(2);
  });

  it("refuses an upload of another type or with a bad name, before calling the backend", async () => {
    const { h, calls } = await withBackend(() => new Response("{}"));
    for (const [type, name] of [
      ["image/svg+xml", "a.svg"],
      ["text/html", "a.html"],
      ["application/octet-stream", "a.bin"],
      ["image/png", ""],
      ["image/png", "a b.png"],
      ["image/png", "a\".png"],
      ["image/png", "x".repeat(801)],
    ]) {
      const r = await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...SAME_ORIGIN, "content-type": type!, ...(name ? { "x-filename": name } : {}) }, body: "x" });
      expect(r.status, `${type} ${name}`).toBe(415);
    }
    // JSON posts elsewhere keep the 32 KB cap and never carry X-Filename on.
    const chat = await h.fetch("/api/ghost/chat", { method: "POST", headers: { ...SAME_ORIGIN, "x-filename": "a.png" }, body: JSON.stringify({ message: "hi" }) });
    expect(chat.status).toBe(200);
    expect(new Headers(calls[0]!.init.headers).get("x-filename")).toBeNull();
    expect((await h.fetch("/api/ghost/chat", { method: "POST", headers: SAME_ORIGIN, body: "x".repeat(40_000) })).status).toBe(413);
    expect(calls).toHaveLength(1);
  });

  it("serves an attachment's bytes inline only as an image; other types download; anything else is refused", async () => {
    const answers: Record<string, Response> = {};
    const { h } = await withBackend((url) => answers[url.slice(url.lastIndexOf("/") + 1)]!);
    answers.img = new Response(new Uint8Array([137, 80]), { headers: { "content-type": "image/png", "content-length": "2" } });
    answers.pdf = new Response("%PDF", { headers: { "content-type": "application/pdf; name=x" } });
    answers.html = new Response("<script>alert(1)</script>", { headers: { "content-type": "text/html" } });
    answers.svg = new Response("<svg onload=alert(1)>", { headers: { "content-type": "image/svg+xml" } });
    answers.gone = new Response("{}", { status: 404, headers: { "content-type": "text/html" } });
    const img = await h.fetch("/api/ghost/attachments/img");
    expect([img.status, img.headers.get("content-type"), img.headers.get("content-disposition"), img.headers.get("content-length")]).toEqual([200, "image/png", null, "2"]);
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    expect(img.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(img.headers.get("cache-control")).toBe("no-store");
    const pdf = await h.fetch("/api/ghost/attachments/pdf");
    expect([pdf.headers.get("content-type"), pdf.headers.get("content-disposition")]).toEqual(["application/pdf", "attachment"]);
    for (const bad of ["html", "svg"]) {
      const r = await h.fetch(`/api/ghost/attachments/${bad}`);
      expect(r.status, bad).toBe(502);
      expect(await r.text()).not.toContain("alert");
    }
    const gone = await h.fetch("/api/ghost/attachments/gone");
    expect([gone.status, gone.headers.get("content-type")]).toEqual([404, null]);
  });
});
