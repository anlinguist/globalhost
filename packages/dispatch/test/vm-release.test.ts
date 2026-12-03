// `globalhost dispatch vm-release-publish`: the environment checks around the adapter's signer. The signer itself is
// tested in packages/adapters/gce-vm-pull (publish.test.ts, puller.test.ts).
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PublishRefusal } from "@globalhost/adapter-gce-vm-pull";
import { vmReleasePublishStep } from "../src/vm-release.js";

const REPO = "example-owner/example";
const SHA = "a".repeat(40);
const BUCKET = "example-prod-example-releases";
const KEY = "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing/cryptoKeyVersions/1";
const PQ_KEY = "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing-slhdsa/cryptoKeyVersions/1";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gh-vmrel-"));
  writeFileSync(join(dir, "release.tgz"), "tarball bytes");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = (over: Record<string, string | undefined> = {}) => ({
  GITHUB_REPOSITORY: REPO,
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_TOKEN: "ghs_jobtoken",
  GLOBALHOST_RELEASE_TARBALL: join(dir, "release.tgz"),
  GLOBALHOST_RELEASE_BUCKET: BUCKET,
  GLOBALHOST_RELEASE_KMS_KEY: KEY,
  GLOBALHOST_RELEASE_PQ_KMS_KEY: PQ_KEY,
  ...over,
});

const pq = generateKeyPairSync("slh-dsa-sha2-128s");
const pqRaw = (() => {
  const der = pq.publicKey.export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32);
})();

/**
 * GitHub's repo read, an empty bucket, a P-256 KMS key that signs whatever it's asked to (it only sees a digest), and an
 * SLH-DSA key that signs the data it's sent.
 */
function world() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  let signed: Buffer | undefined;
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push(`${init.method ?? "GET"} ${url.host}${url.pathname}`);
    if (url.host === "api.github.com" && url.pathname === `/repos/${REPO}`) return Response.json({ default_branch: "main" });
    if (url.host === "cloudkms.googleapis.com" && url.pathname === `/v1/${PQ_KEY}/publicKey`) {
      return Response.json({ name: PQ_KEY, algorithm: "PQ_SIGN_SLH_DSA_SHA2_128S", publicKeyFormat: "NIST_PQC", publicKey: { data: pqRaw.toString("base64") } });
    }
    if (url.host === "cloudkms.googleapis.com" && url.pathname === `/v1/${PQ_KEY}:asymmetricSign`) {
      const data = Buffer.from((JSON.parse(String(init.body)) as { data: string }).data, "base64");
      return Response.json({ signature: sign(null, data, pq.privateKey).toString("base64"), name: PQ_KEY });
    }
    if (url.host === "cloudkms.googleapis.com" && url.pathname.endsWith("/publicKey")) {
      return Response.json({ pem: publicKey.export({ type: "spki", format: "pem" }), algorithm: "EC_SIGN_P256_SHA256", name: KEY });
    }
    if (url.host === "cloudkms.googleapis.com" && url.pathname.endsWith(":asymmetricSign")) {
      // The manifest the step must have built: first release of this tarball.
      const tarSha = createHash("sha256").update("tarball bytes").digest("hex");
      signed = Buffer.from(JSON.stringify({ v: 1, repo: REPO, sha: SHA, sha256: tarSha, seq: 1, previous: null }));
      return Response.json({ signature: sign("sha256", signed, privateKey).toString("base64"), name: KEY });
    }
    if (url.host === "storage.googleapis.com" && url.pathname.startsWith("/upload/")) {
      objects.set(url.searchParams.get("name")!, Buffer.from(init.body as Uint8Array));
      return Response.json({ generation: "1" });
    }
    if (url.host === "storage.googleapis.com") return new Response("{}", { status: 404 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, objects, calls, publicKey, signed: () => signed };
}

describe("vm-release-publish step", () => {
  it("publishes a first release through the adapter's signer", async () => {
    const w = world();
    const out = await vmReleasePublishStep({ env: env(), log: () => undefined, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.t" });
    expect(out).toMatchObject({ outcome: "published", sha: SHA, seq: 1 });
    expect([...w.objects.keys()].sort()).toEqual([
      "current.json",
      "genesis.json",
      `releases/${SHA}/manifest.json`,
      `releases/${SHA}/manifest.sig`,
      `releases/${SHA}/manifest.sig.slhdsa`,
      `releases/${SHA}/release.tgz`,
    ]);
    const manifest = w.objects.get(`releases/${SHA}/manifest.json`)!;
    expect(verify("sha256", manifest, w.publicKey, w.objects.get(`releases/${SHA}/manifest.sig`)!)).toBe(true);
    expect(verify(null, manifest, pq.publicKey, w.objects.get(`releases/${SHA}/manifest.sig.slhdsa`)!)).toBe(true);
  });

  it.each([
    ["not a push", { GITHUB_EVENT_NAME: "workflow_dispatch" }, /wasn't started by a push/],
    ["not the default branch", { GITHUB_REF: "refs/heads/feature" }, /isn't running on the default branch/],
  ])("refuses %s before touching GCP", async (_name, over, message) => {
    const w = world();
    await expect(vmReleasePublishStep({ env: env(over), log: () => undefined, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.t" })).rejects.toThrow(message);
    expect(w.calls.filter((c) => !c.includes("api.github.com"))).toEqual([]);
  });

  it.each([
    ["no token", { GITHUB_TOKEN: undefined }],
    ["a malformed repo", { GITHUB_REPOSITORY: "x" }],
    ["no bucket", { GLOBALHOST_RELEASE_BUCKET: undefined }],
    ["no key", { GLOBALHOST_RELEASE_KMS_KEY: undefined }],
    ["no post-quantum key", { GLOBALHOST_RELEASE_PQ_KMS_KEY: undefined }],
    ["the classical key as the post-quantum one", { GLOBALHOST_RELEASE_PQ_KMS_KEY: KEY }],
    ["no tarball", { GLOBALHOST_RELEASE_TARBALL: "/nonexistent" }],
  ])("refuses %s", async (_name, over) => {
    const w = world();
    await expect(vmReleasePublishStep({ env: env(over), log: () => undefined, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.t" })).rejects.toBeInstanceOf(PublishRefusal);
    expect(w.calls.filter((c) => !c.includes("api.github.com"))).toEqual([]);
  });
});
