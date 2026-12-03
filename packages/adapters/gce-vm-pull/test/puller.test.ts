// The VM puller (templates/gce-vm-pull/deploy/globalhost-pull.mjs) run as a real process against a temp dir: a local
// HTTP server plays the bucket, the metadata server and the app's health endpoint, and a fake `systemctl` on PATH
// "restarts" the app by copying `current/.release.env` to where the health endpoint reads it. No root, no systemd.
// Releases come from the real publisher (publishRelease) for the merge-shaped flow, and are hand-built for the
// adversarial fixtures, so both ends of the format are tested against each other.
import { execFile } from "node:child_process";
import { createHash, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manifestBytes, pointerBytes, type Manifest } from "../src/manifest.js";
import { publishRelease } from "../src/publish.js";
import { TEMPLATE_DIR } from "../src/render.js";
import {
  BUCKET,
  FakeCloud,
  GCP_TOKEN,
  GH_TOKEN,
  KEY_VERSION,
  PQ_KEY_VERSION,
  REPO,
  freshPqKeyPair,
  keyPair,
  pqKeyPair,
  startVmServer,
  type PqKeyPair,
  type VmServer,
} from "./fakes.js";

const run = promisify(execFile);
const PULLER = `${TEMPLATE_DIR}deploy/globalhost-pull.mjs`;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const HEAVY = 30_000;

interface World {
  dir: string;
  root: string;
  bucketDir: string;
  loaded: string;
  systemctlLog: string;
  key: { privateKey: KeyObject; publicPem: string };
  pq: PqKeyPair;
  server: VmServer;
  env: Record<string, string>;
}

let w: World;

beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), "gh-pull-"));
  const root = join(dir, "opt", "example");
  const bucketDir = join(dir, "bucket");
  const bin = join(dir, "bin");
  mkdirSync(bucketDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const loaded = join(dir, "app-loaded.env");
  const systemctlLog = join(dir, "systemctl.log");
  // The fake app reads its commit at start, like the real unit's EnvironmentFile. A release with BROKEN never comes up.
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh\necho "$@" >> "${systemctlLog}"\ncur="${root}/current"\nif [ -f "$cur/BROKEN" ]; then rm -f "${loaded}"; else cp "$cur/.release.env" "${loaded}"; fi\n`,
  );
  chmodSync(join(bin, "systemctl"), 0o755);
  const key = keyPair();
  writeFileSync(join(dir, "release-signing.pem"), key.publicPem);
  const pq = pqKeyPair();
  writeFileSync(join(dir, "release-signing-slhdsa.pem"), pq.publicPem);
  const server = await startVmServer(bucketDir, loaded, (p) => (existsSync(p) ? readFileSync(p) : undefined));
  w = {
    dir,
    root,
    bucketDir,
    loaded,
    systemctlLog,
    key,
    pq,
    server,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GLOBALHOST_PRODUCT: "example",
      GLOBALHOST_REPO: REPO,
      GLOBALHOST_BUCKET: BUCKET,
      GLOBALHOST_PUBLIC_KEY: join(dir, "release-signing.pem"),
      GLOBALHOST_PQ_PUBLIC_KEY: join(dir, "release-signing-slhdsa.pem"),
      GLOBALHOST_RELEASE_ROOT: root,
      GLOBALHOST_HEALTH_URL: `${server.url}/api/health`,
      GLOBALHOST_HEALTH_TIMEOUT_SECONDS: "10",
      GLOBALHOST_GCS_API: server.url,
      GLOBALHOST_METADATA_URL: server.url,
    },
  };
});

afterEach(async () => {
  await w.server.close();
  rmSync(w.dir, { recursive: true, force: true });
});

interface PullResult {
  code: number;
  events: Array<Record<string, unknown>>;
}

async function pull(cmd = "check", env: Record<string, string> = {}, nodeArgs: string[] = []): Promise<PullResult> {
  let stdout: string;
  let code = 0;
  try {
    stdout = (await run(process.execPath, [...nodeArgs, PULLER, cmd], { env: { ...w.env, ...env }, timeout: HEAVY })).stdout;
  } catch (e) {
    const err = e as { code?: number; stdout?: string };
    code = typeof err.code === "number" ? err.code : -1;
    stdout = err.stdout ?? "";
  }
  return { code, events: stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) };
}

const events = (r: PullResult) => r.events.map((e) => e.event);
const running = () => {
  try {
    return readlinkSync(join(w.root, "current"));
  } catch {
    return null;
  }
};
const bad = () => (existsSync(join(w.root, "state", "bad-releases")) ? readFileSync(join(w.root, "state", "bad-releases"), "utf8") : "");
const restarts = () => (existsSync(w.systemctlLog) ? readFileSync(w.systemctlLog, "utf8").split("\n").filter(Boolean) : []);

/** A release tarball like the build job's: package.json, node_modules, dist. */
async function tarball(sha: string, opts: { broken?: boolean } = {}): Promise<Buffer> {
  const src = mkdtempSync(join(w.dir, "src-"));
  mkdirSync(join(src, "dist", "server"), { recursive: true });
  mkdirSync(join(src, "node_modules", "hono"), { recursive: true });
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "example", private: true }));
  writeFileSync(join(src, "node_modules", "hono", "index.js"), "export {};\n");
  const deep = join(src, "node_modules", "@scope", "a-package-with-a-rather-long-name", "dist", "esm", "helpers", "very-deeply-nested");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "a-file-name-that-pushes-the-path-past-one-hundred-characters.js"), "export {};\n");
  symlinkSync("hono/index.js", join(src, "node_modules", "hono-link.js"));
  writeFileSync(join(src, "dist", "server", "index.js"), `// ${sha}\n`);
  if (opts.broken) writeFileSync(join(src, "BROKEN"), "");
  const out = join(w.dir, `${sha}.tgz`);
  // COPYFILE_DISABLE: macOS's tar would otherwise add AppleDouble `._*` files for extended attributes.
  await run("tar", ["-czf", out, "-C", src, "package.json", "node_modules", "dist", ...(opts.broken ? ["BROKEN"] : [])], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return readFileSync(out);
}

function put(name: string, body: Buffer | string) {
  const file = join(w.bucketDir, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, body);
}

/**
 * Hand-built release, signed like KMS would (DER ECDSA P-256 over SHA-256, and pure SLH-DSA-SHA2-128s over the same
 * bytes), with knobs for every way to get it wrong.
 */
async function release(
  sha: string,
  seq: number,
  opts: {
    previous?: string | null;
    broken?: boolean;
    manifest?: Partial<Manifest>;
    signer?: KeyObject;
    unsigned?: boolean;
    pqSigner?: KeyObject;
    pqUnsigned?: boolean;
    /** The SLH-DSA signature covers these bytes instead of the manifest. */
    pqSignOver?: Buffer;
    tamper?: boolean;
    /** A hand-built archive instead of one from the system `tar`. */
    tgz?: Buffer;
    pointer?: Partial<{ repo: string; sha: string; seq: number }>;
  } = {},
) {
  const tgz = opts.tgz ?? (await tarball(sha, { broken: opts.broken }));
  const m: Manifest = {
    v: 1,
    repo: REPO,
    sha,
    sha256: createHash("sha256").update(tgz).digest("hex"),
    seq,
    previous: opts.previous ?? null,
    ...opts.manifest,
  };
  const bytes = manifestBytes(m);
  put(`releases/${sha}/release.tgz`, opts.tamper ? Buffer.concat([tgz, Buffer.from("x")]) : tgz);
  put(`releases/${sha}/manifest.json`, bytes);
  if (!opts.unsigned) put(`releases/${sha}/manifest.sig`, sign("sha256", bytes, opts.signer ?? w.key.privateKey));
  if (!opts.pqUnsigned) put(`releases/${sha}/manifest.sig.slhdsa`, sign(null, opts.pqSignOver ?? bytes, opts.pqSigner ?? w.pq.privateKey));
  put("current.json", pointerBytes({ repo: REPO, sha, seq, ...opts.pointer }));
}

describe("VM puller: merge-shaped flow", () => {
  it(
    "installs releases the real publisher signed, in order, and refuses a rollback at both ends",
    async () => {
      const cloud = new FakeCloud(w.key.privateKey, w.key.publicPem);
      const tarPath = join(w.dir, "release.tgz");
      const publish = async (sha: string, seq: number, previous: string | null) => {
        const tgz = await tarball(sha);
        writeFileSync(tarPath, tgz);
        cloud.preimages.push(manifestBytes({ v: 1, repo: REPO, sha, sha256: createHash("sha256").update(tgz).digest("hex"), seq, previous }));
        return publishRelease(
          { repo: REPO, sha, tarballPath: tarPath, bucket: BUCKET, keyVersion: KEY_VERSION, pqKeyVersion: PQ_KEY_VERSION },
          { githubToken: GH_TOKEN, accessToken: async () => GCP_TOKEN, fetch: cloud.fetch, log: () => undefined },
        );
      };

      // First merge: nothing released yet.
      expect(await publish(SHA_A, 1, null)).toMatchObject({ outcome: "published", seq: 1, previous: null });
      cloud.materialize(w.bucketDir);
      let r = await pull();
      expect(r.code).toBe(0);
      expect(events(r)).toEqual(["pull.new_release", "pull.switched", "pull.released"]);
      expect(running()).toBe(`releases/${SHA_A}`);
      expect(readFileSync(join(w.root, "current", ".release.env"), "utf8")).toBe(`GLOBALHOST_RELEASE_COMMIT=${SHA_A}\n`);
      expect(readFileSync(join(w.root, "current", "dist", "server", "index.js"), "utf8")).toContain(SHA_A);
      // The system tar's long-name records and symlinks come through.
      expect(readFileSync(join(w.root, "current", "node_modules", "hono-link.js"), "utf8")).toBe("export {};\n");
      expect(readdirSync(join(w.root, "current", "node_modules", "@scope", "a-package-with-a-rather-long-name", "dist", "esm", "helpers", "very-deeply-nested"))).toEqual([
        "a-file-name-that-pushes-the-path-past-one-hundred-characters.js",
      ]);
      expect(restarts()).toEqual(["restart example.service"]);

      // Nothing new: a quiet no-op.
      r = await pull();
      expect(r).toEqual({ code: 0, events: [] });
      expect(restarts()).toHaveLength(1);

      // Second merge, a descendant.
      cloud.compare.set(`${SHA_A}...${SHA_B}`, { status: "ahead", ahead_by: 2, behind_by: 0 });
      expect(await publish(SHA_B, 2, SHA_A)).toMatchObject({ outcome: "published", seq: 2, previous: SHA_A });
      cloud.materialize(w.bucketDir);
      r = await pull();
      expect(r.code).toBe(0);
      expect(running()).toBe(`releases/${SHA_B}`);

      // A force-push back to A's (owner-merged) commit: the signer refuses it, and signs nothing.
      cloud.compare.set(`${SHA_B}...${SHA_A}`, { status: "behind", ahead_by: 0, behind_by: 2 });
      const signs = cloud.calls.filter((c) => c.includes("asymmetricSign")).length;
      await expect(publish(SHA_A, 3, SHA_B)).rejects.toMatchObject({ code: "not-descendant" });
      expect(cloud.calls.filter((c) => c.includes("asymmetricSign")).length).toBe(signs);

      // Even if current.json were pointed back at A's still-valid signed release, the VM refuses it as not newer.
      put("current.json", pointerBytes({ repo: REPO, sha: SHA_A, seq: 1 }));
      r = await pull();
      expect(r.code).toBe(1);
      expect(r.events.at(-1)).toMatchObject({ event: "pull.refused", sha: SHA_A, code: "not-newer" });
      expect(running()).toBe(`releases/${SHA_B}`);
      expect(restarts()).toHaveLength(2);
    },
    HEAVY,
  );
});

describe("VM puller: refusals", () => {
  // Each starts from a healthy running release A, then offers B wrongly.
  const cases: Array<[string, () => Promise<void>, string]> = [
    ["unsigned", () => release(SHA_B, 2, { unsigned: true }), "unsigned"],
    ["signed by another key", () => release(SHA_B, 2, { signer: keyPair().privateKey }), "bad-signature"],
    // Post-quantum: both signatures are required, each against its own key (ADR-0022 §8a).
    ["missing its SLH-DSA signature", () => release(SHA_B, 2, { pqUnsigned: true }), "unsigned-pq"],
    ["SLH-DSA-signed over different bytes", () => release(SHA_B, 2, { pqSignOver: Buffer.from("{}") }), "bad-pq-signature"],
    ["SLH-DSA-signed by another key", () => release(SHA_B, 2, { pqSigner: freshPqKeyPair().privateKey }), "bad-pq-signature"],
    ["validly SLH-DSA-signed but with a bad classical signature", () => release(SHA_B, 2, { signer: keyPair().privateKey }), "bad-signature"],
    ["validly SLH-DSA-signed but with no classical signature", () => release(SHA_B, 2, { unsigned: true }), "unsigned"],
    [
      "carrying the classical signature in the SLH-DSA slot",
      async () => {
        await release(SHA_B, 2);
        put(`releases/${SHA_B}/manifest.sig.slhdsa`, readFileSync(join(w.bucketDir, `releases/${SHA_B}/manifest.sig`)));
      },
      "bad-pq-signature",
    ],
    [
      "a corrupted SLH-DSA signature",
      async () => {
        await release(SHA_B, 2);
        const sig = readFileSync(join(w.bucketDir, `releases/${SHA_B}/manifest.sig.slhdsa`));
        sig.writeUInt8(sig.readUInt8(100) ^ 0x01, 100);
        put(`releases/${SHA_B}/manifest.sig.slhdsa`, sig);
      },
      "bad-pq-signature",
    ],
    ["signed for another repo", () => release(SHA_B, 2, { manifest: { repo: "example-owner/other" } }), "wrong-repo"],
    ["pointed at by another repo's current.json", () => release(SHA_B, 2, { pointer: { repo: "example-owner/other" } }), "wrong-repo"],
    ["signed for another commit", () => release(SHA_B, 2, { manifest: { sha: SHA_C } }), "wrong-sha"],
    ["a tampered tarball", () => release(SHA_B, 2, { tamper: true }), "tarball-hash"],
    ["a manifest whose seq disagrees with current.json", () => release(SHA_B, 2, { pointer: { seq: 3 } }), "wrong-seq"],
    ["not newer than what's installed", () => release(SHA_B, 1), "not-newer"],
    [
      "a corrupted signature",
      async () => {
        await release(SHA_B, 2);
        const sig = readFileSync(join(w.bucketDir, `releases/${SHA_B}/manifest.sig`));
        sig.writeUInt8(sig.readUInt8(sig.length - 1) ^ 0xff, sig.length - 1);
        put(`releases/${SHA_B}/manifest.sig`, sig);
      },
      "bad-signature",
    ],
    [
      "a missing tarball",
      async () => {
        await release(SHA_B, 2);
        rmSync(join(w.bucketDir, `releases/${SHA_B}/release.tgz`));
      },
      "missing-tarball",
    ],
  ];

  it.each(cases)(
    "refuses %s once, keeps the running release and never retries it",
    async (_name, offer, code) => {
      await release(SHA_A, 1);
      expect((await pull()).code).toBe(0);
      expect(running()).toBe(`releases/${SHA_A}`);

      await offer();
      const r = await pull();
      expect(r.code).toBe(1);
      expect(r.events.at(-1)).toMatchObject({ event: "pull.refused", sha: SHA_B, code });
      expect(running()).toBe(`releases/${SHA_A}`);
      expect(existsSync(join(w.root, "releases", SHA_B))).toBe(false);
      expect(bad()).toMatch(new RegExp(`^${SHA_B} ${code} `, "m"));
      expect(restarts()).toHaveLength(1);

      // Next tick: skipped, quietly.
      expect(await pull()).toEqual({ code: 0, events: [] });
      expect(restarts()).toHaveLength(1);
    },
    HEAVY,
  );

  it(
    "refuses the very first release when it isn't signed, and installs nothing",
    async () => {
      await release(SHA_A, 1, { signer: keyPair().privateKey });
      const r = await pull();
      expect(r.code).toBe(1);
      expect(r.events.at(-1)).toMatchObject({ event: "pull.refused", code: "bad-signature" });
      expect(running()).toBeNull();
      expect(restarts()).toEqual([]);
    },
    HEAVY,
  );

  it(
    "doesn't mark anything bad when the bucket or the key is the problem",
    async () => {
      await release(SHA_A, 1);
      w.server.failBucketWith = 503;
      let r = await pull();
      expect(r.code).toBe(75);
      expect(events(r)).toEqual(["pull.transient"]);
      w.server.failBucketWith = undefined;

      rmSync(w.env.GLOBALHOST_PUBLIC_KEY!);
      r = await pull();
      expect(r.code).toBe(1);
      expect(events(r)).toEqual(["pull.error"]);
      expect(bad()).toBe("");
      expect(running()).toBeNull();
    },
    HEAVY,
  );
});

describe("VM puller: post-quantum key and runtime (ADR-0022 §8a)", () => {
  it(
    "won't verify anything with the installed keys swapped or the post-quantum key missing, and marks nothing bad",
    async () => {
      await release(SHA_A, 1);
      const classical = w.env.GLOBALHOST_PUBLIC_KEY!;
      const pq = w.env.GLOBALHOST_PQ_PUBLIC_KEY!;
      const swaps: Array<Record<string, string>> = [
        { GLOBALHOST_PQ_PUBLIC_KEY: classical },
        { GLOBALHOST_PUBLIC_KEY: pq },
        { GLOBALHOST_PUBLIC_KEY: pq, GLOBALHOST_PQ_PUBLIC_KEY: classical },
        { GLOBALHOST_PQ_PUBLIC_KEY: join(w.dir, "missing.pem") },
      ];
      for (const env of swaps) {
        const r = await pull("check", env);
        expect(r.code).toBe(1);
        expect(events(r)).toEqual(["pull.error"]);
      }
      expect(bad()).toBe("");
      expect(running()).toBeNull();
      expect(restarts()).toEqual([]);
    },
    HEAVY,
  );

  it(
    "refuses to run at all on a Node without SLH-DSA, before reading config or touching the release root",
    async () => {
      await release(SHA_A, 1);
      // Node 22 (what the VM ran before) can't import an SLH-DSA key; this preload makes Node 24 behave the same.
      const preload = join(w.dir, "no-slh-dsa.mjs");
      writeFileSync(
        preload,
        [
          'import crypto from "node:crypto";',
          'import { syncBuiltinESMExports } from "node:module";',
          "const real = crypto.createPublicKey;",
          "crypto.createPublicKey = (k, ...rest) => {",
          "  const key = real(k, ...rest);",
          '  if (key.asymmetricKeyType?.startsWith("slh-dsa")) throw new Error("Failed to read asymmetric key");',
          "  return key;",
          "};",
          "syncBuiltinESMExports();",
        ].join("\n"),
      );
      for (const cmd of ["check", "rollback", "pq-key-pem"]) {
        const r = await pull(cmd, { GLOBALHOST_REPO: "not a repo" }, ["--import", preload]);
        expect(r.code).toBe(1);
        expect(r.events).toEqual([
          {
            event: "pull.runtime_unsupported",
            error: "this Node runtime has no SLH-DSA support; the puller needs Node 24 LTS or later and installs nothing until then",
            node: process.versions.node,
          },
        ]);
      }
      expect(existsSync(w.root)).toBe(false);
      expect(restarts()).toEqual([]);
    },
    HEAVY,
  );

  it("turns the key Cloud KMS exports (NIST_PQC, base64) into the PEM it installs, and nothing else", async () => {
    const convert = async (stdin: string) => {
      const child = execFile(process.execPath, [PULLER, "pq-key-pem"], { env: {}, timeout: HEAVY });
      const out = new Promise<{ code: number | null; stdout: string }>((resolve) => {
        let stdout = "";
        child.stdout!.on("data", (d: Buffer) => (stdout += d.toString()));
        child.on("close", (code) => resolve({ code, stdout }));
      });
      child.stdin!.end(stdin);
      return out;
    };
    const ok = await convert(`${w.pq.raw.toString("base64")}\n`);
    expect(ok).toEqual({ code: 0, stdout: w.pq.publicPem });
    for (const bad of ["", "not base64!", Buffer.alloc(31, 1).toString("base64"), Buffer.alloc(1952, 1).toString("base64"), w.key.publicPem]) {
      expect(await convert(bad)).toEqual({ code: 1, stdout: "" });
    }
  });
});

describe("VM puller: broken releases and rollback", () => {
  it(
    "rolls a release that never reports healthy back once, and doesn't retry it",
    async () => {
      await release(SHA_A, 1);
      expect((await pull()).code).toBe(0);

      await release(SHA_B, 2, { previous: SHA_A, broken: true });
      const started = Date.now();
      const r = await pull("check", { GLOBALHOST_HEALTH_TIMEOUT_SECONDS: "2" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
      expect(r.code).toBe(1);
      expect(events(r)).toEqual(["pull.new_release", "pull.switched", "pull.rolled_back"]);
      expect(running()).toBe(`releases/${SHA_A}`);
      expect(bad()).toMatch(new RegExp(`^${SHA_B} unhealthy `, "m"));
      // Restarted into B, then back into A, which is serving again.
      expect(restarts()).toEqual(["restart example.service", "restart example.service", "restart example.service"]);
      expect(readFileSync(w.loaded, "utf8")).toContain(SHA_A);

      // No loop: the same current.json is skipped from now on.
      expect(await pull()).toEqual({ code: 0, events: [] });
      expect(restarts()).toHaveLength(3);

      // The next good release still goes out: its seq is above the bad one's.
      await release(SHA_C, 3, { previous: SHA_B });
      expect((await pull()).code).toBe(0);
      expect(running()).toBe(`releases/${SHA_C}`);
    },
    HEAVY,
  );

  it(
    "takes the owner's rollback to the previous release on disk, and won't reinstall the one rolled back",
    async () => {
      await release(SHA_A, 1);
      expect((await pull()).code).toBe(0);
      await release(SHA_B, 2, { previous: SHA_A });
      expect((await pull()).code).toBe(0);

      const r = await pull("rollback");
      expect(r.code).toBe(0);
      expect(r.events.at(-1)).toMatchObject({ event: "pull.owner_rollback", from: SHA_B, to: SHA_A, healthy: true });
      expect(running()).toBe(`releases/${SHA_A}`);
      expect(bad()).toMatch(new RegExp(`^${SHA_B} owner-rollback `, "m"));
      expect(await pull()).toEqual({ code: 0, events: [] });
      expect(running()).toBe(`releases/${SHA_A}`);
    },
    HEAVY,
  );

  it(
    "keeps a bounded number of releases on disk",
    async () => {
      const shas = [SHA_A, SHA_B, SHA_C, SHA_D];
      for (const [i, sha] of shas.entries()) {
        await release(sha, i + 1);
        expect((await pull("check", { GLOBALHOST_KEEP_RELEASES: "2" })).code).toBe(0);
      }
      expect(readdirSync(join(w.root, "releases")).sort()).toEqual([SHA_C, SHA_D]);
      expect(existsSync(join(w.root, "state", "incoming"))).toBe(false);
    },
    HEAVY,
  );

  it(
    "refuses to run with a malformed config instead of guessing",
    async () => {
      const r = await pull("check", { GLOBALHOST_REPO: "not a repo" });
      expect(r.code).toBe(1);
      expect(r.events).toEqual([{ event: "pull.config_error", error: "GLOBALHOST_REPO is missing or malformed" }]);
      expect(existsSync(w.root)).toBe(false);
    },
    HEAVY,
  );
});

// ── Hand-built archives: what the system tar wouldn't produce, or would need root to. ──

interface Entry {
  name: string;
  /** tar typeflag: 0 file, 1 hardlink, 2 symlink, 3 char device, 4 block device, 5 directory, 6 FIFO, L/x long names. */
  type?: string;
  data?: Buffer | string;
  mode?: number;
  linkname?: string;
  /** Corrupt the header checksum. */
  badChecksum?: boolean;
  /** The ustar prefix field (bytes 345-500). */
  prefix?: string;
  /** Write GNU's "ustar  \0" magic instead of POSIX ustar. */
  gnu?: boolean;
}

function header(e: Entry, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name.slice(0, 100), 0, "utf8");
  h.write(`${(e.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(e.type ?? "0", 156);
  h.write(e.linkname ?? "", 157, "utf8");
  if (e.gnu) h.write("ustar  \0", 257);
  else {
    h.write("ustar\0", 257);
    h.write("00", 263);
  }
  if (e.prefix !== undefined) h.write(e.prefix, 345, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${(e.badChecksum ? sum + 1 : sum).toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

function tgzOf(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    blocks.push(header(e, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function paxRecord(k: string, v: string): string {
  const body = ` ${k}=${v}\n`;
  let len = body.length + 1;
  while (`${len}${body}`.length !== len) len++;
  return `${len}${body}`;
}

const BASE: Entry[] = [
  { name: "package.json", data: "{}" },
  { name: "dist/", type: "5", mode: 0o755 },
  { name: "dist/server/index.js", data: "// ok\n" },
];

describe("VM puller: hostile archives", () => {
  const hostile: Array<[string, Entry[], Record<string, string>?]> = [
    ["an absolute path", [{ name: "/tmp/gh-pull-escape", data: "x" }]],
    ["a .. path", [{ name: "../escape", data: "x" }]],
    ["a .. path inside a name", [{ name: "dist/../../escape", data: "x" }]],
    ["a symlink out of the release", [{ name: "esc", type: "2", linkname: "../../.." }]],
    ["an absolute symlink", [{ name: "passwd", type: "2", linkname: "/etc/passwd" }]],
    [
      "a symlink chain that only escapes once followed",
      [
        { name: "s", type: "2", linkname: "." },
        { name: "t", type: "2", linkname: "s/.." },
      ],
    ],
    [
      "a file written through a symlink",
      [
        { name: "sub/", type: "5" },
        { name: "d", type: "2", linkname: "sub" },
        { name: "d/x.js", data: "x" },
      ],
    ],
    ["a hardlink", [{ name: "h", type: "1", linkname: "package.json" }]],
    ["a character device", [{ name: "null", type: "3" }]],
    ["a block device", [{ name: "sda", type: "4" }]],
    ["a FIFO", [{ name: "pipe", type: "6" }]],
    ["a planted .release.env symlink", [{ name: ".release.env", type: "2", linkname: "dist/server/index.js" }]],
    ["a planted .release.env directory", [{ name: ".release.env/", type: "5" }]],
    ["a planted .globalhost-release.json", [{ name: ".globalhost-release.json", data: "{}" }]],
    ["the same path twice", [{ name: "dist/server/index.js", data: "// again\n" }]],
    ["a bad header checksum", [{ name: "x.js", data: "x", badChecksum: true }]],
    ["a .. path in a pax record", [{ name: "PaxHeader", type: "x", data: paxRecord("path", "../escape") }, { name: "ok.js", data: "x" }]],
    ["an absolute path in a pax record", [{ name: "PaxHeader", type: "x", data: paxRecord("path", "/tmp/gh-pull-escape") }, { name: "ok.js", data: "x" }]],
    ["a NUL in a pax path", [{ name: "PaxHeader", type: "x", data: paxRecord("path", "ok\0.js") }, { name: "ok.js", data: "x" }]],
    ["a pax size record", [{ name: "PaxHeader", type: "x", data: paxRecord("size", "1") }, { name: "ok.js", data: "x" }]],
    ["a .. path in a GNU long name", [{ name: "././@LongLink", type: "L", data: "../escape\0" }, { name: "ok.js", data: "x" }]],
    ["a .. path in the ustar prefix", [{ name: "escape", prefix: "..", data: "x" }]],
    [
      "a symlink, then a directory at the same path",
      [
        { name: "same", type: "2", linkname: "dist" },
        { name: "same/", type: "5" },
      ],
    ],
    [
      "a directory, then a symlink at the same path",
      [
        { name: "same/", type: "5" },
        { name: "same", type: "2", linkname: "dist" },
      ],
    ],
    [
      "nested symlinks that blow up naive resolution",
      [
        { name: "d/", type: "5" },
        { name: "a0", type: "2", linkname: "d" },
        ...Array.from({ length: 39 }, (_, i) => ({ name: `a${i + 1}`, type: "2", linkname: `a${i}/../a${i}` })),
      ],
    ],
    ["more entries than allowed", Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.js`, data: "x" })), { GLOBALHOST_MAX_ENTRIES: "8" }],
    ["more bytes than allowed (a gzip bomb)", [{ name: "zeros.bin", data: Buffer.alloc(3 * 1024 * 1024) }], { GLOBALHOST_MAX_UNPACKED_MB: "2" }],
  ];

  it.each(hostile)(
    "refuses %s and leaves nothing behind",
    async (_name, extra, env = {}) => {
      await release(SHA_A, 1);
      const started = Date.now();
      expect((await pull()).code).toBe(0);

      await release(SHA_B, 2, { tgz: tgzOf([...BASE, ...extra]) });
      const r = await pull("check", env);
      expect(r.code).toBe(1);
      expect(r.events.at(-1)).toMatchObject({ event: "pull.refused", sha: SHA_B, code: "bad-archive" });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(running()).toBe(`releases/${SHA_A}`);
      expect(readdirSync(join(w.root, "releases"))).toEqual([SHA_A]);
      expect(bad()).toMatch(new RegExp(`^${SHA_B} bad-archive `, "m"));
      expect(existsSync("/tmp/gh-pull-escape")).toBe(false);
      expect(existsSync(join(w.root, "escape"))).toBe(false);
      expect(restarts()).toHaveLength(1);
      // Not retried.
      expect(await pull("check", env)).toEqual({ code: 0, events: [] });
    },
    HEAVY,
  );

  it(
    "accepts symlinks that stay inside, long names, and strips setuid/setgid bits",
    async () => {
      const long = `node_modules/${"x".repeat(120)}/index.js`;
      const paxName = `node_modules/${"p".repeat(130)}.js`;
      await release(SHA_A, 1, {
        tgz: tgzOf([
          ...BASE,
          { name: "dist/link.js", type: "2", linkname: "server/index.js" },
          { name: "node_modules/.bin/", type: "5" },
          { name: "node_modules/.bin/tool", type: "2", linkname: "../../dist/server/index.js" },
          { name: "dist/suid", data: "#!/bin/sh\n", mode: 0o6755 },
          { name: "dist/sgid-dir/", type: "5", mode: 0o2775 },
          { name: "././@LongLink", type: "L", data: `${long}\0` },
          { name: "truncated", data: "long\n" },
          { name: "PaxHeader", type: "x", data: paxRecord("path", paxName) },
          { name: "ignored", data: "pax\n" },
          { name: "prefixed.js", prefix: "dist/sub", data: "prefixed\n" },
          // GNU headers reuse the prefix bytes; they must not be read as a path.
          { name: "gnu.js", prefix: "evil/..", gnu: true, data: "gnu\n" },
        ]),
      });
      const r = await pull();
      expect(r.code).toBe(0);
      const cur = join(w.root, "current");
      expect(readlinkSync(join(cur, "dist", "link.js"))).toBe("server/index.js");
      expect(readFileSync(join(cur, "node_modules", ".bin", "tool"), "utf8")).toBe("// ok\n");
      expect(statSync(join(cur, "dist", "suid")).mode & 0o7777).toBe(0o755);
      expect(statSync(join(cur, "dist", "sgid-dir")).mode & 0o7000).toBe(0);
      expect(readFileSync(join(cur, long), "utf8")).toBe("long\n");
      expect(readFileSync(join(cur, paxName), "utf8")).toBe("pax\n");
      expect(existsSync(join(cur, "truncated"))).toBe(false);
      expect(readFileSync(join(cur, "dist", "sub", "prefixed.js"), "utf8")).toBe("prefixed\n");
      expect(readFileSync(join(cur, "gnu.js"), "utf8")).toBe("gnu\n");
      expect(readFileSync(join(cur, ".release.env"), "utf8")).toBe(`GLOBALHOST_RELEASE_COMMIT=${SHA_A}\n`);
    },
    HEAVY,
  );
});

describe("VM puller: interrupted installs", () => {
  /** What a run killed after unpacking B (and raising high-water) leaves behind. */
  async function interruptedAt(opts: { broken: boolean; switched: boolean; highWater?: string }) {
    await release(SHA_A, 1);
    expect((await pull()).code).toBe(0);
    const dir = join(w.root, "releases", SHA_B);
    mkdirSync(join(dir, "dist", "server"), { recursive: true });
    writeFileSync(join(dir, ".release.env"), `GLOBALHOST_RELEASE_COMMIT=${SHA_B}\n`);
    if (opts.broken) writeFileSync(join(dir, "BROKEN"), "");
    writeFileSync(join(w.root, "state", "pending"), `${JSON.stringify({ sha: SHA_B, seq: 2, previous: SHA_A })}\n`);
    writeFileSync(join(w.root, "state", "high-water"), opts.highWater ?? "2\n");
    if (opts.switched) {
      rmSync(join(w.root, "current"));
      symlinkSync(`releases/${SHA_B}`, join(w.root, "current"));
    }
  }

  it(
    "health-checks a release a killed run had switched to, and keeps it when healthy",
    async () => {
      await interruptedAt({ broken: false, switched: true });
      const r = await pull();
      expect(r.code).toBe(0);
      expect(events(r)).toEqual(["pull.resume_pending", "pull.switched", "pull.released"]);
      expect(running()).toBe(`releases/${SHA_B}`);
      expect(existsSync(join(w.root, "state", "pending"))).toBe(false);
    },
    HEAVY,
  );

  it(
    "raises a stale high-water mark when finishing an interrupted install, so the older release can't be replayed",
    async () => {
      await interruptedAt({ broken: false, switched: false, highWater: "1\n" });
      expect((await pull()).code).toBe(0);
      expect(readFileSync(join(w.root, "state", "high-water"), "utf8")).toBe("2\n");
      // A's still-valid signed release, pointed at again: refused as not newer.
      await release(SHA_A, 1);
      const r = await pull();
      expect(r.events.at(-1)).toMatchObject({ event: "pull.refused", sha: SHA_A, code: "not-newer" });
    },
    HEAVY,
  );

  it(
    "clears a temp tree and download left by a run killed mid-unpack",
    async () => {
      await release(SHA_A, 1);
      expect((await pull()).code).toBe(0);
      mkdirSync(join(w.root, "releases", `.${SHA_B}.tmp`, "dist"), { recursive: true });
      writeFileSync(join(w.root, "releases", `.${SHA_B}.tmp`, "dist", "big.bin"), Buffer.alloc(1024));
      mkdirSync(join(w.root, "state", "incoming"), { recursive: true });
      writeFileSync(join(w.root, "state", "incoming", "release.tgz"), "partial");
      expect(await pull()).toEqual({ code: 0, events: [] });
      expect(readdirSync(join(w.root, "releases"))).toEqual([SHA_A]);
      expect(existsSync(join(w.root, "state", "incoming"))).toBe(false);
    },
    HEAVY,
  );

  it(
    "rolls back a release a killed run left unchecked when it isn't healthy, and never retries it",
    async () => {
      await interruptedAt({ broken: true, switched: false });
      const r = await pull("check", { GLOBALHOST_HEALTH_TIMEOUT_SECONDS: "2" });
      expect(r.code).toBe(1);
      expect(events(r)).toEqual(["pull.resume_pending", "pull.switched", "pull.rolled_back"]);
      expect(running()).toBe(`releases/${SHA_A}`);
      expect(bad()).toMatch(new RegExp(`^${SHA_B} unhealthy `, "m"));
      expect(existsSync(join(w.root, "state", "pending"))).toBe(false);
    },
    HEAVY,
  );
});
