// The phone app's Ghost client against the real backend (packages/ghost, ADR-0024 amendment 2026-12-04), through the
// app Worker's proxy: requests built the way the client builds them, answers read with the client's own parsers. The
// backend runs its real HTTP handler and harness over its test fakes (a scripted model, in-memory storage), so a
// change to either side's shapes fails here rather than on the phone.
import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../../ghost/src/config.js";
import { silentLogger } from "../../ghost/src/log.js";
import { createHandler } from "../../ghost/src/server.js";
import { endTurn, needs, say, setup, use, type Brain } from "../../ghost/test/fakes.js";
import { filenameHeader, typeOf } from "../src/client/attachments.js";
import { projectContext } from "../../ghost/src/harness.js";
import { inScope } from "../src/client/project.js";
import { chatBody, confirmExpired, errorAction, FILES_ONLY_MESSAGE, parseAttachment, parseConversation, parseConversationList, pendingConfirmOf, takeFrames, type ChatEvent } from "../src/client/chat-model.js";
import { APP, makeHarness } from "./helpers.js";

const BACKEND = "https://globalhost-ghost-abc123-uc.a.run.app";
const TEAM = "test-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** The backend checks its own Access JWT; the test swaps one in where Cloudflare would put the real one. */
function backendJwt(nowS: number): string {
  const payload = { iss: `https://${TEAM}`, aud: [AUD], email: "owner@example.com", sub: "u", iat: nowS - 10, nbf: nowS - 10, exp: nowS + 600 };
  const input = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
/** The brain files an idea in the public repo the owner names; any other turn just ends. */
let calls = 0;
const writer: Brain = (input) => {
  if (input.kind !== "message" || !input.text.includes("file")) return [say("OK."), endTurn()];
  const id = `w${++calls}`;
  return [say("Filing it."), use("file_idea", { repo: "owner/pub-app", title: "from the screenshot" }, id), needs(id)];
};

const servers: http.Server[] = [];
afterEach(() => {
  for (const sv of servers.splice(0)) sv.close();
});

async function world(brain: Brain) {
  const s = setup(brain);
  const handler = createHandler({
    cfg: { appOrigin: APP, accessTeam: TEAM, accessAud: AUD, owners: new Set(["owner@example.com"]), limits: DEFAULT_LIMITS },
    keys: { getKey: async (kid: string) => (kid === "k1" ? { ok: true, key: publicKey } : { ok: false, reason: "unknown_kid" }) },
    grant: { connect: () => ({ authorizeUrl: "x" }), callback: async () => ({ ok: true as const }), connected: async () => true, disconnect: async () => ({ revoked: true }) },
    harness: s.harness,
    attachments: s.attachments,
    log: silentLogger,
    now: s.now,
  });
  const server = http.createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const h = await makeHarness({ GHOST_CHAT: "on", GHOST_BACKEND_URL: BACKEND });
  const certs = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    if (!input.startsWith(BACKEND)) return certs(input, init);
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", backendJwt(Math.floor(s.now() / 1000)));
    return fetch(`${base}${input.slice(BACKEND.length)}`, { ...init, headers } as RequestInit);
  };
  // The page's own requests: same origin, as the browser sends them.
  const page = { origin: APP, "sec-fetch-site": "same-origin" };
  const json = (body: unknown) => ({ method: "POST", headers: { ...page, "content-type": "application/json" }, body: JSON.stringify(body) });
  const events = async (r: Response): Promise<ChatEvent[]> => {
    expect(r.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const { events, rest } = takeFrames(`${await r.text()}\n\n`);
    expect(rest.trim()).toBe("");
    return events;
  };
  /** An upload as uploadAttachment sends it: the checked type, the encoded name, and the length a browser declares. */
  const upload = (name: string, bytes: Uint8Array) =>
    h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...page, "content-type": typeOf(name, "") ?? "application/octet-stream","x-filename": filenameHeader(name), "content-length": String(bytes.byteLength) }, body: bytes });
  return { s, h, json, events, upload, page };
}

describe("the app client against the real Ghost backend", () => {
  it("uploads with an encoded name, sends files with no text, and reads the stored owner message back", async () => {
    const { h, json, events, upload } = await world((input) => (input.kind === "message" ? [say("A tiny image."), endTurn()] : [endTurn()]));
    const up = await upload("Screen shot 👻 déjà.png", PNG);
    expect(up.status).toBe(200);
    const meta = parseAttachment(await up.json());
    expect(meta).toMatchObject({ type: "image/png", size: PNG.byteLength });
    expect(meta!.name).toContain("Screen shot");

    // An empty message is refused, so files on their own carry the client's default line.
    expect((await h.fetch("/api/ghost/chat", json({ message: "", attachments: [meta!.id] }))).status).toBe(400);
    const turn = await events(await h.fetch("/api/ghost/chat", json({ message: FILES_ONLY_MESSAGE, attachments: [meta!.id] })));
    expect(turn.map((e) => e.type)).toEqual(["conversation", "text", "done"]);
    const id = (turn[0] as Extract<ChatEvent, { type: "conversation" }>).id;

    const list = parseConversationList(await (await h.fetch("/api/ghost/conversations")).json());
    expect(list!.map((c) => c.id)).toEqual([id]);
    expect(list![0]!.updatedAt).toBeGreaterThan(0);
    const conv = parseConversation(await (await h.fetch(`/api/ghost/conversations/${id}`)).json());
    expect(conv!.items[0]).toEqual({ type: "owner", text: FILES_ONLY_MESSAGE, attachments: [meta] });
    expect(conv!.items[1]).toEqual({ type: "text", text: "A tiny image." });

    // The thumbnail URL the client builds serves the bytes, inline, sandboxed.
    const img = await h.fetch(`/api/ghost/attachments/${meta!.id}`);
    expect([img.status, img.headers.get("content-type")]).toEqual([200, "image/png"]);
    expect(img.headers.get("content-disposition")).toMatch(/^inline; /);
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);

    expect((await h.fetch(`/api/ghost/conversations/${id}`, { method: "DELETE", headers: { origin: APP, "sec-fetch-site": "same-origin" } })).status).toBe(204);
    expect((await h.fetch(`/api/ghost/conversations/${id}`)).status).toBe(404);
  });

  it("shows the backend's warning on a public write after an attachment, and the saved card's outcome", async () => {
    const { h, json, events, upload } = await world(writer);
    const meta = parseAttachment(await (await upload("shot.png", PNG)).json())!;
    const turn = await events(await h.fetch("/api/ghost/chat", json({ message: "file this in pub-app", attachments: [meta.id] })));
    const card = turn.find((e) => e.type === "confirm") as Extract<ChatEvent, { type: "confirm" }>;
    expect(card.warning).toBe("This conversation includes your attachments. This posts to a public repo.");
    // Once on the card, not twice: the summary loses the copy the backend appends.
    expect(card.summary).not.toContain(card.warning!);
    const id = (turn[0] as Extract<ChatEvent, { type: "conversation" }>).id;

    const after = await events(await h.fetch("/api/ghost/confirm", json({ conversation: id, action: card.action, approve: false })));
    expect(after.some((e) => e.type === "done")).toBe(true);
    const saved = parseConversation(await (await h.fetch(`/api/ghost/conversations/${id}`)).json())!;
    const stored = saved.items.find((i) => i.type === "confirm") as Extract<ChatEvent, { type: "confirm" }>;
    expect(stored).toMatchObject({ warning: card.warning, state: "declined", summary: card.summary });
  });

  it("after Stop, a turn that ended in a confirmation is found again and can be answered; a lost session reads as expired", async () => {
    const { s, h, json, events } = await world(writer);
    // Stop: the client drops the stream; the backend finishes the turn, which ends waiting on a confirmation.
    const first = await h.fetch("/api/ghost/chat", json({ message: "file an idea in pub-app" }));
    const id = (await events(first)).find((e) => e.type === "conversation")!.id as string;
    // The next send is refused the way the client recovers from.
    const refused = await events(await h.fetch("/api/ghost/chat", json({ conversation: id, message: "hello?" })));
    expect(refused).toEqual([{ type: "error", code: "awaiting_confirmation" }]);
    expect(errorAction("awaiting_confirmation")).toBe("new");
    // recoverPending: the saved conversation names the pending card, and its action still works.
    const pending = pendingConfirmOf(parseConversation(await (await h.fetch(`/api/ghost/conversations/${id}`)).json())!.items);
    expect(pending).toMatchObject({ tool: "file_idea", state: "pending" });
    const answered = await events(await h.fetch("/api/ghost/confirm", json({ conversation: id, action: pending!.action, approve: false })));
    expect(answered.some((e) => e.type === "error")).toBe(false);
    expect((await events(await h.fetch("/api/ghost/chat", json({ conversation: id, message: "thanks" })))).some((e) => e.type === "error")).toBe(false);

    // Again, but the session ends before the owner answers: Confirm finds nothing, the card says Expired, and the chat
    // itself continues (resumed, with the write expired).
    const again = await events(await h.fetch("/api/ghost/chat", json({ conversation: id, message: "file another in pub-app" })));
    const card = again.find((e) => e.type === "confirm") as Extract<ChatEvent, { type: "confirm" }>;
    await s.harness.end(id);
    // Ended: the saved card is no longer pending, so opening the chat shows it as history (Expired), not live.
    expect(pendingConfirmOf(parseConversation(await (await h.fetch(`/api/ghost/conversations/${id}`)).json())!.items)).toBeNull();
    // A card still on screen from before (or a pending one saved by a service that restarted) is answered with this.
    const late = await events(await h.fetch("/api/ghost/confirm", json({ conversation: id, action: card.action, approve: true })));
    expect(late).toHaveLength(1);
    expect(late[0]!.type === "error" && confirmExpired(late[0]!.code)).toBe(true);
    expect((await events(await h.fetch("/api/ghost/chat", json({ conversation: id, message: "ok" })))).some((e) => e.type === "error")).toBe(false);
  });

  it("refuses what the client would also refuse, with the answers the client maps", async () => {
    const { h, upload, page } = await world(writer);
    // A PDF whose pages can't be counted: 422 with the code the composer explains.
    const pdf = await upload("scan.pdf", new TextEncoder().encode("%PDF-1.4\nno pages here\n%%EOF\n"));
    expect(pdf.status).toBe(422);
    expect(await pdf.json()).toEqual({ error: "pdf_pages_unknown" });
    // An image that isn't one.
    expect((await upload("fake.png", new TextEncoder().encode("%PDF-1.4"))).status).toBe(415);
    // No declared length: the proxy asks for one (a browser always sends it for a File).
    const chunked = await h.fetch("/api/ghost/attachments", { method: "POST", headers: { ...page, "content-type": "image/png" }, body: PNG });
    expect(chunked.status).toBe(411);
  });

  it("a new chat under a picked project: the project reaches the backend as data, and Chats lists it under that project", async () => {
    const { s, h, json, events } = await world((input) => (input.kind === "message" ? [say("OK."), endTurn()] : [endTurn()]));
    const project = { label: "pub-app", repos: ["owner/pub-app"] };
    const text = "What's left before launch?";
    const turn = await events(await h.fetch("/api/ghost/chat", json(chatBody(undefined, text, [], project))));
    const id = (turn.find((e) => e.type === "conversation") as Extract<ChatEvent, { type: "conversation" }>).id;
    // The model gets the backend's own note in a block of its own, and the owner's words exactly as typed.
    const sent = s.api.sessions[0]!.inputs[0]!;
    const blocks = sent.kind === "message" ? sent.blocks!.flatMap((b) => (b.type === "text" ? [b.text] : [])) : [];
    expect(blocks).toEqual([projectContext({ label: "pub-app", repos: ["owner/pub-app"] }), text]);
    // The saved owner message is the owner's text only.
    const saved = parseConversation(await (await h.fetch(`/api/ghost/conversations/${id}`)).json())!;
    expect(saved.items.find((i) => i.type === "owner")).toMatchObject({ text });
    // An older chat with no project, then the list as the client reads it.
    await events(await h.fetch("/api/ghost/chat", json(chatBody(undefined, "hello", [], null))));
    const list = parseConversationList(await (await h.fetch("/api/ghost/conversations")).json())!;
    const pub = { id: "repo:owner/pub-app", label: "pub-app", repos: new Set(["owner/pub-app"]), needs: 0 };
    const all = { id: "all", label: "All", repos: null, needs: 0 };
    expect(list.filter((c) => inScope(c, pub)).map((c) => c.id)).toEqual([id]);
    expect(list.filter((c) => inScope(c, all))).toHaveLength(2);
  });
});
