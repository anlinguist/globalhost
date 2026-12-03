// The static share page (ship-page/share/, ADR-0026 §3), held to the contracts it shares with core and the router: the
// same link parser, the same challenge, a strict page that runs only its own files, and no way for another origin to
// use the ship passkey.
import { existsSync, readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { buildShareLinkFragment, isShareEmail, parseGuestHost, parseShareLink, SHARE_LINK_MAX_AGE_S, SHARE_MAX_HOSTS, SHARE_MAX_LIFETIME_S, shareChallenge, shareChallengeMessage, type ShareFields } from "@globalhost/core";
import { describe, expect, it } from "vitest";
import { SHARE_CONFIRM_TTL_S } from "../src/state.js";
import { SoftPasskey } from "./helpers.js";
import { asCredential, readShipPage, SHIP_PAGE_DIR } from "./ship-page.js";
import { shareCore } from "./share-page.js";

const HOST = "numu-know-web-pr-58-share.globalhost.ai";
const API = "numu-know-api-pr-58-share.globalhost.ai";
const FIELDS: ShareFields = { epoch: 1, repo: "anlinguist/numu-know", pr: 58, hosts: [API, HOST], email: "guest+x@example.com", iat: 1_796_212_800, exp: 1_796_212_800 + 30 * 86400, nonce: "abcdefghijklmnopqrstuvwxyz012345" };

/** Links that pass and links that don't, in every way the parser checks. */
function vectors(): string[] {
  const base = new URLSearchParams(buildShareLinkFragment(FIELDS));
  const v = (over: Record<string, string | null>) => {
    const q = new URLSearchParams(base);
    for (const [k, x] of Object.entries(over)) {
      if (x === null) q.delete(k);
      else q.set(k, x);
    }
    return q.toString();
  };
  const out = [base.toString(), buildShareLinkFragment(FIELDS, "c".repeat(30)), "", "v=1", `${base}&email=a%40b.co`, `${base}&zz=1`, "x".repeat(4001)];
  const fields: Record<string, string[]> = {
    v: ["0", "2", "1.0", ""],
    epoch: ["0", "1000000000", "1000000001", "-1", "01", "1e3", ""],
    repo: ["a/b", "A/b", "a/b/c", "a", "-/x", ""],
    pr: ["1", "9999999", "10000000", "058", "0", ""],
    hosts: [HOST, `${API},${HOST}`, `${HOST},${API}`, `${HOST},${HOST}`, `${HOST},`, "numu-know-web-pr-59-share.globalhost.ai", "numu-know-web-pr-58.globalhost.ai", "numu-know-web-dev-share.globalhost.ai", HOST.toUpperCase(), "numu--know-web-pr-58-share.globalhost.ai", `${"a".repeat(60)}-web-pr-58-share.globalhost.ai`, ""],
    email: ["a@b.co", "A@b.co", "a b@c.co", "<a@b.co>", "a@b", "a,b@c.co", "a:b@c.co", "ü@b.co", `${"a".repeat(65)}@b.co`, `a@${"b".repeat(250)}.co`, ""],
    iat: ["1", "100000000000", "100000000001", "1.5", "0", ""],
    exp: [String(FIELDS.iat + 1), String(FIELDS.iat), String(FIELDS.iat + SHARE_MAX_LIFETIME_S), String(FIELDS.iat + SHARE_MAX_LIFETIME_S + 1), ""],
    nonce: ["a".repeat(22), "a".repeat(21), "a".repeat(128), "a".repeat(129), "abc<defghijklmnopqrstuvwxyz", ""],
    cred: ["c".repeat(16), "c".repeat(15), "a b".repeat(10)],
  };
  for (const [k, xs] of Object.entries(fields)) {
    out.push(v({ [k]: null }));
    for (const x of xs) out.push(v({ [k]: x }));
  }
  for (let i = 0; i < 50; i++) out.push(v({ nonce: randomBytes(16 + (i % 40)).toString("base64url"), pr: String(1 + i), hosts: `numu-know-web-pr-${1 + i}-share.globalhost.ai` }));
  return out;
}

describe("share page ≡ core", () => {
  it("parses every link exactly as core's parseShareLink does", () => {
    let ok = 0;
    for (const raw of vectors()) {
      expect(shareCore.parseShareLink(raw), raw.slice(0, 200)).toEqual(parseShareLink(raw));
      if (parseShareLink(raw).ok) ok++;
    }
    expect(ok).toBeGreaterThan(20);
  });

  it("checks guest hosts and emails as core does", () => {
    for (const h of [HOST, API, "numu-know-web-pr-58.globalhost.ai", "x-pr-1-share.globalhost.ai", "a-b-pr-1-share.globalhost.ai", "xn--a-b-pr-1-share.globalhost.ai", "a-b-pr-01-share.globalhost.ai", ""]) {
      expect(shareCore.parseGuestHost(h), h).toEqual(parseGuestHost(h));
    }
    for (const e of ["a@b.co", "A@b.co", "a..b@c.co", ".a@b.co", "a@-b.co", `${"a".repeat(64)}@b.co`, `${"a".repeat(65)}@b.co`, 5, null]) {
      expect(shareCore.isShareEmail(e), String(e)).toBe(isShareEmail(e));
    }
  });

  it("computes core's challenge byte for byte", async () => {
    for (let i = 0; i < 100; i++) {
      const f: ShareFields = { ...FIELDS, epoch: i, pr: 1 + i, hosts: i % 2 ? [`numu-know-web-pr-${1 + i}-share.globalhost.ai`] : [`numu-know-web-pr-${1 + i}-share.globalhost.ai`, `numu-know-api-pr-${1 + i}-share.globalhost.ai`], nonce: randomBytes(16 + (i % 30)).toString("base64url"), iat: FIELDS.iat + i, exp: FIELDS.iat + i + 86400 * (1 + (i % 30)) };
      expect(shareCore.shareChallengeMessage(f)).toBe(shareChallengeMessage(f));
      expect(await shareCore.shareChallenge(f)).toBe(await shareChallenge(f));
    }
  });

  it("uses the same limits as core and the Worker", () => {
    expect(shareCore.LINK_MAX_AGE_S).toBe(SHARE_LINK_MAX_AGE_S);
    expect(shareCore.LINK_MAX_AGE_S).toBe(SHARE_CONFIRM_TTL_S);
    expect(shareCore.SHARE_MAX_LIFETIME_S).toBe(SHARE_MAX_LIFETIME_S);
    expect(shareCore.SHARE_MAX_HOSTS).toBe(SHARE_MAX_HOSTS);
    expect(shareCore.SHIP_RP_ID).toBe("ship.globalhost.ai");
    expect(shareCore.SHARE_CONFIRM_ENDPOINT).toBe("https://mcp.globalhost.ai/share/confirm");
  });
});

describe("share page: helpers", () => {
  it("reads only the fragment, splits the email at its last @, and says how long the share lasts", () => {
    expect(shareCore.fragmentOf("#a=1")).toBe("a=1");
    expect(shareCore.splitEmail("a+b@mail.example.com")).toEqual({ local: "a+b", domain: "mail.example.com" });
    expect(shareCore.lifetimeText(0, 86400)).toBe("1 day");
    expect(shareCore.lifetimeText(0, 3 * 86400)).toBe("3 days");
    expect(shareCore.lifetimeText(0, 5 * 3600)).toBe("about 5 hours");
    expect(shareCore.guestLinks([HOST])).toEqual([`https://${HOST}/`]);
  });

  it("refuses a link older than 10 minutes or more than a minute ahead", () => {
    const now = 1_796_212_800;
    expect(shareCore.freshness(now - 600, now)).toBe("ok");
    expect(shareCore.freshness(now - 601, now)).toBe("expired");
    expect(shareCore.freshness(now + 61, now)).toBe("future");
  });

  it("asks for the ship passkey with UV over its own challenge and posts exactly the link's fields to the baked-in endpoint", async () => {
    const key = await new SoftPasskey("ship.globalhost.ai", "https://ship.globalhost.ai").init();
    const link = { ...FIELDS, credentialId: key.id };
    let asked: { rpId: string; userVerification: string; challenge: Uint8Array; allowCredentials: Array<{ id: Uint8Array }> } | undefined;
    let sent: { url: string; init: RequestInit } | undefined;
    const r = await shareCore.confirmShare({
      link,
      nowS: FIELDS.iat + 10,
      credentials: {
        get: async (o) => {
          asked = o.publicKey;
          return asCredential(await key.assert(shareCore.b64url(o.publicKey.challenge)));
        },
      },
      fetch: async (url, init) => {
        sent = { url, init };
        return new Response(JSON.stringify({ message: "Shared.", done: true }), { status: 200 });
      },
    });
    expect(r).toEqual({ status: 200, done: true, message: "Shared." });
    expect(asked).toMatchObject({ rpId: "ship.globalhost.ai", userVerification: "required" });
    expect(shareCore.b64url(asked!.challenge)).toBe(await shareChallenge(FIELDS));
    expect(asked!.allowCredentials.map((c) => shareCore.b64url(c.id))).toEqual([key.id]);
    expect(sent!.url).toBe("https://mcp.globalhost.ai/share/confirm");
    expect(sent!.init).toMatchObject({ method: "POST", mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(Object.keys(JSON.parse(String(sent!.init.body))).sort()).toEqual(["email", "epoch", "exp", "hosts", "iat", "nonce", "pr", "repo", "response", "v"]);
  });

  it("refuses an expired link without asking for the passkey, and shows a hostile reply as plain text, not done", async () => {
    const never = { get: async () => expect.unreachable("asked for the passkey") };
    const r = await shareCore.confirmShare({ link: { ...FIELDS, credentialId: null }, nowS: FIELDS.iat + 601, credentials: never, fetch: async () => expect.unreachable("posted") });
    expect(r.message).toContain("expired");
    const key = await new SoftPasskey("ship.globalhost.ai", "https://ship.globalhost.ai").init();
    const bad = await shareCore.confirmShare({
      link: { ...FIELDS, credentialId: null },
      nowS: FIELDS.iat,
      credentials: { get: async (o) => asCredential(await key.assert(shareCore.b64url(o.publicKey.challenge))) },
      fetch: async () => new Response(JSON.stringify({ message: "x‮<b>y</b>", done: true }), { status: 403 }),
    });
    expect(bad).toEqual({ status: 403, done: false, message: "x <b>y</b>" });
  });
});

describe("share page: the files GitHub Pages serves", () => {
  const html = readShipPage("share/index.html");
  const js = ["share/share.js", "share/share-ui.js", "share/share-core.js"].map(readShipPage).join("\n");

  it("has a strict CSP before anything loads, talks only to the MCP server, and runs only its own module", () => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? "";
    for (const d of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src https://mcp.globalhost.ai;", "base-uri 'none'", "form-action 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toMatch(/unsafe-|data:|\*|api\.github\.com/);
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script"));
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<link"));
    expect([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual(['<script type="module" src="/share/share.js">']);
    expect(html).not.toMatch(/<style|style=|\son[a-z]+=/i);
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('data-route="share"');
    expect(html).toContain('<button id="confirm" type="button" disabled>');
  });

  it("states the fixed warning about unreviewed agent-written code on dev data", () => {
    expect(html).toContain("The preview runs unreviewed, agent-written code on dev data.");
  });

  it("never parses HTML, evaluates strings, uses window.opener or takes a return URL; only the baked-in endpoint", () => {
    // Code only: the comments explain why these are absent.
    const code = js.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setTimeout\(|import\(|opener|postMessage/);
    expect(code).not.toMatch(/\breturn=|returnUrl|redirect/i);
    const urls = [...code.matchAll(/https?:\/\/[^\s"'`)]+/g)].map((m) => m[0]);
    for (const u of urls) expect(u, u).toMatch(/^https:\/\/(mcp\.globalhost\.ai\/share\/confirm$|github\.com\/\$\{|\$\{)/);
    expect(readShipPage("share/share-ui.js")).toMatch(/window\.top !== env\.window\.self/);
    expect(readShipPage("share/share-ui.js")).toMatch(/location\.origin !== SHIP_ORIGIN/);
    expect(readShipPage("share/share-ui.js")).not.toContain("location.search");
  });

  it("publishes no WebAuthn related-origins file: no other origin can ask for the ship passkey (ADR-0025 §4)", () => {
    expect(existsSync(`${SHIP_PAGE_DIR}.well-known`)).toBe(false);
    const all = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? all(`${dir}${d.name}/`) : [`${dir}${d.name}`]));
    expect(all(SHIP_PAGE_DIR).filter((f) => /webauthn/i.test(f))).toEqual([]);
  });
});
