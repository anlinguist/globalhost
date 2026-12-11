// The contact endpoint, including what a hostile sender might try: header injection through the name or address,
// oversized and malformed bodies, replayed or foreign Turnstile tokens, cross-site posts, and anything that would put
// a visitor's text in a log line or an error.
import { describe, expect, it } from "vitest";
import { MAX_BODY, SENDER } from "../src/contact.js";
import { handle } from "../src/index.js";
import { SECRET, SITEKEY, TO, world, type World, type WorldOptions } from "./helpers.js";

const URL_ = "https://globalhost.ai/api/contact";
const GOOD = { name: "Ada Lovelace", email: "ada@example.org", message: "I'd like to hear more about globalhost.", token: "tok-1" };

/** True when any character of `s` has a code point `bad` flags (control and invisible characters, by number). */
const unwanted = (s: string, bad: (code: number) => boolean): boolean => [...s].some((ch) => bad(ch.codePointAt(0) as number));

async function post(body: unknown, opts: WorldOptions & { headers?: Record<string, string>; raw?: string } = {}): Promise<{ w: World; r: Response; json: Record<string, unknown> }> {
  const w = world(opts);
  const headers = { origin: "https://globalhost.ai", "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...opts.headers };
  const r = await handle(new Request(URL_, { method: "POST", headers, body: opts.raw ?? JSON.stringify(body) }), w.env, w.deps);
  return { w, r, json: (await r.json()) as Record<string, unknown> };
}

describe("a good message", () => {
  it("is verified with Turnstile, then emailed to the owner with the visitor as Reply-To", async () => {
    const { w, r, json } = await post(GOOD);
    expect(r.status).toBe(200);
    expect(json).toEqual({ ok: true });
    expect(Object.fromEntries(w.verifies[0] as URLSearchParams)).toEqual({ secret: SECRET, response: "tok-1", remoteip: "203.0.113.7" });
    expect(w.sent).toHaveLength(1);
    const m = w.sent[0]!;
    expect(m.to).toBe(TO);
    expect(m.from).toEqual({ email: SENDER, name: "globalhost.ai contact form" });
    expect(m.replyTo).toBe("ada@example.org");
    expect(m.subject).toBe("globalhost.ai contact form: Ada Lovelace");
    expect(m.text).toContain("I'd like to hear more about globalhost.");
    expect(m.text).toContain("treat it as untrusted");
    expect(m).not.toHaveProperty("html");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(w.logs).toEqual([{ at: "contact", outcome: "sent" }]);
  });

  it("GET tells the page the sitekey", async () => {
    const w = world();
    const r = await handle(new Request(URL_), w.env, w.deps);
    expect(await r.json()).toEqual({ sitekey: SITEKEY });
    expect(r.headers.get("x-robots-tag")).toBe("noindex");
  });
});

describe("hostile input", () => {
  it.each([
    ["a line break and a second header", "ada@example.org\r\nBcc: victim@example.net"],
    ["a bare newline", "ada@example.org\nx"],
    ["a display name", '"Owner" <ada@example.org>'],
    ["a list", "ada@example.org,victim@example.net"],
    ["a space", "ada @example.org"],
    ["a non-ASCII lookalike (Cyrillic a)", "\u0430da@example.org"],
    ["no domain dot", "ada@localhost"],
    ["a numeric top-level label", "ada@1.2"],
    ["too long", `${"a".repeat(250)}@example.org`],
  ])("refuses an address with %s", async (_what, email) => {
    const { w, r, json } = await post({ ...GOOD, email });
    expect(r.status).toBe(400);
    expect(json).toEqual({ error: "invalid", fields: ["email"] });
    expect(w.sent).toHaveLength(0);
    expect(w.verifies).toHaveLength(0);
  });

  it("folds a name with line breaks, controls and invisible characters into one clean subject line", async () => {
    const { w } = await post({ ...GOOD, name: "Ada\r\nBcc: victim@example.net\u0000\u001b[31m\u202e\u200b Lovelace" });
    const m = w.sent[0]!;
    expect(unwanted(m.subject, (c) => c < 0x20 || c === 0x200b || c === 0x202e)).toBe(false);
    expect(m.subject.startsWith("globalhost.ai contact form: Ada Bcc: victim@example.net")).toBe(true);
    // The injected text is only ever body or subject text: the recipient and reply address are unchanged.
    expect(m.to).toBe(TO);
    expect(m.replyTo).toBe(GOOD.email);
  });

  it("strips terminal escapes and invisible characters from the message", async () => {
    const { w } = await post({ ...GOOD, message: "Hello\u001b[2J there\u200b, this is long enough.\u0007" });
    expect(unwanted(w.sent[0]!.text, (c) => c === 0x1b || c === 0x200b || c === 0x07)).toBe(false);
    expect(w.sent[0]!.text).toContain("this is long enough.");
  });

  it("a message that is only invisible characters is too short", async () => {
    const { w, r, json } = await post({ ...GOOD, message: "\u200b".repeat(40) });
    expect(r.status).toBe(400);
    expect(json.fields).toEqual(["message"]);
    expect(w.sent).toHaveLength(0);
  });

  it("refuses unknown fields, wrong types and missing fields, naming only known fields", async () => {
    expect((await post({ ...GOOD, to: "victim@example.net" })).r.status).toBe(400);
    expect((await post({ ...GOOD, name: ["a"] })).json.fields).toEqual(["name"]);
    expect((await post({ name: "x" })).json.fields).toEqual(["email", "message", "token"]);
    const { json } = await post({ ...GOOD, "<script>": "x" });
    expect(JSON.stringify(json)).not.toContain("script");
  });

  it("refuses a body that isn't JSON, or isn't an object", async () => {
    expect((await post(null, { raw: "name=x&email=y" })).r.status).toBe(400);
    expect((await post(null, { raw: "[]" })).r.status).toBe(400);
    expect((await post(null, { raw: "\xff\xfe" })).r.status).toBe(400);
  });

  it("refuses an oversized body, whatever Content-Length claims", async () => {
    const big = JSON.stringify({ ...GOOD, message: "x".repeat(MAX_BODY) });
    const declared = await post(null, { raw: big });
    expect(declared.r.status).toBe(413);
    // A streamed body has no Content-Length: the cap is enforced while reading.
    const w = world();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const init = { method: "POST", headers: { origin: "https://globalhost.ai", "content-type": "application/json" }, body: stream, duplex: "half" };
    const r = await handle(new Request(URL_, init as RequestInit), w.env, w.deps);
    expect(r.status).toBe(413);
    expect(w.sent).toHaveLength(0);
  });

  it("refuses a message over the field limits", async () => {
    expect((await post({ ...GOOD, message: "x".repeat(4001) })).json.fields).toEqual(["message"]);
    expect((await post({ ...GOOD, name: "x".repeat(101) })).json.fields).toEqual(["name"]);
  });

  it("refuses a post from another origin, or with none, before anything else", async () => {
    for (const origin of ["https://evil.example", "https://www.globalhost.ai", "http://globalhost.ai", "null", ""]) {
      const { w, r } = await post(GOOD, { headers: { origin } });
      expect(r.status).toBe(403);
      expect(w.verifies).toHaveLength(0);
      expect(w.sent).toHaveLength(0);
    }
  });

  it("refuses a form post (no CORS-safelisted content type reaches the parser)", async () => {
    for (const type of ["application/x-www-form-urlencoded", "text/plain", "multipart/form-data"]) {
      const { r } = await post(GOOD, { headers: { "content-type": type } });
      expect(r.status).toBe(415);
    }
  });

  it("never answers ok without sending: there is no silent drop", async () => {
    // An autofilled extra field (what a hidden honeypot would catch) is refused out loud, like any unknown field.
    const { w, r, json } = await post({ ...GOOD, website: "https://example.org" });
    expect(r.status).toBe(400);
    expect(json).not.toHaveProperty("ok");
    expect(w.sent).toHaveLength(0);
  });

  it("keeps the subject short and marker-free when normalization lengthens a name", async () => {
    // U+FDFA is one character that NFKC expands to eighteen.
    const { w } = await post({ ...GOOD, name: "\uFDFA".repeat(100) });
    const subject = w.sent[0]!.subject;
    expect([...subject].length).toBeLessThanOrEqual("globalhost.ai contact form: ".length + 120);
    expect(subject).not.toContain("TRUNCATED");
  });

  it("replaces lone surrogates before the text reaches the email", async () => {
    const { w } = await post({ ...GOOD, name: "Ada\uD800", message: "A message with a lone \uDC00 surrogate." });
    expect(w.sent[0]!.subject.isWellFormed()).toBe(true);
    expect(w.sent[0]!.text.isWellFormed()).toBe(true);
  });
});

describe("Turnstile", () => {
  it("refuses a token Turnstile rejects", async () => {
    const { w, r, json } = await post(GOOD, { siteverify: { success: false, "error-codes": ["timeout-or-duplicate"] } });
    expect(r.status).toBe(403);
    expect(json).toEqual({ error: "challenge" });
    expect(w.sent).toHaveLength(0);
  });

  it("refuses a valid token issued to another hostname, or to none", async () => {
    for (const siteverify of [{ success: true, hostname: "evil.example" }, { success: true, hostname: "www.globalhost.ai" }, { success: true }]) {
      const { w, r } = await post(GOOD, { siteverify });
      expect(r.status).toBe(403);
      expect(w.sent).toHaveLength(0);
    }
  });

  it("sends nothing when siteverify can't be reached or answers nonsense", async () => {
    for (const siteverify of ["throw", "not an object", { success: "yes" }]) {
      const { w, r, json } = await post(GOOD, { siteverify });
      expect(r.status).toBe(502);
      expect(json).toEqual({ error: "challenge-unreachable" });
      expect(w.sent).toHaveLength(0);
    }
  });
});

describe("configuration and failures", () => {
  it.each([
    ["no email binding", { EMAIL: undefined }],
    ["no destination", { CONTACT_TO: undefined }],
    ["a malformed destination", { CONTACT_TO: "owner@example.com, other@example.com" }],
    ["no Turnstile secret", { TURNSTILE_SECRET: "" }],
  ])("with %s, POST answers 503 and GET hides the sitekey", async (_what, env) => {
    const { w, r, json } = await post(GOOD, { env });
    expect(r.status).toBe(503);
    expect(json).toEqual({ error: "unavailable" });
    expect(w.verifies).toHaveLength(0);
    const get = await handle(new Request(URL_), w.env, w.deps);
    expect(await get.json()).toEqual({ sitekey: null });
  });

  it("a malformed sitekey isn't handed to the page", async () => {
    const w = world({ env: { TURNSTILE_SITEKEY: '"><script>' } });
    expect(await (await handle(new Request(URL_), w.env, w.deps)).json()).toEqual({ sitekey: null });
  });

  it("a failed send is a 502 that logs the error code and leaks nothing", async () => {
    const err = Object.assign(new Error(`could not deliver to ${TO}`), { code: "E_RECIPIENT_PLAN_RESTRICTED" });
    const { w, r, json } = await post(GOOD, { sendError: err });
    expect(r.status).toBe(502);
    expect(json).toEqual({ error: "send" });
    expect(w.logs).toEqual([{ at: "contact", outcome: "send-failed", code: "E_RECIPIENT_PLAN_RESTRICTED" }]);
  });

  it("an error code that isn't shaped like one is logged as unknown", async () => {
    const err = Object.assign(new Error("x"), { code: `leak ${GOOD.email}` });
    const { w } = await post(GOOD, { sendError: err });
    expect(w.logs[0]?.code).toBe("unknown");
  });

  it("no log line or error answer ever carries what the visitor typed", async () => {
    const cases: Array<[unknown, WorldOptions]> = [
      [GOOD, {}],
      [{ ...GOOD, email: "bad address" }, {}],
      [GOOD, { siteverify: { success: false } }],
      [GOOD, { sendError: new Error(GOOD.message) }],
    ];
    for (const [body, opts] of cases) {
      const { w, json } = await post(body, opts);
      const out = JSON.stringify([w.logs, json]);
      for (const secret of [GOOD.name, GOOD.email, "bad address", GOOD.message, GOOD.token, SECRET, TO]) expect(out).not.toContain(secret);
    }
  });

  it("other methods are refused", async () => {
    const w = world();
    const r = await handle(new Request(URL_, { method: "PUT", body: "{}" }), w.env, w.deps);
    expect(r.status).toBe(405);
  });
});
