import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManifestSchema, PointerSchema, manifestBytes, pointerBytes } from "../src/manifest.js";
import { PublishApiError, PublishRefusal, publishRelease, type PublishInput } from "../src/publish.js";
import { BUCKET, FakeCloud, GCP_TOKEN, GH_TOKEN, KEY_VERSION, PQ_KEY_VERSION, REPO, freshPqKeyPair, keyPair } from "./fakes.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TARBALL = Buffer.from("not really a tarball, but bytes the publisher only hashes and uploads");
const SHA256 = createHash("sha256").update(TARBALL).digest("hex");

let dir: string;
let cloud: FakeCloud;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gh-publish-"));
  writeFileSync(join(dir, "release.tgz"), TARBALL);
  const k = keyPair();
  cloud = new FakeCloud(k.privateKey, k.publicPem);
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const input = (over: Partial<PublishInput> = {}): PublishInput => ({
  repo: REPO,
  sha: SHA_B,
  tarballPath: join(dir, "release.tgz"),
  bucket: BUCKET,
  keyVersion: KEY_VERSION,
  pqKeyVersion: PQ_KEY_VERSION,
  ...over,
});
const publish = (over: Partial<PublishInput> = {}) =>
  publishRelease(input(over), { githubToken: GH_TOKEN, accessToken: async () => GCP_TOKEN, fetch: cloud.fetch, log: (l) => logs.push(l) });

/** A bucket whose last release is A (seq 4), and the manifest B would get, registered with the KMS fake. */
function afterA() {
  cloud.put("current.json", pointerBytes({ repo: REPO, sha: SHA_A, seq: 4 }));
  cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 5, previous: SHA_A }));
}

const uploads = () => cloud.calls.filter((c) => c.startsWith("POST storage.googleapis.com/upload"));
const signs = () => cloud.calls.filter((c) => c.includes(":asymmetricSign"));
const firstRelease = () => cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 1, previous: null }));

async function refused(p: Promise<unknown>, code: string) {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(PublishRefusal);
  expect((e as PublishRefusal).code).toBe(code);
  return e as PublishRefusal;
}

describe("publishRelease", () => {
  it("publishes the first release: create-only objects, two verifying signatures, then the pointer", async () => {
    cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 1, previous: null }));
    expect(await publish()).toEqual({ outcome: "published", sha: SHA_B, seq: 1, previous: null, sha256: SHA256 });

    expect([...cloud.objects.keys()].sort()).toEqual([
      "current.json",
      "genesis.json",
      `releases/${SHA_B}/manifest.json`,
      `releases/${SHA_B}/manifest.sig`,
      `releases/${SHA_B}/manifest.sig.slhdsa`,
      `releases/${SHA_B}/release.tgz`,
    ]);
    expect(cloud.objects.get(`releases/${SHA_B}/release.tgz`)!.body.equals(TARBALL)).toBe(true);
    const manifest = cloud.objects.get(`releases/${SHA_B}/manifest.json`)!.body;
    expect(ManifestSchema.parse(JSON.parse(manifest.toString()))).toEqual({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 1, previous: null });
    expect(verify("sha256", manifest, cloud.publicPem, cloud.objects.get(`releases/${SHA_B}/manifest.sig`)!.body)).toBe(true);
    expect(verify(null, manifest, cloud.pq.publicKey, cloud.objects.get(`releases/${SHA_B}/manifest.sig.slhdsa`)!.body)).toBe(true);
    // The PQ key's public half was asked for in the one format KMS offers for SLH-DSA, and it was sent the bytes.
    expect(cloud.calls).toContain(`GET cloudkms.googleapis.com/v1/${PQ_KEY_VERSION}/publicKey`);
    expect(signs()).toEqual([`POST cloudkms.googleapis.com/v1/${KEY_VERSION}:asymmetricSign`, `POST cloudkms.googleapis.com/v1/${PQ_KEY_VERSION}:asymmetricSign`]);
    expect(PointerSchema.parse(JSON.parse(cloud.objects.get("current.json")!.body.toString()))).toEqual({ repo: REPO, sha: SHA_B, seq: 1 });
    // No ancestry check without a previous release; the pointer is written last.
    expect(cloud.calls.some((c) => c.includes("api.github.com"))).toBe(false);
    expect(uploads()).toHaveLength(6);
    expect(logs.join("\n")).not.toMatch(/ghs_|ya29/);
  });

  it("publishes a descendant of the last release with the next seq, against current.json's generation", async () => {
    afterA();
    cloud.compare.set(`${SHA_A}...${SHA_B}`, { status: "ahead", ahead_by: 3, behind_by: 0 });
    expect(await publish()).toMatchObject({ outcome: "published", seq: 5, previous: SHA_A });
    expect(JSON.parse(cloud.objects.get("current.json")!.body.toString())).toEqual({ repo: REPO, sha: SHA_B, seq: 5 });
  });

  it("does nothing on a re-run for a commit that's already current", async () => {
    cloud.put("current.json", pointerBytes({ repo: REPO, sha: SHA_B, seq: 2 }));
    expect(await publish()).toEqual({ outcome: "already-released", sha: SHA_B, seq: 2 });
    expect(signs()).toEqual([]);
    expect(uploads()).toEqual([]);
  });

  it.each([
    ["behind (a rewound branch)", { status: "behind", ahead_by: 0, behind_by: 3 }],
    ["diverged (a rewritten branch)", { status: "diverged", ahead_by: 1, behind_by: 2 }],
    ["gone from the repo (404)", 404],
    ["ahead but also behind", { status: "ahead", ahead_by: 1, behind_by: 1 }],
  ] as const)("refuses a commit that isn't a descendant of the last release: %s", async (_name, answer) => {
    afterA();
    cloud.compare.set(`${SHA_A}...${SHA_B}`, answer as never);
    await refused(publish(), "not-descendant");
    expect(signs()).toEqual([]);
    expect(uploads()).toEqual([]);
    expect(JSON.parse(cloud.objects.get("current.json")!.body.toString()).sha).toBe(SHA_A);
  });

  it("fails closed when GitHub can't answer the ancestry question", async () => {
    afterA();
    cloud.compare.set(`${SHA_A}...${SHA_B}`, 500);
    const e = await publish().catch((err: unknown) => err);
    expect(e).toBeInstanceOf(PublishApiError);
    expect((e as Error).message).toBe("vm-release-publish: github compare failed (HTTP 500)");
    expect(signs()).toEqual([]);
  });

  it("refuses to restart the history when current.json was deleted after a release", async () => {
    cloud.put("genesis.json", '{"repo":"example-owner/example","sha":"' + SHA_A + '"}');
    cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 1, previous: null }));
    await refused(publish(), "history-missing");
    expect([...cloud.objects.keys()]).toEqual(["genesis.json"]);
  });

  it("refuses when current.json isn't a pointer for this repo", async () => {
    cloud.put("current.json", pointerBytes({ repo: "example-owner/other", sha: SHA_A, seq: 1 }));
    await refused(publish(), "pointer-unreadable");
    cloud.put("current.json", '{"repo":"example-owner/example","sha":"nope","seq":1}');
    await refused(publish(), "pointer-unreadable");
    expect(signs()).toEqual([]);
  });

  it("never overwrites an existing release object", async () => {
    cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 1, previous: null }));
    cloud.put(`releases/${SHA_B}/release.tgz`, "planted");
    await refused(publish(), "release-exists");
    expect(cloud.objects.get(`releases/${SHA_B}/release.tgz`)!.body.toString()).toBe("planted");
    expect(cloud.objects.has("current.json")).toBe(false);
  });

  it("doesn't overwrite current.json that moved under it", async () => {
    afterA();
    cloud.compare.set(`${SHA_A}...${SHA_B}`, { status: "ahead", ahead_by: 1, behind_by: 0 });
    cloud.raceOn = "current.json";
    await refused(publish(), "pointer-moved");
    expect(JSON.parse(cloud.objects.get("current.json")!.body.toString()).sha).toBe(SHA_A);
  });

  it("refuses a key version that isn't EC P-256 SHA-256", async () => {
    cloud.kmsAlgorithm = "RSA_SIGN_PKCS1_2048_SHA256";
    await refused(publish(), "wrong-key");
    expect(signs()).toEqual([]);
  });

  it("refuses a signature that doesn't verify against the key's public half, before uploading anything", async () => {
    cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 1, previous: null }));
    cloud.signWith = keyPair().privateKey;
    await refused(publish(), "signature-invalid");
    expect(uploads()).toEqual([]);
  });

  it("refuses a post-quantum key version that isn't SLH-DSA-SHA2-128s, before signing with it", async () => {
    firstRelease();
    for (const algorithm of ["PQ_SIGN_ML_DSA_65", "PQ_SIGN_HASH_SLH_DSA_SHA2_128S_SHA256", "EC_SIGN_P256_SHA256"]) {
      cloud.calls = [];
      cloud.pqAlgorithm = algorithm;
      await refused(publish(), "wrong-pq-key");
      expect(signs()).toEqual([`POST cloudkms.googleapis.com/v1/${KEY_VERSION}:asymmetricSign`]);
      expect(uploads()).toEqual([]);
    }
  });

  it.each([
    ["the P-256 public key (SPKI DER)", () => createPublicKey(keyPair().publicPem).export({ type: "spki", format: "der" }).toString("base64")],
    ["too short", () => Buffer.alloc(31, 1).toString("base64")],
    ["too long (an ML-DSA-65 sized key)", () => Buffer.alloc(1952, 1).toString("base64")],
    ["not base64", () => "%%%"],
  ])("refuses a post-quantum public key that isn't a 32-byte SLH-DSA key: %s", async (_name, data) => {
    firstRelease();
    cloud.pqPublicData = data();
    await refused(publish(), "wrong-pq-key");
    expect(uploads()).toEqual([]);
  });

  it("refuses a post-quantum signature from another key, before uploading anything", async () => {
    firstRelease();
    cloud.pqSignWith = freshPqKeyPair().privateKey;
    await refused(publish(), "pq-signature-invalid");
    expect(uploads()).toEqual([]);
  });

  it("refuses a post-quantum signature over different bytes, before uploading anything", async () => {
    firstRelease();
    cloud.pqSignOver = manifestBytes({ v: 1, repo: REPO, sha: SHA_B, sha256: SHA256, seq: 2, previous: null });
    await refused(publish(), "pq-signature-invalid");
    expect(uploads()).toEqual([]);
  });

  it("refuses a valid post-quantum signature when the classical one is invalid", async () => {
    firstRelease();
    cloud.signWith = keyPair().privateKey;
    await refused(publish(), "signature-invalid");
    expect(uploads()).toEqual([]);
  });

  it.each([
    ["a short sha", { sha: "abc" }],
    ["a malformed repo", { repo: "../etc" }],
    ["a bucket with a slash", { bucket: "a/b" }],
    ["a key that isn't a version", { keyVersion: "projects/p-12345/locations/global/keyRings/r/cryptoKeys/k" }],
    ["no post-quantum key version", { pqKeyVersion: "" }],
    ["a post-quantum key that isn't a version", { pqKeyVersion: "projects/p-12345/locations/global/keyRings/r/cryptoKeys/k" }],
    ["the classical key as the post-quantum one", { pqKeyVersion: KEY_VERSION }],
    ["another version of the classical key as the post-quantum one", { pqKeyVersion: KEY_VERSION.replace(/1$/, "2") }],
    ["a missing tarball", { tarballPath: "/nonexistent/release.tgz" }],
  ] as const)("refuses bad input: %s", async (_name, over) => {
    await refused(publish(over), "bad-input");
    expect(cloud.calls).toEqual([]);
  });

  it("refuses an empty tarball", async () => {
    writeFileSync(join(dir, "release.tgz"), "");
    await refused(publish(), "bad-input");
  });
});
