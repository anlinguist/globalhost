// The app's CSP, Trusted Types and the rest of its headers (ADR-0030 §5): on every response the Worker sends, and
// checked against the shell's own files, so no inline script, third-party origin or HTML sink can slip in.
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { CSP, CSP_DIRECTIVES, PERMISSIONS_POLICY, SECURITY_HEADERS, TT_POLICY } from "../src/worker/headers.js";
import { SAME_ORIGIN, makeHarness, type Harness } from "./helpers.js";

const pkg = new URL("../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, pkg), "utf8");
const directive = (name: string) => CSP_DIRECTIVES.find((d) => d.split(" ")[0] === name);

describe("the policy", () => {
  it("allows nothing but the app's own origin", () => {
    expect(directive("default-src")).toBe("default-src 'none'");
    expect(directive("script-src")).toBe("script-src 'self'");
    expect(directive("style-src")).toBe("style-src 'self'");
    expect(directive("connect-src")).toBe("connect-src 'self'");
    // blob: for previews of the owner's own attachments (images only), nothing else (ADR-0030 amendment, attachments).
    expect(directive("img-src")).toBe("img-src 'self' blob:");
    expect(directive("worker-src")).toBe("worker-src 'self'");
    expect(directive("manifest-src")).toBe("manifest-src 'self'");
    expect(directive("frame-src")).toBe("frame-src 'none'");
    expect(directive("frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive("form-action")).toBe("form-action 'none'");
    expect(directive("base-uri")).toBe("base-uri 'none'");
    expect(directive("object-src")).toBe("object-src 'none'");
    expect(CSP).not.toMatch(/unsafe-|https?:|\*|data:|nonce-|sha256-|strict-dynamic/);
    expect(CSP_DIRECTIVES.filter((d) => d.includes("blob:"))).toEqual(["img-src 'self' blob:"]);
  });

  it("requires Trusted Types, with one policy that only the service worker registration uses", () => {
    expect(directive("require-trusted-types-for")).toBe("require-trusted-types-for 'script'");
    expect(directive("trusted-types")).toBe(`trusted-types ${TT_POLICY}`);
    expect(CSP).not.toContain("allow-duplicates");
    const app = read("src/client/app.ts");
    expect(app).toContain(`const TT_POLICY = "${TT_POLICY}";`);
    expect(app.match(/\.createPolicy\(/g)).toHaveLength(1);
    expect(app).toMatch(/if \(input !== SW_URL\) throw/);
  });

  it("turns WebAuthn off on the app's origin: no passkey ceremony can run in the app", () => {
    expect(PERMISSIONS_POLICY).toContain("publickey-credentials-get=()");
    expect(PERMISSIONS_POLICY).toContain("publickey-credentials-create=()");
    for (const f of clientSources()) {
      const src = read(f);
      expect(src, f).not.toMatch(/navigator\.credentials|PublicKeyCredential|webauthn/i);
    }
  });
});

describe("every response carries the headers", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  const expectHeaders = (r: Response, what: string) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(r.headers.get(k), `${what}: ${k}`).toBe(v);
  };

  it("the shell, its code, the API, refusals and errors", async () => {
    const cases: Array<[string, Response]> = [
      ["/", await h.fetch("/")],
      ["/app.js", await h.fetch("/app.js")],
      ["missing asset", await h.fetch("/nope.js")],
      ["/api/session", await h.fetch("/api/session")],
      ["no access", await h.fetch("/", { jwt: null })],
      ["csrf", await h.fetch("/api/tool", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })],
      ["405", await h.fetch("/api/connect")],
      ["404 api", await h.fetch("/api/nope")],
      ["callback page", await h.fetch("/oauth/callback?error=x")],
      ["bad tool", await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "file_idea" }) })],
      ["misconfigured", await (await makeHarness({ ACCESS_AUD: "" })).fetch("/")],
    ];
    for (const [what, r] of cases) expectHeaders(r, what);
  });

  it("drops whatever framing or CORS headers an asset came with, and never caches owner data", async () => {
    const shell = await h.fetch("/");
    expect(shell.headers.get("access-control-allow-origin")).toBeNull();
    expect(shell.headers.get("cache-control")).toBe("no-cache");
    expect((await h.fetch("/api/session")).headers.get("cache-control")).toBe("no-store");
    expect((await h.fetch("/nope.js")).headers.get("cache-control")).toBe("no-store");
  });
});

function clientSources(): string[] {
  return [...readdirSync(new URL("src/client/", pkg)).map((f) => `src/client/${f}`), "src/sw/sw.ts"];
}

describe("the shell's own files", () => {
  it("index.html has no inline script, style or handler, and loads nothing from elsewhere", () => {
    const html = read("public/index.html");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toBe(' type="module" src="/app.js"');
    expect(scripts[0]![2]).toBe("");
    expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=|<iframe|<form|<base|<object|<embed|javascript:/i);
    // Every URL attribute is same-origin and absolute-path.
    for (const m of html.matchAll(/\s(?:src|href)="([^"]*)"/g)) expect(m[1], m[0]).toMatch(/^\/[a-z#]|^#\//);
    expect(html).not.toMatch(/https?:\/\//);
    // Access sits in front of the manifest too: it must be fetched with the Access cookie.
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">');
  });

  it("the manifest is same-origin and installable, with the PNG icons BRAND.md names", () => {
    const m = JSON.parse(read("public/manifest.webmanifest")) as Record<string, unknown>;
    expect(m).toMatchObject({ display: "standalone", scope: "/", start_url: "/#/chat", id: "/", theme_color: "#0F1B16", background_color: "#0F1B16", name: "Ghost", short_name: "Ghost" });
    const icons = m.icons as Array<{ src: string; sizes: string; type: string; purpose: string }>;
    for (const icon of icons) expect(icon.src).toMatch(/^\/[a-z0-9-]+\.(svg|png)$/);
    expect(icons.filter((i) => i.type === "image/png").map((i) => [i.src, i.sizes, i.purpose])).toEqual([
      ["/icon-192.png", "192x192", "any"],
      ["/icon-512.png", "512x512", "any"],
      ["/icon-maskable-512.png", "512x512", "maskable"],
    ]);
    expect(JSON.stringify(m)).not.toMatch(/https?:\/\//);
  });

  it("index.html names a PNG apple-touch icon (iOS ignores an SVG one) and the favicons", () => {
    const html = read("public/index.html");
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">');
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(html).toContain('href="/favicon-32.png"');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    expect(html).toMatch(/<meta name="theme-color" content="#F4EFE4" media="\(prefers-color-scheme: light\)">/);
    expect(html).toMatch(/<meta name="theme-color" content="#0F1B16" media="\(prefers-color-scheme: dark\)">/);
  });

  it("`hidden` beats every display rule, so the inbox count stays hidden while there's none", () => {
    const css = read("public/styles.css");
    // .badge and .bar-icon set their own display, which would otherwise override the UA's [hidden] rule.
    expect(css).toMatch(/^\[hidden\] \{ display: none !important; \}$/m);
    const html = read("public/index.html");
    expect(html).toContain('<span class="badge" id="inbox-count" hidden></span>');
    // The header: Chats, Inbox, New chat, Settings, each a labelled button; no Chat link, no cost.
    for (const [id, label] of [["open-chats", "Chats"], ["open-inbox", "Inbox"], ["new-chat", "New chat"], ["open-settings", "Settings"]]) {
      expect(html).toContain(`<button class="bar-icon" id="${id}" type="button" aria-label="${label}">`);
    }
    expect(html).not.toMatch(/chat-link|G\.Host/);
    expect(html).toContain("<title>Ghost</title>");
  });

  it("the stylesheet loads no fonts, images or imports from anywhere", () => {
    const css = read("public/styles.css");
    expect(css).not.toMatch(/@import|url\(|@font-face/);
  });

  it("the client code uses no HTML sink, eval, or other origin", () => {
    for (const f of clientSources()) {
      const src = read(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment|srcdoc|\beval\(|new Function|setTimeout\(\s*["'`]|importScripts/);
      expect(src, f).not.toMatch(/\.setAttribute\(\s*["'`](on|style)/i);
      // The SVG namespace names no origin; it's the one http: string allowed (icons.ts builds the line icons).
      expect(src.replace('"http://www.w3.org/2000/svg"', ""), f).not.toMatch(/http:\/\//);
      for (const m of src.matchAll(/https:\/\/([a-z0-9.-]+)/g)) expect(["mcp.globalhost.ai", "ship.globalhost.ai", "github.com"], `${f}: ${m[0]}`).toContain(m[1]);
    }
  });

  it("the client only fetches its own /api", () => {
    for (const f of clientSources().filter((f) => f !== "src/sw/sw.ts")) {
      for (const m of read(f).matchAll(/\bfetch\(([^,)]*)/g)) expect(m[1], f).toBe("path");
    }
    expect(read("src/client/api.ts").match(/request\("([^"]+)"/g)).toEqual(['request("/api/session"', 'request("/api/connect"', 'request("/api/disconnect"', 'request("/api/tool"']);
  });
});

describe("the build", () => {
  const dist = (p: string) => readFileSync(new URL(`dist/public/${p}`, pkg), "utf8");

  it("fills the service worker's build id and shell, and keeps it a classic script", () => {
    const sw = dist("sw.js");
    expect(sw).not.toContain("__GHOST_");
    expect(sw).toMatch(/const BUILD_ID = "[0-9a-f]{16}";/);
    const shell = JSON.parse(/const SHELL = (\[.*\]);/.exec(sw)![1]!) as string[];
    expect(shell).toEqual(expect.arrayContaining(["/", "/app.js", "/render.js", "/links.js", "/routes.js", "/api.js", "/model.js", "/view.js", "/styles.css", "/manifest.webmanifest", "/icon.svg", "/apple-touch-icon.png", "/icon-192.png"]));
    expect(shell).not.toContain("/sw.js");
    expect(sw).not.toMatch(/^\s*(import|export)\b/m);
    // Never caches the API or the OAuth callback.
    expect(sw).toContain('path.startsWith("/api/") || path.startsWith("/oauth/")');
  });

  it("ships the brand icons from docs/brand unchanged", () => {
    expect(dist("icon.svg")).toBe(readFileSync(new URL("../../docs/brand/g-host-icon.svg", pkg), "utf8"));
    expect(dist("favicon.svg")).toBe(readFileSync(new URL("../../docs/brand/favicon.svg", pkg), "utf8"));
    expect(dist("mark-ink.svg")).toBe(readFileSync(new URL("../../docs/brand/g-host-mark.svg", pkg), "utf8"));
    expect(dist("mark-paper.svg")).toBe(dist("mark-ink.svg").replace('fill="#16261F"', 'fill="#F1EAD8"'));
    for (const f of ["mark-ink.svg", "mark-paper.svg"]) expect(dist(f)).not.toMatch(/<style|<script|href=/);
  });

  it("renders the PNG icons at their sizes, and a favicon.ico holding the 32px PNG", () => {
    const bytes = (p: string) => readFileSync(new URL(`dist/public/${p}`, pkg));
    const size = (p: string) => {
      const b = bytes(p);
      expect(b.subarray(0, 8).toString("hex"), p).toBe("89504e470d0a1a0a");
      return [b.readUInt32BE(16), b.readUInt32BE(20)];
    };
    expect(size("icon-192.png")).toEqual([192, 192]);
    expect(size("icon-512.png")).toEqual([512, 512]);
    expect(size("icon-maskable-512.png")).toEqual([512, 512]);
    expect(size("apple-touch-icon.png")).toEqual([180, 180]);
    expect(size("favicon-32.png")).toEqual([32, 32]);
    expect(size("favicon-dark-32.png")).toEqual([32, 32]);
    const ico = bytes("favicon.ico");
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4), ico.readUInt32LE(18)]).toEqual([0, 1, 1, 22]);
    expect(ico.subarray(22).equals(bytes("favicon-32.png"))).toBe(true);
  });
});
