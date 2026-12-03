// Fakes for the publisher's APIs (Cloud Storage JSON API, Cloud KMS, GitHub compare) and a local HTTP server that
// plays the bucket, the metadata server and the app's health endpoint for the VM puller. Recorded shapes, no network.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";

export const REPO = "example-owner/example";
export const BUCKET = "example-prod-example-releases";
export const KEY_VERSION = "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing/cryptoKeyVersions/1";
export const PQ_KEY_VERSION =
  "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing-slhdsa/cryptoKeyVersions/1";
export const GH_TOKEN = "ghs_workflowtoken";
export const GCP_TOKEN = "ya29.release-token";

export function keyPair(): { privateKey: KeyObject; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, publicPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

export interface PqKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicPem: string;
  /** The raw FIPS 205 public key: what Cloud KMS returns as `publicKey.data` for `publicKeyFormat=NIST_PQC`. */
  raw: Buffer;
}

/** A fresh SLH-DSA-SHA2-128s key pair (Node 24). */
export function freshPqKeyPair(): PqKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("slh-dsa-sha2-128s");
  const der = publicKey.export({ type: "spki", format: "der" });
  return { privateKey, publicKey, publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(), raw: der.subarray(der.length - 32) };
}

let sharedPq: PqKeyPair | undefined;
/** One SLH-DSA key pair per test file: generating and signing are slow by design (that's the 128s trade-off). */
export function pqKeyPair(): PqKeyPair {
  sharedPq ??= freshPqKeyPair();
  return sharedPq;
}

export interface StoredObject {
  body: Buffer;
  generation: number;
}

/** In-memory bucket + KMS key + GitHub compare answers, served through `fetch`. */
export class FakeCloud {
  objects = new Map<string, StoredObject>();
  calls: string[] = [];
  /** Byte strings the KMS fake may sign: it only ever sees a digest, so tests register what they expect signed. */
  preimages: Buffer[] = [];
  /** `base...head` → compare status, or an HTTP status to answer with. */
  compare = new Map<string, { status: string; ahead_by: number; behind_by: number } | number>();
  /** Answer every upload of this object name with 412 (a concurrent writer got there first). */
  raceOn?: string;
  kmsAlgorithm = "EC_SIGN_P256_SHA256";
  /** When set, KMS signs with this key instead (a misconfigured key version). */
  signWith?: KeyObject;
  /** The post-quantum key version's answers. */
  pq: PqKeyPair = pqKeyPair();
  pqAlgorithm = "PQ_SIGN_SLH_DSA_SHA2_128S";
  /** Overrides `publicKey.data` (base64) in the post-quantum getPublicKey answer. */
  pqPublicData?: string;
  /** When set, the post-quantum key signs with this key instead. */
  pqSignWith?: KeyObject;
  /** When set, the post-quantum key signs these bytes instead of what it was sent. */
  pqSignOver?: Buffer;
  private nextGeneration = 1000;

  constructor(
    readonly privateKey: KeyObject,
    readonly publicPem: string,
  ) {}

  put(name: string, body: Buffer | string) {
    this.objects.set(name, { body: Buffer.from(body), generation: this.nextGeneration++ });
  }

  fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization");
    this.calls.push(`${method} ${url.host}${url.pathname}`);
    if (url.host === "api.github.com") {
      if (auth !== `Bearer ${GH_TOKEN}`) return new Response("{}", { status: 401 });
      const m = /^\/repos\/example-owner\/example\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/.exec(url.pathname);
      const answer = m ? this.compare.get(m[1]!) : undefined;
      if (answer === undefined) return new Response("{}", { status: 404 });
      if (typeof answer === "number") return new Response("{}", { status: answer });
      return Response.json({ ...answer, commits: [], files: [] });
    }
    if (auth !== `Bearer ${GCP_TOKEN}`) return new Response("{}", { status: 401 });
    if (url.host === "cloudkms.googleapis.com") return this.kms(url, method, init);
    if (url.host === "storage.googleapis.com") return this.gcs(url, method, init);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  private kms(url: URL, method: string, init: RequestInit): Response {
    if (method === "GET" && url.pathname === `/v1/${KEY_VERSION}/publicKey`) {
      return Response.json({ pem: this.publicPem, algorithm: this.kmsAlgorithm, name: KEY_VERSION, protectionLevel: "SOFTWARE" });
    }
    // PQC keys, as Cloud KMS documents them: getPublicKey needs publicKeyFormat (NIST_PQC gives the raw key in
    // `publicKey.data`; no PEM for SLH-DSA), and a pure algorithm signs `data`, never a `digest`.
    if (method === "GET" && url.pathname === `/v1/${PQ_KEY_VERSION}/publicKey`) {
      const format = url.searchParams.get("publicKeyFormat");
      if (format !== "NIST_PQC") return Response.json({ error: { code: 400 } }, { status: 400 });
      return Response.json({
        name: PQ_KEY_VERSION,
        algorithm: this.pqAlgorithm,
        protectionLevel: "SOFTWARE",
        publicKeyFormat: format,
        publicKey: { data: this.pqPublicData ?? this.pq.raw.toString("base64"), crc32cChecksum: "1" },
      });
    }
    if (method === "POST" && url.pathname === `/v1/${PQ_KEY_VERSION}:asymmetricSign`) {
      const body = JSON.parse(String(init.body)) as { data?: string; digest?: unknown };
      if (typeof body.data !== "string" || body.digest !== undefined) return Response.json({ error: { code: 400 } }, { status: 400 });
      const data = this.pqSignOver ?? Buffer.from(body.data, "base64");
      return Response.json({ signature: sign(null, data, this.pqSignWith ?? this.pq.privateKey).toString("base64"), name: PQ_KEY_VERSION, verifiedDataCrc32c: false });
    }
    if (method === "POST" && url.pathname === `/v1/${KEY_VERSION}:asymmetricSign`) {
      const digest = (JSON.parse(String(init.body)) as { digest: { sha256: string } }).digest.sha256;
      const pre = this.preimages.find((b) => createHash("sha256").update(b).digest("base64") === digest);
      if (!pre) return Response.json({ error: { code: 400 } }, { status: 400 });
      return Response.json({ signature: sign("sha256", pre, this.signWith ?? this.privateKey).toString("base64"), name: KEY_VERSION, verifiedDigestCrc32c: true });
    }
    return Response.json({ error: { code: 404 } }, { status: 404 });
  }

  private gcs(url: URL, method: string, init: RequestInit): Response {
    const prefix = `/storage/v1/b/${BUCKET}/o/`;
    if (method === "GET" && url.pathname.startsWith(prefix)) {
      const name = decodeURIComponent(url.pathname.slice(prefix.length));
      const o = this.objects.get(name);
      if (!o) return Response.json({ error: { code: 404 } }, { status: 404 });
      if (url.searchParams.get("alt") === "media") {
        const g = url.searchParams.get("generation");
        if (g !== null && Number(g) !== o.generation) return Response.json({ error: { code: 404 } }, { status: 404 });
        return new Response(new Uint8Array(o.body));
      }
      return Response.json({ name, bucket: BUCKET, generation: String(o.generation), size: String(o.body.length) });
    }
    if (method === "POST" && url.pathname === `/upload/storage/v1/b/${BUCKET}/o` && url.searchParams.get("uploadType") === "media") {
      const name = url.searchParams.get("name")!;
      const ifg = url.searchParams.get("ifGenerationMatch");
      const existing = this.objects.get(name);
      if (this.raceOn === name) return Response.json({ error: { code: 412 } }, { status: 412 });
      if (ifg === null) return Response.json({ error: { code: 400, message: "test fake requires a precondition" } }, { status: 400 });
      if (ifg === "0" ? existing !== undefined : existing?.generation !== Number(ifg)) return Response.json({ error: { code: 412 } }, { status: 412 });
      this.put(name, Buffer.from(init.body as Uint8Array));
      return Response.json({ name, generation: String(this.objects.get(name)!.generation) });
    }
    return Response.json({ error: { code: 404 } }, { status: 404 });
  }

  /** Writes the bucket's objects under `dir`, for the puller's HTTP fake. */
  materialize(dir: string) {
    for (const [name, o] of this.objects) {
      const file = join(dir, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, o.body);
    }
  }
}

export interface VmServer {
  url: string;
  close(): Promise<void>;
  /** Fail the next bucket reads with this status. */
  failBucketWith?: number;
}

/**
 * The puller's world: `/computeMetadata/...` (the VM's token), `/storage/v1/b/<bucket>/o/<name>?alt=media` (files under
 * `bucketDir`), and `/api/health`, which reports the commit in `loadedFile`: what the fake `systemctl` copied from
 * `current/.release.env` when it "restarted" the app.
 */
export async function startVmServer(bucketDir: string, loadedFile: string, readFile: (p: string) => Buffer | undefined): Promise<VmServer> {
  const state: { failBucketWith?: number } = {};
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/computeMetadata/v1/instance/service-accounts/default/token") {
      if (req.headers["metadata-flavor"] !== "Google") return void res.writeHead(403).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "vm-token", expires_in: 3599, token_type: "Bearer" }));
      return;
    }
    const prefix = `/storage/v1/b/${BUCKET}/o/`;
    if (url.pathname.startsWith(prefix) && url.searchParams.get("alt") === "media") {
      if (req.headers.authorization !== "Bearer vm-token") return void res.writeHead(401).end();
      if (state.failBucketWith) return void res.writeHead(state.failBucketWith).end();
      const body = readFile(join(bucketDir, decodeURIComponent(url.pathname.slice(prefix.length))));
      if (!body) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
      return;
    }
    if (url.pathname === "/api/health") {
      const loaded = readFile(loadedFile)?.toString("utf8");
      const commit = /GLOBALHOST_RELEASE_COMMIT=([0-9a-f]{40})/.exec(loaded ?? "")?.[1];
      if (!commit) return void res.writeHead(503).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ commit }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no address");
  const out: VmServer = {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  Object.defineProperty(out, "failBucketWith", {
    get: () => state.failBucketWith,
    set: (v: number | undefined) => (state.failBucketWith = v),
  });
  return out;
}
