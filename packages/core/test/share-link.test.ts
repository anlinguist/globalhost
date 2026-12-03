// ADR-0026 §3: the share link the MCP Worker hands the owner and the share page parses. The page keeps a plain-JS copy
// (ship-page/share/share-core.js); packages/mcp/test/share-page.test.ts holds it equal to this on shared vectors.
import { describe, expect, it } from "vitest";
import { buildShareLinkFragment, guestHostFor, parseShareLink, shareIndexKey, SHARE_LINK_KEYS, type ShareFields } from "../src/index.js";

const HOST = "numu-know-web-pr-58-share.globalhost.ai";
const API = "numu-know-api-pr-58-share.globalhost.ai";
const FIELDS: ShareFields = {
  epoch: 1,
  repo: "anlinguist/numu-know",
  pr: 58,
  hosts: [API, HOST],
  email: "guest+tag@example.co.uk",
  iat: 1_796_212_800,
  exp: 1_796_212_800 + 3 * 86400,
  nonce: "abcdefghijklmnopqrstuvwxyz012345",
};
const raw = (over: Record<string, string | null> = {}): string => {
  const q = new URLSearchParams(buildShareLinkFragment(FIELDS));
  for (const [k, v] of Object.entries(over)) {
    if (v === null) q.delete(k);
    else q.set(k, v);
  }
  return q.toString();
};

describe("share link: build and parse", () => {
  it("round-trips the signed fields, hosts sorted and comma-joined, in the documented order", () => {
    const frag = buildShareLinkFragment({ ...FIELDS, hosts: [HOST, API] });
    expect([...new URLSearchParams(frag).keys()]).toEqual(SHARE_LINK_KEYS.filter((k) => k !== "cred"));
    expect(new URLSearchParams(frag).get("hosts")).toBe(`${API},${HOST}`);
    // `+` and `@` survive (URLSearchParams encodes them).
    expect(parseShareLink(frag)).toEqual({ ok: true, value: { ...FIELDS, credentialId: null } });
    const withCred = buildShareLinkFragment(FIELDS, "c".repeat(22));
    expect(parseShareLink(withCred)).toEqual({ ok: true, value: { ...FIELDS, credentialId: "c".repeat(22) } });
  });

  it.each([
    ["an unknown field", { title: "x" }],
    ["another version", { v: "2" }],
    ["no version", { v: null }],
    ["a missing epoch", { epoch: null }],
    ["a negative epoch", { epoch: "-1" }],
    ["an epoch with a leading zero", { epoch: "01" }],
    ["an uppercase repo", { repo: "Anlinguist/numu-know" }],
    ["a PR with a leading zero", { pr: "058" }],
    ["a PR over 7 digits", { pr: "12345678" }],
    ["no hosts", { hosts: "" }],
    ["an empty host among them", { hosts: `${API},` }],
    ["unsorted hosts", { hosts: `${HOST},${API}` }],
    ["a repeated host", { hosts: `${HOST},${HOST}` }],
    ["a host naming another PR", { hosts: "numu-know-web-pr-59-share.globalhost.ai" }],
    ["an owner host", { hosts: "numu-know-web-pr-58.globalhost.ai" }],
    ["a dev share host", { hosts: "numu-know-web-dev-share.globalhost.ai" }],
    ["a host on another zone", { hosts: "numu-know-web-pr-58-share.globalhost.ai.evil.example" }],
    ["an uppercase host", { hosts: HOST.toUpperCase() }],
    ["a punycode host", { hosts: "xn--nmu-know-web-pr-58-share.globalhost.ai" }],
    ["17 hosts", { hosts: Array.from({ length: 17 }, (_, i) => `p${String(i).padStart(2, "0")}-web-pr-58-share.globalhost.ai`).join(",") }],
    ["an uppercase email", { email: "Guest@example.com" }],
    ["a display name", { email: "Guest <guest@example.com>" }],
    ["a non-ASCII email", { email: "güest@example.com" }],
    ["an email with a comma", { email: "a,b@example.com" }],
    ["an email with a colon", { email: "a:b@example.com" }],
    ["a single-label domain", { email: "guest@localhost" }],
    ["a fractional iat", { iat: "1796212800.5" }],
    ["exp before iat", { exp: String(FIELDS.iat - 1) }],
    ["exp equal to iat", { exp: String(FIELDS.iat) }],
    ["a share over 30 days", { exp: String(FIELDS.iat + 30 * 86400 + 1) }],
    ["a short nonce", { nonce: "abc" }],
    ["a nonce with other characters", { nonce: `${FIELDS.nonce}<` }],
    ["a malformed credential", { cred: "a b" }],
  ])("refuses %s", (_name, over) => {
    expect(parseShareLink(raw(over)).ok).toBe(false);
  });

  it("accepts exactly 30 days", () => {
    expect(parseShareLink(raw({ exp: String(FIELDS.iat + 30 * 86400) })).ok).toBe(true);
  });

  it("refuses a repeated field (a second email can't hide behind the first)", () => {
    expect(parseShareLink(`${raw()}&email=other%40example.com`).ok).toBe(false);
    expect(parseShareLink(`${raw()}&hosts=${HOST}`).ok).toBe(false);
  });

  it("never echoes a value in its errors", () => {
    const r = parseShareLink(raw({ email: "EVIL<script>@example.com", zzz: "payload" }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).not.toContain("payload");
      expect(r.error).not.toContain("zzz");
    }
    const r2 = parseShareLink(raw({ email: "EVIL<script>@example.com" }));
    if (!r2.ok) expect(r2.error).not.toContain("EVIL");
  });

  it("refuses an over-long link", () => {
    expect(parseShareLink(`${raw()}&${"x".repeat(4000)}`).ok).toBe(false);
  });
});

describe("guest hosts and the index key", () => {
  it("builds the router's guest host, or null when the label wouldn't be served", () => {
    expect(guestHostFor("numu-know", "web", 58)).toBe(HOST);
    expect(guestHostFor("a".repeat(45), "web", 1234567)).toBeNull(); // label over 63 characters
    expect(guestHostFor("numu--know", "web", 1)).toBeNull();
    expect(guestHostFor("numu-know", "Web", 1)).toBeNull();
    expect(guestHostFor("numu-know", "web-x", 1)).toBeNull();
  });

  it("keys an email's index e1:<email>", () => {
    expect(shareIndexKey("guest@example.com")).toBe("e1:guest@example.com");
  });
});
