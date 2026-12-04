// Web Push encryption against RFC 8291's own example (§5 and Appendix A), a round trip decrypted the way a browser
// does, the VAPID header, and the push-service allowlist.
import { describe, expect, it } from "vitest";
import { b64url, fromB64url } from "../src/util.js";
import { encryptPayload, isAllowedPushEndpoint, loadVapidKey, sendPush, vapidAuthorization, VAPID_TTL_S } from "../src/webpush.js";
import { decryptPush, newVapidJwk, newUserAgent } from "./push-helpers.js";

// RFC 8291 §5 / Appendix A. Whitespace from the RFC's line wrapping removed.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  // Published test vectors from the RFC, not secrets.
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", // gitleaks:allow
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg", // gitleaks:allow
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  header86: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
};

async function ecdhPrivate(d: string, publicRaw: string) {
  const pub = fromB64url(publicRaw);
  return crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)), ext: true },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
}

describe("RFC 8291 payload encryption", () => {
  it("reproduces the RFC's example message byte for byte", async () => {
    const body = await encryptPayload(new TextEncoder().encode(RFC.plaintext), fromB64url(RFC.uaPublic), fromB64url(RFC.auth), {
      senderKey: { privateKey: await ecdhPrivate(RFC.asPrivate, RFC.asPublic), publicRaw: fromB64url(RFC.asPublic) },
      salt: fromB64url(RFC.salt),
    });
    expect(b64url(body)).toBe(RFC.body);
    // Appendix A's pieces: the 86-octet header, then the AES-GCM output.
    expect(b64url(body.slice(0, 86))).toBe(RFC.header86);
    expect(b64url(body.slice(86))).toBe(RFC.ciphertext);
  });

  it("the RFC's body decrypts with the receiver's private key (the test decryptor is itself correct)", async () => {
    const plain = await decryptPush(fromB64url(RFC.body), await ecdhPrivate(RFC.uaPrivate, RFC.uaPublic), fromB64url(RFC.uaPublic), fromB64url(RFC.auth));
    expect(new TextDecoder().decode(plain)).toBe(RFC.plaintext);
  });

  it("a fresh key and salt each time, and the browser side decrypts it", async () => {
    const ua = await newUserAgent();
    const msg = new TextEncoder().encode(JSON.stringify({ title: "t", body: "b" }));
    const a = await encryptPayload(msg, ua.publicRaw, ua.auth);
    const b = await encryptPayload(msg, ua.publicRaw, ua.auth);
    expect(b64url(a.slice(0, 16))).not.toBe(b64url(b.slice(0, 16)));
    expect(b64url(a.slice(21, 86))).not.toBe(b64url(b.slice(21, 86)));
    expect(new TextDecoder().decode(await decryptPush(a, ua.privateKey, ua.publicRaw, ua.auth))).toBe(JSON.stringify({ title: "t", body: "b" }));
  });

  it("a different auth secret can't decrypt it", async () => {
    const ua = await newUserAgent();
    const body = await encryptPayload(new TextEncoder().encode("x"), ua.publicRaw, ua.auth);
    await expect(decryptPush(body, ua.privateKey, ua.publicRaw, new Uint8Array(16))).rejects.toThrow();
  });

  it("refuses a bad key, a bad secret, and an oversized payload", async () => {
    const ua = await newUserAgent();
    await expect(encryptPayload(new Uint8Array(1), ua.publicRaw.slice(1), ua.auth)).rejects.toThrow(/p256dh/);
    await expect(encryptPayload(new Uint8Array(1), ua.publicRaw, new Uint8Array(15))).rejects.toThrow(/auth/);
    await expect(encryptPayload(new Uint8Array(3001), ua.publicRaw, ua.auth)).rejects.toThrow(/too large/);
    const notOnCurve = new Uint8Array(65);
    notOnCurve[0] = 4;
    await expect(encryptPayload(new Uint8Array(1), notOnCurve, ua.auth)).rejects.toThrow();
  });
});

describe("VAPID", () => {
  it("signs an ES256 JWT for the push service's origin, with the server as subject, verifiable with k=", async () => {
    const vapid = await loadVapidKey(await newVapidJwk());
    const now = 1_800_000_000;
    const header = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", vapid, "https://mcp.globalhost.ai", now);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header);
    expect(m).not.toBeNull();
    const [, h, p, s, k] = m!;
    expect(k).toBe(vapid.publicKey);
    expect(JSON.parse(new TextDecoder().decode(fromB64url(h!)))).toEqual({ typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(p!)));
    expect(claims).toEqual({ aud: "https://fcm.googleapis.com", exp: now + VAPID_TTL_S, sub: "https://mcp.globalhost.ai" });
    expect(claims.exp - now).toBeLessThanOrEqual(24 * 3600);
    const pub = await crypto.subtle.importKey("raw", fromB64url(k!) as Uint8Array<ArrayBuffer>, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, fromB64url(s!) as Uint8Array<ArrayBuffer>, new TextEncoder().encode(`${h}.${p}`));
    expect(ok).toBe(true);
  });

  it("refuses a key whose public point doesn't match", async () => {
    const a = await newVapidJwk();
    const b = await newVapidJwk();
    await expect(loadVapidKey({ ...a, x: b.x })).rejects.toThrow();
  });
});

describe("push service allowlist", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://web.push.apple.com/QGx",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
    "https://wns2-par02p.notify.windows.com/w/?token=x",
  ])("accepts %s", (u) => expect(isAllowedPushEndpoint(u)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evil.example/fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://fcm.googleapis.com/x#frag",
    "https://a.b.push.apple.com/x",
    "https://push.apple.com/x",
    "https://evilpush.apple.com.example/x",
    "https://169.254.169.254/latest",
    "https://localhost/x",
    "https://mcp.globalhost.ai/admin/revoke-all",
    `https://fcm.googleapis.com/${"a".repeat(1000)}`,
    "not a url",
  ])("refuses %s", (u) => expect(isAllowedPushEndpoint(u)).toBe(false));

  it("sendPush never calls a refused endpoint", async () => {
    const ua = await newUserAgent();
    const vapid = await loadVapidKey(await newVapidJwk());
    let called = false;
    const r = await sendPush(
      async () => {
        called = true;
        return new Response(null, { status: 201 });
      },
      { endpoint: "https://evil.example/x", p256dh: b64url(ua.publicRaw), auth: b64url(ua.auth) },
      { title: "x" },
      { vapid, subject: "https://mcp.globalhost.ai", nowS: 1, ttlS: 60, urgency: "normal" },
    );
    expect(called).toBe(false);
    expect(r).toEqual({ ok: false, gone: true });
  });

  it("sends the Web Push headers and reports 404/410 as gone", async () => {
    const ua = await newUserAgent();
    const vapid = await loadVapidKey(await newVapidJwk());
    const seen: Array<{ headers: Headers; redirect?: RequestInit["redirect"] }> = [];
    const send = (status: number) =>
      sendPush(
        async (_u, init) => {
          seen.push({ headers: new Headers(init?.headers), redirect: init?.redirect });
          return new Response(null, { status });
        },
        { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: b64url(ua.publicRaw), auth: b64url(ua.auth) },
        { title: "x" },
        { vapid, subject: "https://mcp.globalhost.ai", nowS: 1, ttlS: 60, urgency: "high", topic: "abc" },
      );
    expect(await send(201)).toEqual({ ok: true, status: 201 });
    expect(await send(410)).toEqual({ ok: false, status: 410, gone: true });
    expect(await send(404)).toEqual({ ok: false, status: 404, gone: true });
    expect(await send(429)).toEqual({ ok: false, status: 429, gone: false });
    const h = seen[0]!.headers;
    expect(h.get("content-encoding")).toBe("aes128gcm");
    expect(h.get("ttl")).toBe("60");
    expect(h.get("urgency")).toBe("high");
    expect(h.get("topic")).toBe("abc");
    expect(h.get("authorization")).toMatch(/^vapid t=/);
    expect(seen[0]!.redirect).toBe("manual");
  });
});
