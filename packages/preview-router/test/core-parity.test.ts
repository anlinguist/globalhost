// The router's import-free share logic must agree with core's definition (ADR-0026 §3, §4): the message, the
// challenge, the guest host and email rules, DER conversion and every verification verdict, on shared vectors.
import { randomBytes, sign } from "node:crypto";
import * as core from "@globalhost/core";
import { describe, expect, it } from "vitest";
import * as router from "../src/index.js";
import { API_HOST, GUEST, HOST, HOST_59, NOW, passkey, REPOS, SoftPasskey, type Tamper } from "./fixtures.js";

const repos = new Map(Object.entries(REPOS));

describe("router ≡ core: message and challenge", () => {
  it("agree byte for byte over many field sets", async () => {
    for (let i = 0; i < 200; i++) {
      const n = 1 + (i % 9_999_999);
      const f = {
        epoch: i * 7,
        repo: `owner-${i}/repo.${randomBytes(3).toString("hex")}_x`,
        pr: n,
        hosts: [`p${i}-web-pr-${n}-share.globalhost.ai`, `a${i}-api-pr-${n}-share.globalhost.ai`, `z-x${i}-pr-${n}-share.globalhost.ai`].slice(0, 1 + (i % 3)),
        email: `g.${i}+t@ex-${i}.example.com`,
        iat: 1_700_000_000 + i * 997,
        exp: 1_700_000_000 + i * 997 + 3600,
        nonce: randomBytes(16 + (i % 32)).toString("base64url"),
      };
      expect(router.shareChallengeMessage(f)).toBe(core.shareChallengeMessage(f));
      expect(await router.shareChallenge(f)).toBe(await core.shareChallenge(f));
    }
  });

  it("agree on guest hosts, emails and record keys", () => {
    const hosts = [
      HOST,
      API_HOST,
      "numu-know-web-dev-share.globalhost.ai",
      "numu-know-web-pr-58.globalhost.ai",
      "numu-know-web-pr-058-share.globalhost.ai",
      "Numu-web-pr-1-share.globalhost.ai",
      "a--b-web-pr-1-share.globalhost.ai",
      `${"a".repeat(43)}-web-pr-1-share.globalhost.ai`,
      `${"a".repeat(44)}-web-pr-1-share.globalhost.ai`,
      "x.numu-web-pr-1-share.globalhost.ai",
      "numu-web-pr-1-share.globalhost.ai.evil.com",
    ];
    for (const h of hosts) {
      const r = router.parseHost(h);
      const c = core.parseGuestHost(h);
      expect(r?.kind === "share" ? { product: r.product, part: r.part, key: r.key, pr: r.pr } : null, h).toEqual(c);
    }
    const emails = [GUEST, "Guest@example.com", "a@b", "a@b.c", "a..b@x.io", ".a@x.io", "a.@x.io", "a+b@x-y.io", "a@-x.io", "a@x-.io", `${"a".repeat(64)}@x.io`, `${"a".repeat(65)}@x.io`, `a@${"b".repeat(63)}.io`, `a@${"b".repeat(64)}.io`, `a@${"b.".repeat(125)}io`, "a b@x.io", "a:b@x.io", "é@x.io", 5, null];
    for (const e of emails) expect(router.isShareEmail(e), String(e)).toBe(core.isShareEmail(e));
    expect(router.shareRecordKey(HOST, GUEST)).toBe(core.shareRecordKey(HOST, GUEST));
  });

  it("agree on DER conversion", () => {
    for (let i = 0; i < 100; i++) {
      const der = new Uint8Array(sign("sha256", randomBytes(8), passkey.priv));
      expect(router.derToRawP256(der)).toEqual(core.derToRawP256(der));
      const broken = der.slice();
      broken[(i % (der.length - 1)) + 1]! ^= 0x80;
      expect(router.derToRawP256(broken)).toEqual(core.derToRawP256(broken));
    }
  });
});

describe("router ≡ core: verification verdicts", () => {
  it("agree on valid, tampered and malformed records", async () => {
    const other = new SoftPasskey();
    const r = await passkey.share();
    const t = (x: Tamper) => passkey.share({}, x);
    const records: unknown[] = [
      r,
      { ...r, email: "other@example.com" },
      { ...r, exp: r.exp + 1 },
      { ...r, extra: true },
      { ...r, v: 2 },
      { ...r, hosts: [HOST, API_HOST] },
      { ...r, hosts: [HOST, HOST] },
      { ...r, hosts: [] },
      { ...r, pr: 0 },
      { ...r, epoch: -1 },
      { ...r, epoch: 1.5 },
      { ...r, iat: "1" },
      { ...r, nonce: "short" },
      { ...r, repo: "Upper/case" },
      { ...r, assertion: { ...r.assertion, extra: "x" } },
      { ...r, assertion: { ...r.assertion, signature: "AAAA" } },
      { ...r, assertion: { ...r.assertion, signature: "a+b/" } },
      { ...r, assertion: { ...r.assertion, clientDataJSON: "bm90IGpzb24" } },
      { ...r, assertion: { ...r.assertion, authenticatorData: "AAAA" } },
      { ...r, assertion: { ...r.assertion, credentialId: other.id } },
      await other.share(),
      await t({ origin: "https://mcp.globalhost.ai" }),
      await t({ crossOrigin: true }),
      await t({ topOrigin: "https://x" }),
      await t({ rpId: "mcp.globalhost.ai" }),
      await t({ type: "webauthn.create" }),
      await t({ flags: 0x04 }),
      await t({ flags: 0x01 }),
      await t({ challenge: "x" }),
      await t({ signWith: other.priv }),
      await passkey.share({ epoch: 2 }),
      await passkey.share({ iat: NOW - 86_400, exp: NOW }),
      await passkey.share({ iat: NOW, exp: NOW + 30 * 86_400 }),
      await passkey.share({ iat: NOW, exp: NOW + 30 * 86_400 + 1 }),
      await passkey.share({ iat: NOW + 400, exp: NOW + 86_400 }),
      await passkey.share({ iat: NOW + 10, exp: NOW + 10 }),
      await passkey.share({ hosts: ["numu-know-web-pr-57-share.globalhost.ai", HOST] }),
      await passkey.share({ hosts: [HOST, "related-web-pr-58-share.globalhost.ai"] }),
      null,
      [],
      "record",
    ];
    const optionSets = [
      {},
      { host: HOST },
      { host: HOST_59 },
      { email: GUEST },
      { email: "x@example.com" },
      { passkeys: [] },
      { passkeys: [{ id: passkey.id, jwk: { kty: "OKP", crv: "Ed25519", x: "AAAA" } }] },
      { repos: new Map() },
    ];
    let compared = 0;
    for (const rec of records) {
      for (const o of optionSets) {
        const opts = { passkeys: [passkey.config], epoch: 3, now: NOW, repos, ...o };
        const c = await core.verifyShareRecord(rec, opts as Parameters<typeof core.verifyShareRecord>[1]);
        const rr = await router.verifyShareRecord(rec, opts as Parameters<typeof router.verifyShareRecord>[1]);
        expect(rr.ok ? "ok" : rr.reason, JSON.stringify(o)).toBe(c.ok ? "ok" : c.reason);
        compared++;
      }
    }
    expect(compared).toBe(records.length * optionSets.length);
    // Sanity: the vectors cover both outcomes.
    // The 30-day cap (owner, 2026-12-03): exactly 30 days passes in the router, one second more fails.
    const cap = { passkeys: [passkey.config], epoch: 3, now: NOW, repos };
    expect((await router.verifyShareRecord(await passkey.share({ iat: NOW, exp: NOW + 30 * 86_400 }), cap)).ok).toBe(true);
    expect(await router.verifyShareRecord(await passkey.share({ iat: NOW, exp: NOW + 30 * 86_400 + 1 }), cap)).toEqual({ ok: false, reason: "too-long" });
    expect((await router.verifyShareRecord(r, { passkeys: [passkey.config], epoch: 3, now: NOW, repos })).ok).toBe(true);
  });

  it("parse SHIP_PASSKEYS like core's OwnerPasskeySchema for P-256 keys", () => {
    const raw = JSON.stringify([passkey.config]);
    expect(router.parsePasskeys(raw)).toEqual(core.parseOwnerPasskeys(raw));
    expect(router.parsePasskeys(JSON.stringify([{ ...passkey.config, extra: 1 }]))).toBeNull();
    expect(() => core.parseOwnerPasskeys(JSON.stringify([{ ...passkey.config, extra: 1 }]))).toThrow();
  });
});
