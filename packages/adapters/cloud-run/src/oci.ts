// Deploy from the artifact (ADR-0033 §2). The credential-free build job exports the image as an OCI image layout and
// reports its manifest digest; the deploy job (which holds the deployer identity and runs no product code) reads the
// layout as bytes, checks every blob against its digest, refuses a layout whose manifest isn't the reported digest, and
// pushes exactly those bytes to Artifact Registry. The registry must answer with the same digest. Nothing is rebuilt,
// re-compressed or re-tagged on the way, so prod runs `image@<digest>` of what the build produced.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "@globalhost/core";

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const MANIFEST_TYPES = new Set([OCI_MANIFEST, DOCKER_MANIFEST]);
/** Caps: a manifest is small; a layer this big isn't a web app; too many layers is a malformed layout. */
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_BLOB_BYTES = 4 * 1024 ** 3;
export const MAX_LAYERS = 128;

/** Why a layout was refused. Fixed codes: the message never quotes the layout's content. */
export class ArtifactError extends Error {
  constructor(
    readonly code: "bad-digest" | "digest-mismatch" | "bad-layout" | "blob-mismatch" | "too-large" | "push-failed" | "registry-digest-mismatch" | "registry-auth",
    detail: string,
  ) {
    super(`artifact: ${code}: ${detail}`);
    this.name = "ArtifactError";
  }
}

const descriptor = z.object({ mediaType: z.string(), digest: z.string().regex(DIGEST_PATTERN), size: z.number().int().min(0).max(MAX_BLOB_BYTES) });
const layoutSchema = z.object({ imageLayoutVersion: z.literal("1.0.0") });
const indexSchema = z.object({ schemaVersion: z.literal(2), manifests: z.array(descriptor) });
const manifestSchema = z.object({ schemaVersion: z.literal(2), mediaType: z.string().optional(), config: descriptor, layers: z.array(descriptor).max(MAX_LAYERS) });

export interface Blob {
  digest: string;
  size: number;
  path: string;
}

/** A verified image: the manifest's bytes and digest, and every blob it references, each already checked. */
export interface VerifiedImage {
  digest: string;
  mediaType: string;
  manifest: Uint8Array;
  blobs: Blob[];
}

export const sha256 = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const blobPath = (dir: string, digest: string) => join(dir, "blobs", "sha256", digest.slice("sha256:".length));

async function readBlob(dir: string, d: { digest: string; size: number }, max: number): Promise<Uint8Array> {
  const path = blobPath(dir, d.digest);
  let size: number;
  try {
    const s = await stat(path);
    if (!s.isFile()) throw new Error("not a file");
    size = s.size;
  } catch {
    throw new ArtifactError("bad-layout", `blob ${d.digest} is missing`);
  }
  if (size > max) throw new ArtifactError("too-large", `blob ${d.digest} is ${size} bytes`);
  if (size !== d.size) throw new ArtifactError("blob-mismatch", `blob ${d.digest} is ${size} bytes, its descriptor says ${d.size}`);
  const bytes = await readFile(path);
  if (sha256(bytes) !== d.digest) throw new ArtifactError("blob-mismatch", `blob ${d.digest} doesn't hash to its digest`);
  return bytes;
}

async function readJson(path: string, max: number): Promise<unknown> {
  let text: string;
  try {
    const s = await stat(path);
    if (s.size > max) throw new ArtifactError("too-large", `${path} is too large`);
    text = await readFile(path, "utf8");
  } catch (e) {
    if (e instanceof ArtifactError) throw e;
    throw new ArtifactError("bad-layout", `${path} is missing`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ArtifactError("bad-layout", `${path} isn't JSON`);
  }
}

/**
 * Reads and verifies an OCI image layout directory against the digest the build reported. Exactly one image manifest
 * (one platform, no attestation manifests), equal to `expectedDigest`; every referenced blob present with the right
 * size and hash. Throws ArtifactError otherwise.
 */
export async function verifyOciLayout(dir: string, expectedDigest: string): Promise<VerifiedImage> {
  if (!DIGEST_PATTERN.test(expectedDigest)) throw new ArtifactError("bad-digest", "the build's reported digest isn't sha256:<64 hex>");
  if (!layoutSchema.safeParse(await readJson(join(dir, "oci-layout"), 1024)).success) throw new ArtifactError("bad-layout", "oci-layout isn't version 1.0.0");
  const index = indexSchema.safeParse(await readJson(join(dir, "index.json"), MAX_MANIFEST_BYTES));
  if (!index.success) throw new ArtifactError("bad-layout", "index.json isn't an OCI image index");
  if (index.data.manifests.length !== 1) throw new ArtifactError("bad-layout", `index.json lists ${index.data.manifests.length} manifests; the build must export exactly one`);
  const top = index.data.manifests[0]!;
  if (top.digest !== expectedDigest) throw new ArtifactError("digest-mismatch", "the layout's manifest isn't the digest the build reported");
  if (!MANIFEST_TYPES.has(top.mediaType)) throw new ArtifactError("bad-layout", "the layout's manifest isn't a single-platform image manifest");
  const manifest = await readBlob(dir, top, MAX_MANIFEST_BYTES);
  let parsed;
  try {
    parsed = manifestSchema.safeParse(JSON.parse(Buffer.from(manifest).toString("utf8")));
  } catch {
    throw new ArtifactError("bad-layout", "the manifest isn't JSON");
  }
  if (!parsed.success) throw new ArtifactError("bad-layout", "the manifest isn't an image manifest");
  if (parsed.data.mediaType !== undefined && parsed.data.mediaType !== top.mediaType) throw new ArtifactError("bad-layout", "the manifest's media type disagrees with the index");
  const blobs: Blob[] = [];
  for (const d of [parsed.data.config, ...parsed.data.layers]) {
    // Hash-checked now; the push re-reads the same file and the registry re-checks the digest on upload.
    await readBlob(dir, d, MAX_BLOB_BYTES);
    blobs.push({ digest: d.digest, size: d.size, path: blobPath(dir, d.digest) });
  }
  return { digest: top.digest, mediaType: top.mediaType, manifest, blobs };
}

export interface RegistryDeps {
  fetch: typeof globalThis.fetch;
  /** An OAuth access token for a principal that can write to the repository. */
  accessToken(): Promise<string>;
  readFile?: (path: string) => Promise<Uint8Array>;
}

const REQUEST_TIMEOUT_MS = 120_000;

/** Parses `Bearer realm="…",service="…"`. */
function bearerChallenge(header: string | null): { realm: string; service?: string } | undefined {
  if (!header || !/^Bearer\s/i.test(header)) return undefined;
  const params = Object.fromEntries([...header.matchAll(/([a-z]+)="([^"]*)"/gi)].map((m) => [m[1]!.toLowerCase(), m[2]!]));
  return params.realm ? { realm: params.realm, ...(params.service ? { service: params.service } : {}) } : undefined;
}

/**
 * Pushes a verified image to `https://<host>/v2/<path>` and tags it `tag`. Credentials go only to `host`: a token
 * realm or upload location on any other origin is refused. Returns the digest the registry reports, which must be
 * the image's own.
 */
export async function pushImage(image: VerifiedImage, target: { host: string; path: string; tag: string }, deps: RegistryDeps): Promise<string> {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(target.tag)) throw new Error("tag isn't a valid image tag");
  const origin = `https://${target.host}`;
  const read = deps.readFile ?? ((p: string) => readFile(p));
  const sameOrigin = (url: string) => {
    let u: URL;
    try {
      u = new URL(url, origin);
    } catch {
      throw new ArtifactError("push-failed", "the registry answered with an unreadable URL");
    }
    if (u.origin !== origin) throw new ArtifactError("registry-auth", "the registry pointed outside its own origin; refusing to send credentials there");
    return u;
  };

  // Docker registry token flow: the challenge names the token realm; Artifact Registry takes the OAuth token as
  // basic auth with the fixed user `oauth2accesstoken`.
  const basic = `Basic ${Buffer.from(`oauth2accesstoken:${await deps.accessToken()}`).toString("base64")}`;
  const ping = await deps.fetch(`${origin}/v2/`, { headers: { authorization: basic }, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  let auth = basic;
  if (ping.status === 401) {
    const challenge = bearerChallenge(ping.headers.get("www-authenticate"));
    if (!challenge) throw new ArtifactError("registry-auth", "the registry's challenge isn't a bearer challenge");
    const realm = sameOrigin(challenge.realm);
    if (challenge.service) realm.searchParams.set("service", challenge.service);
    realm.searchParams.set("scope", `repository:${target.path}:pull,push`);
    const res = await deps.fetch(realm, { headers: { authorization: basic }, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new ArtifactError("registry-auth", `token request answered HTTP ${res.status}`);
    const body = z.object({ token: z.string().min(1).optional(), access_token: z.string().min(1).optional() }).safeParse(await res.json().catch(() => undefined));
    const token = body.success ? (body.data.token ?? body.data.access_token) : undefined;
    if (!token) throw new ArtifactError("registry-auth", "token response had no token");
    auth = `Bearer ${token}`;
  } else if (!ping.ok) {
    throw new ArtifactError("registry-auth", `registry answered HTTP ${ping.status}`);
  }
  const call = (url: URL | string, init: RequestInit = {}) =>
    deps.fetch(url, { ...init, headers: { authorization: auth, ...(init.headers as Record<string, string> | undefined) }, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

  const base = `${origin}/v2/${target.path}`;
  for (const blob of image.blobs) {
    const head = await call(`${base}/blobs/${blob.digest}`, { method: "HEAD" });
    if (head.ok) continue;
    const start = await call(`${base}/blobs/uploads/`, { method: "POST" });
    if (start.status !== 202) throw new ArtifactError("push-failed", `starting an upload answered HTTP ${start.status}`);
    const location = sameOrigin(start.headers.get("location") ?? "");
    location.searchParams.set("digest", blob.digest);
    const bytes = await read(blob.path);
    // Re-checked here: the file is read again, and must still be what verifyOciLayout hashed.
    if (sha256(bytes) !== blob.digest) throw new ArtifactError("blob-mismatch", `blob ${blob.digest} changed after it was verified`);
    const put = await call(location, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes });
    if (put.status !== 201) throw new ArtifactError("push-failed", `uploading blob ${blob.digest} answered HTTP ${put.status}`);
  }
  if (sha256(image.manifest) !== image.digest) throw new ArtifactError("blob-mismatch", "the manifest changed after it was verified");
  const put = await call(`${base}/manifests/${target.tag}`, { method: "PUT", headers: { "content-type": image.mediaType }, body: image.manifest });
  if (put.status !== 201) throw new ArtifactError("push-failed", `pushing the manifest answered HTTP ${put.status}`);
  const reported = put.headers.get("docker-content-digest");
  if (reported !== image.digest) throw new ArtifactError("registry-digest-mismatch", "the registry stored a different digest than the build produced");
  return reported;
}
