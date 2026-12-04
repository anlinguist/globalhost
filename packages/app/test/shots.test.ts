// Preview screenshots under a briefing (ADR-0024, amendment 2026-12-04 "Screenshots in briefings"): the Worker's shot
// route, the `shots` event's checks, and the strip (labels are text; the only image source is the shot route).
import { describe, expect, it } from "vitest";
import { parseChatEvent, shotUrl } from "../src/client/chat-model.js";
import { shotStrip } from "../src/client/shot-strip.js";
import { CSP_DIRECTIVES } from "../src/worker/headers.js";
import { isPng, MAX_SHOT_BYTES, shotBuckets } from "../src/worker/shots.js";
import { doc, type FakeElement } from "./fakedom.js";
import { makeHarness } from "./helpers.js";

const BACKEND = "https://globalhost-ghost-abc123-uc.a.run.app";
const BUCKETS = JSON.stringify({ "338675328": "numu-know-dev-previews" });
const SHA12 = "3f9c2a1b7d40";
const GOOD = `/api/ghost/shot/338675328/58/${SHA12}/mobile-learn.png`;
const OBJECT = `https://storage.googleapis.com/numu-know-dev-previews/pr-58/${SHA12}/mobile-learn.png`;

function png(extra = 32): Uint8Array {
  const b = new Uint8Array(33 + extra);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0x86, 0, 0, 3, 0x4c]);
  return b;
}

async function withBucket(answer: (url: string) => Response = () => new Response(png(), { status: 200 }), env: Record<string, string> = {}) {
  const h = await makeHarness({ GHOST_CHAT: "on", GHOST_BACKEND_URL: BACKEND, GHOST_SHOT_BUCKETS: BUCKETS, ...env });
  const urls: string[] = [];
  const certs = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    if (input.startsWith("https://storage.googleapis.com/")) {
      expect(init.redirect).toBe("manual");
      urls.push(input);
      return answer(input);
    }
    return certs(input, init);
  };
  return { h, urls };
}

describe("GET /api/ghost/shot/<repo-id>/<pr>/<sha12>/<file>", () => {
  it("serves the configured bucket's PNG as image/png, nosniff, sandboxed, private", async () => {
    const { h, urls } = await withBucket();
    const r = await h.fetch(GOOD);
    expect(r.status).toBe(200);
    expect(urls).toEqual([OBJECT]);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toMatch(/^private,/);
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(png());
  });

  it("needs the Access JWT like everything else", async () => {
    const { h, urls } = await withBucket();
    expect((await h.fetch(GOOD, { jwt: null })).status).toBe(403);
    expect(urls).toEqual([]);
  });

  it("refuses every bad segment without reaching the bucket", async () => {
    const { h, urls } = await withBucket();
    const bad = [
      `/api/ghost/shot/999/58/${SHA12}/mobile-learn.png`, // a repo with no configured bucket
      `/api/ghost/shot/0338675328/58/${SHA12}/mobile-learn.png`,
      `/api/ghost/shot/numu-know/58/${SHA12}/mobile-learn.png`,
      `/api/ghost/shot/338675328/0/${SHA12}/mobile-learn.png`,
      `/api/ghost/shot/338675328/58x/${SHA12}/mobile-learn.png`,
      `/api/ghost/shot/338675328/58/${SHA12.toUpperCase()}/mobile-learn.png`,
      `/api/ghost/shot/338675328/58/${SHA12}0/mobile-learn.png`,
      `/api/ghost/shot/338675328/58/${SHA12}/tablet-learn.png`,
      `/api/ghost/shot/338675328/58/${SHA12}/mobile-learn.svg`,
      `/api/ghost/shot/338675328/58/${SHA12}/mobile-learn.png/x`,
      `/api/ghost/shot/338675328/58/${SHA12}/mobile-..%2F..%2Fx.png`,
      `/api/ghost/shot/338675328/58/${SHA12}/%2e%2e`,
      `/api/ghost/shot/338675328/58/${SHA12}/..`,
      `/api/ghost/shot/338675328/58/${SHA12}/mobile-a.b.png`,
      `/api/ghost/shot/338675328//58/${SHA12}/mobile-learn.png`,
      `${GOOD}?x=1`,
    ];
    for (const p of bad) expect((await h.fetch(p)).status, p).toBe(404);
    expect((await h.fetch(GOOD, { method: "POST" })).status).toBe(405);
    expect(urls).toEqual([]);
  });

  it("refuses what isn't a PNG, or is too big, and passes nothing else through", async () => {
    for (const [body, headers] of [
      ["<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>", {}],
      ["<html><script>alert(1)</script>", {}],
      [new Uint8Array(MAX_SHOT_BYTES + 1), {}],
      [png(), { "content-length": String(MAX_SHOT_BYTES + 1) }],
    ] as const) {
      const { h } = await withBucket(() => new Response(body as ConstructorParameters<typeof Response>[0], { status: 200, headers }));
      const r = await h.fetch(GOOD);
      expect(r.status).toBe(502);
      expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
    }
    const { h } = await withBucket(() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
    const r = await h.fetch(GOOD);
    expect(r.status).toBe(502);
    expect(r.headers.get("location")).toBeNull();
  });

  it("is off with chat off, and with no or a malformed bucket map", async () => {
    const { h, urls } = await withBucket(undefined, { GHOST_CHAT: "off" });
    expect((await h.fetch(GOOD)).status).toBe(404);
    h.env.GHOST_CHAT = "on";
    for (const v of ["", "not json", '["x"]', '{"338675328":"Evil Bucket/"}', '{"x":"numu-know-dev-previews"}']) {
      h.env.GHOST_SHOT_BUCKETS = v;
      expect((await h.fetch(GOOD)).status, v).toBe(404);
    }
    expect(urls).toEqual([]);
    expect(shotBuckets({ GHOST_SHOT_BUCKETS: BUCKETS }).get("338675328")).toBe("numu-know-dev-previews");
  });

  it("checks the PNG signature and IHDR", () => {
    expect(isPng(png())).toBe(true);
    const bad = png();
    bad[1] = 0;
    expect(isPng(bad)).toBe(false);
    expect(isPng(png().slice(0, 20))).toBe(false);
  });

  it("leaves the CSP's img-src at 'self' blob:", () => {
    expect(CSP_DIRECTIVES).toContain("img-src 'self' blob:");
  });
});

const EVENT = {
  type: "shots",
  repoId: "338675328",
  pr: 58,
  sha12: SHA12,
  shots: [
    { route: "/learn", vp: "mobile", file: "mobile-learn.png", targeted: true },
    { route: "/", vp: "mobile", file: "mobile-home.png", targeted: false },
  ],
};

describe("the shots event", () => {
  it("parses a good one", () => {
    expect(parseChatEvent(EVENT)).toEqual(EVENT);
  });

  it("drops the whole event for any bad field", () => {
    const bad: Array<Record<string, unknown>> = [
      { repoId: "../x" },
      { repoId: 338675328 },
      { pr: 0 },
      { pr: "58" },
      { sha12: "../../../../x" },
      { sha12: SHA12.toUpperCase() },
      { shots: [] },
      { shots: Array.from({ length: 5 }, () => EVENT.shots[1]) },
      { shots: [{ ...EVENT.shots[0], file: "../evil.png" }] },
      { shots: [{ ...EVENT.shots[0], file: "https://evil.example/x.png" }] },
      { shots: [{ ...EVENT.shots[0], file: "desktop-learn.png" }] },
      { shots: [{ ...EVENT.shots[0], route: "//evil.com" }] },
      { shots: [{ ...EVENT.shots[0], route: "/a/../b" }] },
      { shots: [{ ...EVENT.shots[0], route: "<img src=x onerror=alert(1)>" }] },
    ];
    for (const b of bad) expect(parseChatEvent({ ...EVENT, ...b }), JSON.stringify(b)).toBeNull();
  });

  it("builds only the app's own shot route", () => {
    expect(shotUrl(EVENT, EVENT.shots[0] as never)).toBe(`/api/ghost/shot/338675328/58/${SHA12}/mobile-learn.png`);
  });
});

describe("the strip", () => {
  it("shows each route as plain text under a button over its image; the image comes from the shot route only", () => {
    const set = parseChatEvent({ ...EVENT, shots: [{ route: "/learn", vp: "mobile", file: "mobile-learn.png", targeted: true }] });
    const opened: number[] = [];
    const strip = shotStrip(doc, set as Extract<typeof set & object, { type: "shots" }>, (i) => opened.push(i)) as FakeElement;
    const all = strip.all();
    expect(all.map((e) => e.tag)).toEqual(["div", "div", "button", "img", "span"]);
    expect(all.find((e) => e.tag === "span")!.textContent).toBe("/learn");
    expect(all.find((e) => e.tag === "img")!.attrs.get("src")).toBe(`/api/ghost/shot/338675328/58/${SHA12}/mobile-learn.png`);
    expect(all.some((e) => e.tag === "a")).toBe(false);
    for (const e of all) for (const k of e.attrs.keys()) expect(["role", "aria-label", "type", "src", "alt", "loading", "decoding"]).toContain(k);
    all.find((e) => e.tag === "button")!.listeners[0]!();
    expect(opened).toEqual([0]);
  });
});
