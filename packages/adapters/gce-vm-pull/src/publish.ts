// The signer (ADR-0022 §8): the `publish` job of a gce-vm-pull release workflow runs this, through
// `globalhost dispatch vm-release-publish`, as `<product>-release`. It runs no product code: its inputs are the build
// job's tarball (bytes it hashes and uploads, never executes), GitHub's API and the bucket.
//
//   1. Read `current.json` and its generation. If it already names this commit, there's nothing to do (a re-run).
//      With no `current.json`, this must be the very first release: create `genesis.json` create-only, and refuse if
//      it already exists (current.json was deleted, which would otherwise restart the history at seq 1).
//   2. Monotonic releases: GitHub's compare API must say this commit is ahead of the last released one. A force-push
//      back to an older owner-merged commit passes the owner-merge check, so this is what refuses it.
//   3. Sign the canonical manifest `{ v, repo, sha, sha256, seq, previous }` with the KMS key version (asymmetricSign
//      over its SHA-256 digest), and check the signature against the key's public half before using it.
//   4. Upload the tarball, manifest and signature under `releases/<sha>/`, create-only (`ifGenerationMatch=0`).
//   5. Rewrite `current.json` with `ifGenerationMatch` = the generation read in step 1, so a concurrent release can't
//      be overwritten by an older one.
// Refusals are PublishRefusal with fixed-text messages: the workflow log may be more public than the repo.
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { z } from "@globalhost/core";
import {
  GENESIS_OBJECT,
  MANIFEST_VERSION,
  POINTER_OBJECT,
  PointerSchema,
  REPO_PATTERN,
  SHA_PATTERN,
  manifestBytes,
  manifestObject,
  pointerBytes,
  signatureObject,
  tarballObject,
  type Manifest,
  type Pointer,
} from "./manifest.js";

export const GCS_API = "https://storage.googleapis.com";
export const KMS_API = "https://cloudkms.googleapis.com/v1";
export const GITHUB_API = "https://api.github.com";
export const SIGNING_ALGORITHM = "EC_SIGN_P256_SHA256";
export const TARBALL_MAX_BYTES = 512 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 600_000;

export const BUCKET_PATTERN = /^[a-z0-9][a-z0-9_.-]{1,61}[a-z0-9]$/;
export const KMS_KEY_VERSION_PATTERN =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]{1,63}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}\/cryptoKeyVersions\/[1-9][0-9]{0,9}$/;

export const PUBLISH_REFUSALS = [
  "bad-input",
  "not-descendant",
  "ancestry-unknown",
  "release-exists",
  "pointer-moved",
  "pointer-unreadable",
  "signature-invalid",
  "wrong-key",
  "history-missing",
] as const;
export type PublishRefusalCode = (typeof PUBLISH_REFUSALS)[number];

const MESSAGES: Record<PublishRefusalCode, string> = {
  "bad-input": "the publish step was called without a valid repo, commit, tarball, bucket or key version",
  "not-descendant": "this commit isn't a descendant of the last released commit (a rewound or rewritten default branch?); nothing was signed",
  "ancestry-unknown": "GitHub couldn't say whether this commit descends from the last released commit; nothing was signed",
  "release-exists": "objects for this commit already exist under releases/ but current.json doesn't name it (a partial earlier publish?); nothing was overwritten",
  "pointer-moved": "current.json changed while this release was being published; it was not overwritten",
  "pointer-unreadable": "current.json exists but isn't a valid release pointer for this repo; nothing was signed",
  "signature-invalid": "the signature returned by Cloud KMS doesn't verify against the key's public half; nothing was uploaded",
  "wrong-key": "the configured key version isn't an EC P-256 SHA-256 signing key; nothing was signed",
  "history-missing":
    "current.json is missing but this bucket has released before (genesis.json exists); starting over at seq 1 needs the owner to delete genesis.json deliberately",
};

export class PublishRefusal extends Error {
  constructor(readonly code: PublishRefusalCode) {
    super(`vm-release-publish: refused (${code}): ${MESSAGES[code]}`);
    this.name = "PublishRefusal";
  }
}

/** An API error: the service, the call and the HTTP status, never a response body. */
export class PublishApiError extends Error {
  constructor(
    readonly service: "github" | "storage" | "kms",
    readonly httpStatus: number,
    what: string,
  ) {
    super(`vm-release-publish: ${service} ${what} failed (HTTP ${httpStatus})`);
    this.name = "PublishApiError";
  }
}

export interface PublishInput {
  /** `owner/name`, from GITHUB_REPOSITORY. */
  repo: string;
  /** The pushed commit, from GITHUB_SHA. */
  sha: string;
  tarballPath: string;
  bucket: string;
  /** Full KMS key version resource name. */
  keyVersion: string;
}

export interface PublishDeps {
  /** The job's GITHUB_TOKEN (contents: read) for the compare API. */
  githubToken: string;
  /** OAuth token for `<product>-release` (KMS signerVerifier on the key; bucket writes per ADR-0022 §8). */
  accessToken: () => Promise<string>;
  fetch?: typeof fetch;
  log: (line: string) => void;
  /** Overrides for tests. */
  gcsBase?: string;
  kmsBase?: string;
  githubBase?: string;
}

export type PublishResult =
  | { outcome: "published"; sha: string; seq: number; previous: string | null; sha256: string }
  | { outcome: "already-released"; sha: string; seq: number };

const CompareSchema = z.object({
  status: z.enum(["ahead", "behind", "identical", "diverged"]),
  ahead_by: z.number().int().nonnegative(),
  behind_by: z.number().int().nonnegative(),
});
const ObjectMetaSchema = z.object({ generation: z.string().regex(/^[1-9][0-9]{0,19}$/) });
const PublicKeySchema = z.object({ pem: z.string().min(1), algorithm: z.string(), name: z.string() });
const SignResponseSchema = z.object({ signature: z.string().min(1), name: z.string() });

export async function publishRelease(input: PublishInput, deps: PublishDeps): Promise<PublishResult> {
  const { repo, sha, bucket, keyVersion } = input;
  if (!REPO_PATTERN.test(repo) || !SHA_PATTERN.test(sha) || !BUCKET_PATTERN.test(bucket) || !KMS_KEY_VERSION_PATTERN.test(keyVersion)) {
    throw new PublishRefusal("bad-input");
  }
  const doFetch = deps.fetch ?? globalThis.fetch;
  const gcs = deps.gcsBase ?? GCS_API;
  const kms = deps.kmsBase ?? KMS_API;
  const github = deps.githubBase ?? GITHUB_API;
  const ev = (event: string, fields: Record<string, unknown> = {}) => deps.log(JSON.stringify({ event: `vm_release.${event}`, ...fields }));

  async function gcp(url: string, init: RequestInit = {}, timeout = REQUEST_TIMEOUT_MS): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${await deps.accessToken()}`);
    return doFetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(timeout) });
  }
  const fail = async (service: "github" | "storage" | "kms", what: string, res: Response): Promise<never> => {
    await res.body?.cancel().catch(() => undefined);
    throw new PublishApiError(service, res.status, what);
  };
  const objectUrl = (name: string) => `${gcs}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`;

  // The tarball: hashed and uploaded, never unpacked or run here.
  let size: number;
  try {
    size = (await stat(input.tarballPath)).size;
  } catch {
    throw new PublishRefusal("bad-input");
  }
  if (size === 0 || size > TARBALL_MAX_BYTES) throw new PublishRefusal("bad-input");
  const tarball = await readFile(input.tarballPath);
  const sha256 = createHash("sha256").update(tarball).digest("hex");

  // 1. The last release, and the generation to write against.
  let last: Pointer | null = null;
  let generation = "0";
  const meta = await gcp(objectUrl(POINTER_OBJECT));
  if (meta.status === 404) {
    await meta.body?.cancel().catch(() => undefined);
  } else if (!meta.ok) {
    await fail("storage", "read current.json metadata", meta);
  } else {
    const m = ObjectMetaSchema.safeParse(await meta.json().catch(() => undefined));
    if (!m.success) throw new PublishRefusal("pointer-unreadable");
    generation = m.data.generation;
    const body = await gcp(`${objectUrl(POINTER_OBJECT)}?alt=media&generation=${generation}`);
    if (!body.ok) await fail("storage", "read current.json", body);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await body.text());
    } catch {
      throw new PublishRefusal("pointer-unreadable");
    }
    const p = PointerSchema.safeParse(parsed);
    if (!p.success || p.data.repo !== repo) throw new PublishRefusal("pointer-unreadable");
    last = p.data;
  }
  if (last?.sha === sha) {
    ev("already_released", { sha, seq: last.seq });
    return { outcome: "already-released", sha, seq: last.seq };
  }

  // 2. Monotonic: only a descendant of the last released commit. The first release has nothing to descend from and
  // relies on the owner-merge check alone.
  if (last) {
    const res = await doFetch(`${github}/repos/${repo}/compare/${last.sha}...${sha}?per_page=1`, {
      headers: { authorization: `Bearer ${deps.githubToken}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // 404: the last released commit is gone from the repo (a rewritten history) or unrelated; either way, no proof.
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      throw new PublishRefusal("not-descendant");
    }
    if (!res.ok) await fail("github", "compare", res);
    const cmp = CompareSchema.safeParse(await res.json().catch(() => undefined));
    if (!cmp.success) throw new PublishRefusal("ancestry-unknown");
    if (cmp.data.status !== "ahead" || cmp.data.behind_by !== 0 || cmp.data.ahead_by < 1) {
      ev("refused", { code: "not-descendant", status: cmp.data.status });
      throw new PublishRefusal("not-descendant");
    }
  }

  // 3. Sign, and check the signature before anything is uploaded.
  const manifest: Manifest = { v: MANIFEST_VERSION, repo, sha, sha256, seq: (last?.seq ?? 0) + 1, previous: last?.sha ?? null };
  const bytes = manifestBytes(manifest);
  const pk = await gcp(`${kms}/${keyVersion}/publicKey`);
  if (!pk.ok) await fail("kms", "get public key", pk);
  const pub = PublicKeySchema.safeParse(await pk.json().catch(() => undefined));
  if (!pub.success || pub.data.algorithm !== SIGNING_ALGORITHM || pub.data.name !== keyVersion) throw new PublishRefusal("wrong-key");
  let publicKey;
  try {
    publicKey = createPublicKey(pub.data.pem);
  } catch {
    throw new PublishRefusal("wrong-key");
  }
  const digest = createHash("sha256").update(bytes).digest("base64");
  const signed = await gcp(`${kms}/${keyVersion}:asymmetricSign`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ digest: { sha256: digest } }),
  });
  if (!signed.ok) await fail("kms", "asymmetricSign", signed);
  const sig = SignResponseSchema.safeParse(await signed.json().catch(() => undefined));
  if (!sig.success || sig.data.name !== keyVersion) throw new PublishRefusal("signature-invalid");
  const signature = Buffer.from(sig.data.signature, "base64");
  let valid: boolean;
  try {
    valid = verifySignature("sha256", bytes, publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw new PublishRefusal("signature-invalid");

  // The first release claims the bucket's history. Create-only, so a deleted current.json can't reset it.
  if (!last) {
    const res = await gcp(
      `${gcs}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${GENESIS_OBJECT}&ifGenerationMatch=0`,
      { method: "POST", headers: { "content-type": "application/json" }, body: `${JSON.stringify({ repo, sha })}\n` },
    );
    if (res.status === 412) {
      await res.body?.cancel().catch(() => undefined);
      throw new PublishRefusal("history-missing");
    }
    if (!res.ok) await fail("storage", "create genesis.json", res);
    await res.body?.cancel().catch(() => undefined);
  }

  // 4. Create-only uploads. Tarball first and pointer last, so whenever current.json names a commit, its objects exist.
  const upload = async (name: string, body: Buffer, contentType: string, ifGeneration: string): Promise<Response> =>
    gcp(
      `${gcs}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(name)}&ifGenerationMatch=${ifGeneration}`,
      { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(body) },
      UPLOAD_TIMEOUT_MS,
    );
  for (const [name, body, type] of [
    [tarballObject(sha), tarball, "application/gzip"],
    [manifestObject(sha), bytes, "application/json"],
    [signatureObject(sha), signature, "application/octet-stream"],
  ] as const) {
    const res = await upload(name, body, type, "0");
    if (res.status === 412) {
      await res.body?.cancel().catch(() => undefined);
      throw new PublishRefusal("release-exists");
    }
    if (!res.ok) await fail("storage", `upload ${name}`, res);
    await res.body?.cancel().catch(() => undefined);
  }

  // 5. Point the VM at it, only if nothing else moved the pointer since step 1.
  const res = await upload(POINTER_OBJECT, pointerBytes({ repo, sha, seq: manifest.seq }), "application/json", generation);
  if (res.status === 412) {
    await res.body?.cancel().catch(() => undefined);
    throw new PublishRefusal("pointer-moved");
  }
  if (!res.ok) await fail("storage", "write current.json", res);
  await res.body?.cancel().catch(() => undefined);
  ev("published", { sha, seq: manifest.seq, previous: manifest.previous, sha256 });
  return { outcome: "published", sha, seq: manifest.seq, previous: manifest.previous, sha256 };
}
