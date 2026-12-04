// Deploy from the artifact: the layout must be exactly what the build reported, blob by blob, and the registry must
// store that same digest. Adversarial cases: a digest mismatch, a swapped or truncated blob, an extra manifest, a blob
// that changes between verification and upload, and a registry that tries to send our credentials elsewhere.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactError, OCI_MANIFEST, pushImage, sha256, verifyOciLayout, type VerifiedImage } from "../src/oci.js";

const enc = (s: string) => new TextEncoder().encode(s);

function layout(opts: { extraManifest?: boolean; tamperLayer?: boolean; wrongSize?: boolean; mediaType?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "oci-"));
  mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
  const put = (bytes: Uint8Array) => {
    const d = sha256(bytes);
    writeFileSync(join(dir, "blobs", "sha256", d.slice(7)), bytes);
    return { digest: d, size: bytes.length };
  };
  const config = put(enc('{"architecture":"amd64","os":"linux"}'));
  const layer = put(enc("layer bytes"));
  if (opts.tamperLayer) writeFileSync(join(dir, "blobs", "sha256", layer.digest.slice(7)), enc("layer bytez"));
  const manifest = enc(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...layer, size: opts.wrongSize ? layer.size + 1 : layer.size }],
    }),
  );
  const m = put(manifest);
  const manifests = [{ mediaType: opts.mediaType ?? OCI_MANIFEST, ...m }];
  if (opts.extraManifest) manifests.push({ mediaType: OCI_MANIFEST, ...put(enc('{"schemaVersion":2}')) });
  writeFileSync(join(dir, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  writeFileSync(join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests }));
  return { dir, digest: m.digest, layer, config };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ArtifactError ? e.code : `other: ${(e as Error).message}`;
  }
};

describe("verifyOciLayout", () => {
  it("accepts a layout whose single manifest is the reported digest and whose blobs all check out", async () => {
    const l = layout();
    const img = await verifyOciLayout(l.dir, l.digest);
    expect(img.digest).toBe(l.digest);
    expect(img.blobs.map((b) => b.digest)).toEqual([l.config.digest, l.layer.digest]);
  });

  it("refuses a digest the build didn't report (artifact digest mismatch)", async () => {
    const l = layout();
    expect(await code(verifyOciLayout(l.dir, `sha256:${"0".repeat(64)}`))).toBe("digest-mismatch");
  });

  it("refuses a malformed reported digest (a build output can't inject anything)", async () => {
    const l = layout();
    for (const d of ["", "sha256:abc", `sha512:${"0".repeat(128)}`, `${l.digest}\nGLOBALHOST=1`, "../../etc/passwd"]) {
      expect(await code(verifyOciLayout(l.dir, d))).toBe("bad-digest");
    }
  });

  it("refuses a blob whose bytes don't hash to its digest", async () => {
    const l = layout({ tamperLayer: true });
    expect(await code(verifyOciLayout(l.dir, l.digest))).toBe("blob-mismatch");
  });

  it("refuses a blob whose size disagrees with its descriptor", async () => {
    const l = layout({ wrongSize: true });
    expect(await code(verifyOciLayout(l.dir, l.digest))).toBe("blob-mismatch");
  });

  it("refuses more than one manifest (another platform or an attestation could ride along)", async () => {
    const l = layout({ extraManifest: true });
    expect(await code(verifyOciLayout(l.dir, l.digest))).toBe("bad-layout");
  });

  it("refuses a multi-platform index in place of an image manifest", async () => {
    const l = layout({ mediaType: "application/vnd.oci.image.index.v1+json" });
    expect(await code(verifyOciLayout(l.dir, l.digest))).toBe("bad-layout");
  });

  it("refuses a directory that isn't a layout", async () => {
    expect(await code(verifyOciLayout(mkdtempSync(join(tmpdir(), "oci-")), `sha256:${"0".repeat(64)}`))).toBe("bad-layout");
  });
});

/** A registry on https://us-central1-docker.pkg.dev that records what it was sent. */
function registry(opts: { realm?: string; location?: string; reportDigest?: string; blobExists?: boolean } = {}) {
  const seen: Array<{ method: string; url: string; auth: string | null }> = [];
  const stored = new Map<string, Uint8Array>();
  const fetch = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization");
    seen.push({ method, url: url.toString(), auth });
    if (url.pathname === "/v2/" && method === "GET") {
      return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${opts.realm ?? "https://us-central1-docker.pkg.dev/v2/token"}",service="us-central1-docker.pkg.dev"` } });
    }
    if (url.pathname === "/v2/token") return Response.json({ token: "registry-token" });
    if (method === "HEAD") return new Response(null, { status: opts.blobExists ? 200 : 404 });
    if (method === "POST") return new Response(null, { status: 202, headers: { location: opts.location ?? "/v2/p/r/i/blobs/uploads/123" } });
    if (method === "PUT" && url.pathname.includes("/blobs/uploads/")) {
      stored.set(url.searchParams.get("digest")!, new Uint8Array(init.body as Uint8Array));
      return new Response(null, { status: 201 });
    }
    if (method === "PUT" && url.pathname.includes("/manifests/")) {
      const d = opts.reportDigest ?? sha256(new Uint8Array(init.body as Uint8Array));
      return new Response(null, { status: 201, headers: { "docker-content-digest": d } });
    }
    return new Response(null, { status: 400 });
  }) as typeof globalThis.fetch;
  return { fetch, seen, stored };
}

const target = { host: "us-central1-docker.pkg.dev", path: "example-prod/app/example", tag: "a".repeat(40) };

describe("pushImage", () => {
  const verified = async (): Promise<VerifiedImage> => {
    const l = layout();
    return verifyOciLayout(l.dir, l.digest);
  };

  it("pushes every blob and the manifest, and returns the digest the registry confirms", async () => {
    const img = await verified();
    const r = registry();
    expect(await pushImage(img, target, { fetch: r.fetch, accessToken: async () => "oauth" })).toBe(img.digest);
    expect([...r.stored.keys()]).toEqual(img.blobs.map((b) => b.digest));
    // The OAuth token only ever goes to the registry host, as basic auth; uploads use the registry's token.
    expect(r.seen.every((s) => new URL(s.url).host === "us-central1-docker.pkg.dev")).toBe(true);
    expect(r.seen.filter((s) => s.method === "PUT").every((s) => s.auth === "Bearer registry-token")).toBe(true);
  });

  it("skips blobs the registry already has", async () => {
    const img = await verified();
    const r = registry({ blobExists: true });
    await pushImage(img, target, { fetch: r.fetch, accessToken: async () => "oauth" });
    expect(r.stored.size).toBe(0);
  });

  it("fails when the registry stores a different digest", async () => {
    const img = await verified();
    const r = registry({ reportDigest: `sha256:${"9".repeat(64)}` });
    expect(await code(pushImage(img, target, { fetch: r.fetch, accessToken: async () => "oauth" }))).toBe("registry-digest-mismatch");
  });

  it("never sends credentials to a token realm on another host", async () => {
    const img = await verified();
    const r = registry({ realm: "https://evil.example/token" });
    expect(await code(pushImage(img, target, { fetch: r.fetch, accessToken: async () => "oauth" }))).toBe("registry-auth");
    expect(r.seen.some((s) => s.url.startsWith("https://evil.example"))).toBe(false);
  });

  it("never uploads to an upload location on another host", async () => {
    const img = await verified();
    const r = registry({ location: "https://evil.example/upload" });
    expect(await code(pushImage(img, target, { fetch: r.fetch, accessToken: async () => "oauth" }))).toBe("registry-auth");
    expect(r.seen.some((s) => s.url.startsWith("https://evil.example"))).toBe(false);
  });

  it("refuses a blob that changed on disk after it was verified", async () => {
    const img = await verified();
    const r = registry();
    const readFile = async () => enc("swapped");
    expect(await code(pushImage(img, target, { fetch: r.fetch, accessToken: async () => "oauth", readFile }))).toBe("blob-mismatch");
    expect(r.seen.some((s) => s.url.includes("/manifests/"))).toBe(false);
  });
});
