// The static ship page (ship-page/, ADR-0025 §4), held to the contracts it shares with core, the ship action and the
// MCP Worker: the same challenge, the same passkey JSON, strict links, and a page that can't be made to run anything
// but its own two files. Plus the GitHub Pages workflow that publishes it.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { OwnerPasskeySchema, parseOwnerPasskeys, shipChallenge, shipChallengeMessage, type ShipAttestation } from "@globalhost/core";
import { attestationStatus, DEFAULT_RP_ID } from "@globalhost/dispatch";
import { describe, expect, it } from "vitest";
import { jwkToCose } from "../src/ship-passkey.js";
import { SHIP_CONFIRM_TTL_S } from "../src/state.js";
import { SoftPasskey } from "./helpers.js";
import { asCredential, readShipPage, ROOT, shipCore, type ShipParams } from "./ship-page.js";

const SHIP_ORIGIN = "https://ship.globalhost.ai";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NONCE = "abcdefghijklmnopqrstuvwxyz012345";
const link = (over: Record<string, string> = {}) => new URLSearchParams({ v: "1", repo: "anlinguist/numu-know", pr: "12", sha: SHA, iat: "1796212800", nonce: NONCE, ...over }).toString();

describe("ship page: the challenge is core's", () => {
  it("matches core's message and challenge byte for byte, over many bindings", async () => {
    for (let i = 0; i < 200; i++) {
      const b = {
        repo: `${i % 3 ? "anlinguist" : "Some-Owner"}/repo.${randomBytes(4).toString("hex")}_x-${i}`,
        pr: 1 + Math.floor(Math.random() * 9_999_999_998),
        sha: randomBytes(20).toString("hex"),
        iat: 1_700_000_000 + i * 997,
        nonce: randomBytes(16 + (i % 32)).toString("base64url"),
      };
      expect(shipCore.shipChallengeMessage(b)).toBe(shipChallengeMessage(b));
      expect(await shipCore.shipChallenge(b)).toBe(await shipChallenge(b));
      expect(shipCore.b64url(await shipCore.shipChallengeBytes(b))).toBe(await shipChallenge(b));
    }
  });

  it("uses the Worker's link lifetime", () => {
    expect(shipCore.LINK_MAX_AGE_S).toBe(SHIP_CONFIRM_TTL_S);
    expect(shipCore.SHIP_RP_ID).toBe(DEFAULT_RP_ID);
    expect(shipCore.SHIP_ORIGIN).toBe(`https://${DEFAULT_RP_ID}`);
  });
});

describe("ship page: links", () => {
  it("reads the fragment, or the query when there's no fragment", () => {
    expect(shipCore.linkParams("#a=1", "?b=2")).toBe("a=1");
    expect(shipCore.linkParams("", "?b=2")).toBe("b=2");
    expect(shipCore.linkParams("#", "?b=2")).toBe("b=2");
  });

  it("parses a valid link, defaulting to the one baked-in endpoint", () => {
    const p = shipCore.parseShipParams(link({ cred: "c".repeat(22) }));
    expect(p).toEqual({ ok: true, value: { repo: "anlinguist/numu-know", pr: 12, sha: SHA, iat: 1796212800, nonce: NONCE, credentialId: "c".repeat(22), endpoint: "https://mcp.globalhost.ai/ship/confirm" } });
    expect(shipCore.parseShipParams(link({ return: "https://mcp.globalhost.ai/ship/confirm" })).ok).toBe(true);
  });

  it.each([
    ["an endpoint not baked into the page", { return: "https://evil.example/ship/confirm" }],
    ["a look-alike endpoint", { return: "https://mcp.globalhost.ai.evil.example/ship/confirm" }],
    ["the endpoint over http", { return: "http://mcp.globalhost.ai/ship/confirm" }],
    ["the endpoint with a query", { return: "https://mcp.globalhost.ai/ship/confirm?x=1" }],
    ["another version", { v: "2" }],
    ["an uppercase repo", { repo: "Anlinguist/numu-know" }],
    ["a repo with a path", { repo: "anlinguist/numu-know/../x" }],
    ["a short SHA", { sha: SHA.slice(0, 12) }],
    ["an uppercase SHA", { sha: SHA.toUpperCase() }],
    ["a PR with a leading zero", { pr: "012" }],
    ["a PR that isn't a number", { pr: "12abc" }],
    ["a fractional issue time", { iat: "1796212800.5" }],
    ["a short nonce", { nonce: "abc" }],
    ["a nonce with other characters", { nonce: `${NONCE}<` }],
    ["a malformed credential ID", { cred: "a b" }],
    ["an unknown field", { title: "Ship me" }],
  ])("refuses %s", (_name, over) => {
    expect(shipCore.parseShipParams(link(over)).ok).toBe(false);
  });

  it("refuses a repeated field (a second sha can't hide behind the first)", () => {
    expect(shipCore.parseShipParams(`${link()}&sha=${"f".repeat(40)}`).ok).toBe(false);
    expect(shipCore.parseShipParams(`${link()}&return=https://evil.example/`).ok).toBe(false);
  });

  it("refuses a link issued more than 10 minutes ago or more than a minute in the future", () => {
    const now = 1_796_212_800;
    expect(shipCore.freshness(now, now)).toBe("ok");
    expect(shipCore.freshness(now - 600, now)).toBe("ok");
    expect(shipCore.freshness(now - 601, now)).toBe("expired");
    expect(shipCore.freshness(now + 60, now)).toBe("ok");
    expect(shipCore.freshness(now + 61, now)).toBe("future");
  });

  it("strips control and bidi characters from text it shows", () => {
    expect(shipCore.plainText("a\u202eb\u0000c\u2066d")).toBe("a b c d");
    expect(shipCore.plainText("x".repeat(400))).toHaveLength(300);
  });
});

describe("ship page: confirming", () => {
  const params = (over: Partial<ShipParams> = {}): ShipParams => {
    const p = shipCore.parseShipParams(link());
    if (!p.ok) throw new Error(p.error);
    return { ...p.value, ...over };
  };

  it("signs with the ship RP ID over its own challenge, posts to the endpoint, and the ship action verifies the result", async () => {
    const key = await new SoftPasskey("ship.globalhost.ai", SHIP_ORIGIN).init();
    const p = params({ credentialId: key.id });
    let sent: { url: string; init: RequestInit } | undefined;
    const r = await shipCore.confirmShip({
      params: p,
      nowS: p.iat + 30,
      credentials: { get: async (o) => asCredential(await key.assert(shipCore.b64url(o.publicKey.challenge))) },
      fetch: async (url, init) => {
        sent = { url, init };
        return new Response(JSON.stringify({ message: "Confirmed.", done: true }), { status: 200 });
      },
    });
    expect(r).toEqual({ status: 200, done: true, message: "Confirmed." });
    expect(sent!.url).toBe("https://mcp.globalhost.ai/ship/confirm");
    expect(sent!.init).toMatchObject({ method: "POST", mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" });
    const body = JSON.parse(String(sent!.init.body)) as { repo: string; pr: number; sha: string; iat: number; nonce: string; response: { id: string; response: Record<string, string> } };
    expect(Object.keys(body).sort()).toEqual(["iat", "nonce", "pr", "repo", "response", "sha"]);
    // What the MCP server would post as the attestation, checked as the ship action checks it.
    const a: ShipAttestation = {
      v: 1,
      repo: body.repo,
      pr: body.pr,
      sha: body.sha,
      iat: body.iat,
      nonce: body.nonce,
      credentialId: body.response.id,
      authenticatorData: body.response.response.authenticatorData!,
      clientDataJSON: body.response.response.clientDataJSON!,
      signature: body.response.response.signature!,
    };
    const passkeys = [await key.publicJwk()];
    expect(await attestationStatus([a], { repo: "anlinguist/numu-know", pr: 12, sha: SHA, rpId: DEFAULT_RP_ID, passkeys })).toMatchObject({ status: "verified" });
    expect(await attestationStatus([a], { repo: "anlinguist/numu-know", pr: 12, sha: SHA, rpId: "mcp.globalhost.ai", passkeys })).toEqual({ status: "none" });
  });

  it("refuses an expired or future link, or an endpoint not baked in, without asking for the passkey or posting", async () => {
    const p = params();
    const never = { get: async () => expect.unreachable("asked for the passkey") };
    const noFetch = async () => expect.unreachable("posted");
    expect((await shipCore.confirmShip({ params: p, nowS: p.iat + 601, credentials: never, fetch: noFetch })).message).toContain("expired");
    expect((await shipCore.confirmShip({ params: p, nowS: p.iat - 61, credentials: never, fetch: noFetch })).message).toContain("future");
    expect((await shipCore.confirmShip({ params: { ...p, endpoint: "https://evil.example/" }, nowS: p.iat, credentials: never, fetch: noFetch })).message).toContain("unknown confirmation endpoint");
  });

  it("shows the server's reply as plain text and treats anything but done:true as not done", async () => {
    const key = await new SoftPasskey("ship.globalhost.ai", SHIP_ORIGIN).init();
    const p = params();
    const credentials = { get: async (o: { publicKey: { challenge: Uint8Array } }) => asCredential(await key.assert(shipCore.b64url(o.publicKey.challenge))) };
    const r = await shipCore.confirmShip({ params: p, nowS: p.iat, credentials, fetch: async () => new Response(JSON.stringify({ message: "x\u202e<b>y</b>", done: true }), { status: 403 }) });
    expect(r).toEqual({ status: 403, done: false, message: "x <b>y</b>" });
    const garbage = await shipCore.confirmShip({ params: p, nowS: p.iat, credentials, fetch: async () => new Response("<html>", { status: 502 }) });
    expect(garbage).toEqual({ status: 502, done: false, message: "Refused (HTTP 502)." });
  });
});

describe("ship page: registering the ship passkey", () => {
  it("asks for this RP ID, user verification, a discoverable credential if possible, no attestation", () => {
    const o = shipCore.registrationOptions((a) => a.fill(7)).publicKey;
    expect(o.rp.id).toBe("ship.globalhost.ai");
    expect(o.authenticatorSelection).toEqual({ residentKey: "preferred", requireResidentKey: false, userVerification: "required" });
    expect(o.attestation).toBe("none");
    expect(o.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -8, -257]);
  });

  it("prints the { id, jwk } JSON that owner-passkeys and SHIP_PASSKEYS take, from a real registration response", async () => {
    const key = await new SoftPasskey("ship.globalhost.ai", SHIP_ORIGIN).init();
    const reg = await key.register("x".repeat(43));
    const out = await shipCore.passkeyFromRegistration(shipCore.fromB64url(reg.response.attestationObject), shipCore.fromB64url(reg.rawId));
    expect(out).toEqual(await key.publicJwk());
    expect(OwnerPasskeySchema.parse(out)).toEqual(out);
    expect(parseOwnerPasskeys(JSON.stringify([out]))).toEqual([out]);
  });

  it("refuses a credential for another RP ID, without user verification, or with a mismatched credential ID", async () => {
    const wrong = await new SoftPasskey("mcp.globalhost.ai", "https://mcp.globalhost.ai").init();
    const r1 = await wrong.register("x".repeat(43));
    await expect(shipCore.passkeyFromRegistration(shipCore.fromB64url(r1.response.attestationObject), shipCore.fromB64url(r1.rawId))).rejects.toThrow("isn't for ship.globalhost.ai");
    const key = await new SoftPasskey("ship.globalhost.ai", SHIP_ORIGIN).init();
    const r2 = await key.register("x".repeat(43), { uv: false });
    await expect(shipCore.passkeyFromRegistration(shipCore.fromB64url(r2.response.attestationObject), shipCore.fromB64url(r2.rawId))).rejects.toThrow("user verification");
    const r3 = await key.register("x".repeat(43));
    await expect(shipCore.passkeyFromRegistration(shipCore.fromB64url(r3.response.attestationObject), new Uint8Array(16))).rejects.toThrow("doesn't match");
  });

  it("decodes the same COSE keys the Worker encodes from the JWK: ES256, Ed25519 and RS256", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
    const ed = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" });
    const jwks = [
      { kty: "EC" as const, crv: "P-256" as const, x: ec.x!, y: ec.y! },
      { kty: "OKP" as const, crv: "Ed25519" as const, x: ed.x! },
      { kty: "RSA" as const, n: rsa.n!, e: rsa.e! },
    ];
    for (const jwk of jwks) expect(shipCore.coseToJwk(shipCore.cborDecode(jwkToCose(jwk)).value)).toEqual(jwk);
  });

  it("refuses unsupported or malformed keys and CBOR", () => {
    expect(() => shipCore.coseToJwk(new Map<number, unknown>([[1, 2], [3, -35], [-1, 2]]))).toThrow("isn't supported");
    expect(() => shipCore.coseToJwk(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(31)], [-3, new Uint8Array(32)]]))).toThrow("bad key");
    expect(() => shipCore.cborDecode(new Uint8Array([0x5f]))).toThrow();
    expect(() => shipCore.cborDecode(new Uint8Array([0x42, 1]))).toThrow("truncated");
    expect(() => shipCore.cborDecode(new Uint8Array([0xa2, 1, 1, 1, 2]))).toThrow("duplicate");
  });
});

describe("ship page: the files GitHub Pages serves", () => {
  const html = { confirm: readShipPage("index.html"), register: readShipPage("register/index.html") };
  const js = readShipPage("ship.js") + readShipPage("ship-ui.js") + readShipPage("ship-core.js");

  it.each(Object.entries(html))("%s: a strict CSP, only its own scripts and styles, no inline code", (route, page) => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(page)?.[1] ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("require-trusted-types-for 'script'");
    expect(csp).not.toMatch(/unsafe-|data:|\*/);
    expect(csp).toContain(route === "confirm" ? "connect-src https://mcp.globalhost.ai https://api.github.com;" : "connect-src 'none'");
    // The CSP meta comes before any script or stylesheet.
    expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<script"));
    expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<link"));
    expect([...page.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual(['<script type="module" src="/ship.js">']);
    expect(page).toMatch(/<script type="module" src="\/ship.js"><\/script>/);
    expect(page).not.toMatch(/<style|style=|\son[a-z]+=/i);
    expect(page).toContain('<meta name="referrer" content="no-referrer">');
    expect(page).toContain(`data-route="${route}"`);
  });

  it("the scripts never parse HTML or evaluate strings, and talk only to GitHub's API and the baked-in endpoint", () => {
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setTimeout\(\s*["'`]|import\(/);
    const urls = [...js.matchAll(/https?:\/\/[^\s"'`)]+/g)].map((m) => m[0]);
    for (const u of urls) expect(u, u).toMatch(/^https:\/\/(ship\.globalhost\.ai|mcp\.globalhost\.ai\/ship\/confirm|api\.github\.com\/repos\/\$\{|github\.com\/\$\{)/);
    expect(readShipPage("ship-ui.js")).toMatch(/window\.top !== env\.window\.self/);
    expect(readShipPage("ship-ui.js")).toMatch(/location\.origin !== SHIP_ORIGIN/);
    // The confirm button starts disabled; the page enables it once the GitHub check settles.
    expect(html.confirm).toContain('<button id="confirm" type="button" disabled>');
    expect(html.confirm).toContain("PR title (editable by anyone with write access, including the MCP server");
    expect(readShipPage("ship-core.js")).toContain('Object.freeze(["https://mcp.globalhost.ai/ship/confirm"])');
  });

  it("is served at ship.globalhost.ai", () => {
    expect(readShipPage("CNAME")).toBe("ship.globalhost.ai\n");
  });
});

describe("ship page: the GitHub Pages workflow", () => {
  const wf = readFileSync(`${ROOT}.github/workflows/ship-page.yml`, "utf8");

  it("publishes only ship-page/ from main, on a push touching it or by hand", () => {
    expect(wf).toMatch(/\non:\n {2}push:\n {4}branches: \[main\]\n {4}paths:\n {6}- ship-page\/\*\*\n {6}- \.github\/workflows\/ship-page\.yml\n {2}workflow_dispatch:\n/);
    expect(wf).not.toMatch(/pull_request|workflow_run|schedule/);
    expect(wf.match(/if: github\.ref == 'refs\/heads\/main'/g)).toHaveLength(2);
    expect(wf).toMatch(/upload-pages-artifact@[0-9a-f]{40} # v[\d.]+\n {8}with:\n {10}path: ship-page\/\n/);
  });

  it("pins every action by SHA, runs no shell, and keeps permissions minimal per job", () => {
    const uses = [...wf.matchAll(/uses: ([^\s]+)/g)].map((m) => m[1]!);
    expect(uses.map((u) => u.split("@")[0])).toEqual(["actions/checkout", "actions/configure-pages", "actions/upload-pages-artifact", "actions/deploy-pages"]);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    expect(wf).not.toMatch(/^\s+(-\s+)?run:/m);
    expect(wf).toContain("persist-credentials: false");
    expect(wf).toMatch(/\npermissions: \{\}\n/);
    const build = wf.slice(wf.indexOf("  build:"), wf.indexOf("  deploy:"));
    const deploy = wf.slice(wf.indexOf("  deploy:"));
    expect(build).toMatch(/permissions:\n {6}contents: read #.*\n {6}pages: read #.*\n {4}steps:/);
    expect(deploy).toMatch(/permissions:\n {6}pages: write #.*\n {6}id-token: write #.*\n {4}steps:/);
    expect(deploy).toMatch(/environment:\n {6}name: github-pages\n/);
    expect(deploy).toContain("needs: build");
    expect(wf).not.toContain("secrets.");
    expect(wf).toMatch(/concurrency:\n {2}group: ship-page\n {2}cancel-in-progress: false\n/);
  });
});
