import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MintError, appJwt, mintInstallationToken, withinPermissions } from "../src/github.js";
import { CONFIG, NUMU, PUBLISH, REVIEW } from "./helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const numu = CONFIG.repositories[0]!;

interface Call {
  method: string;
  url: string;
  auth: string;
  body: unknown;
}

/** Recorded-shape GitHub responses (installation lookup, access_tokens), overridable per test. */
function fakeGitHub(over: { minted?: Record<string, unknown>; installStatus?: number; mintStatus?: number } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? "GET", url, auth: headers.get("authorization") ?? "", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/installation")) {
      return new Response(JSON.stringify({ id: 4242, account: { login: "anlinguist" } }), { status: over.installStatus ?? 200 });
    }
    if (url.endsWith("/access_tokens")) {
      const req = JSON.parse(String(init?.body)) as { permissions: Record<string, string> };
      const minted = { token: "ghs_x", expires_at: "2027-01-15T08:00:00Z", permissions: req.permissions, repository_selection: "selected", repositories: [{ id: Number(NUMU.id), full_name: NUMU.name }], ...over.minted };
      return new Response(JSON.stringify(minted), { status: over.mintStatus ?? 201 });
    }
    if (url.endsWith("/installation/token")) return new Response(null, { status: 204 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("mintInstallationToken", () => {
  it("restricts the token to the repository id with exactly the job's permissions", async () => {
    const gh = fakeGitHub();
    const t = await mintInstallationToken({ appId: "123456", privateKey: PEM, repository: numu, permissions: PUBLISH, fetch: gh.fetchImpl });
    expect(t).toEqual({ token: "ghs_x", expiresAt: "2027-01-15T08:00:00Z", permissions: PUBLISH });
    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.github.com/repos/anlinguist/numu-know/installation",
      "POST https://api.github.com/app/installations/4242/access_tokens",
    ]);
    expect(gh.calls[1]!.body).toEqual({ repository_ids: [Number(NUMU.id)], permissions: PUBLISH });
    // Authenticated as the App (a JWT signed with its key, iss = app id).
    const jwt = gh.calls[0]!.auth.replace("Bearer ", "");
    const [h, p, s] = jwt.split(".") as [string, string, string];
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toMatchObject({ iss: "123456" });
  });

  it("refuses and revokes a token that covers more than the one repository", async () => {
    const gh = fakeGitHub({ minted: { repositories: [{ id: Number(NUMU.id) }, { id: 900000001 }] } });
    await expect(mintInstallationToken({ appId: "1", privateKey: PEM, repository: numu, permissions: REVIEW, fetch: gh.fetchImpl })).rejects.toThrow(
      new MintError("repository_scope_mismatch"),
    );
    expect(gh.calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://api.github.com/installation/token", auth: "Bearer ghs_x" });
  });

  it("refuses and revokes a token whose repositories list is missing the repo", async () => {
    const gh = fakeGitHub({ minted: { repositories: [] } });
    await expect(mintInstallationToken({ appId: "1", privateKey: PEM, repository: numu, permissions: REVIEW, fetch: gh.fetchImpl })).rejects.toThrow(/repository_scope_mismatch/);
  });

  it("refuses and revokes a token with permissions wider than asked", async () => {
    const gh = fakeGitHub({ minted: { permissions: { ...REVIEW, contents: "write" } } });
    await expect(mintInstallationToken({ appId: "1", privateKey: PEM, repository: numu, permissions: REVIEW, fetch: gh.fetchImpl })).rejects.toThrow(
      /permissions_wider_than_requested/,
    );
    expect(gh.calls.at(-1)?.method).toBe("DELETE");
  });

  it("fails on GitHub errors and malformed responses", async () => {
    await expect(mintInstallationToken({ appId: "1", privateKey: PEM, repository: numu, permissions: REVIEW, fetch: fakeGitHub({ installStatus: 404 }).fetchImpl })).rejects.toThrow(/installation_404/);
    await expect(mintInstallationToken({ appId: "1", privateKey: PEM, repository: numu, permissions: REVIEW, fetch: fakeGitHub({ mintStatus: 422 }).fetchImpl })).rejects.toThrow(/access_tokens_422/);
    await expect(mintInstallationToken({ appId: "1", privateKey: PEM, repository: numu, permissions: REVIEW, fetch: fakeGitHub({ minted: { token: 5 } }).fetchImpl })).rejects.toThrow(/access_tokens_response/);
  });
});

describe("withinPermissions", () => {
  it("allows equal or lower levels and GitHub's implicit metadata:read", () => {
    expect(withinPermissions({ issues: "write", metadata: "read" }, { issues: "write" })).toBe(true);
    expect(withinPermissions({ issues: "read" }, { issues: "write" })).toBe(true);
    expect(withinPermissions({ issues: "write" }, { issues: "read" })).toBe(false);
    expect(withinPermissions({ contents: "read" }, { issues: "write" })).toBe(false);
    expect(withinPermissions({ metadata: "write" }, { issues: "write" })).toBe(false);
  });
});

describe("appJwt", () => {
  it("is a 9-minute RS256 App JWT backdated for skew", () => {
    const [, p] = appJwt("77", PEM, 1_800_000_000_000).split(".");
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iat: 1_799_999_940, exp: 1_800_000_480, iss: "77" });
  });
});
