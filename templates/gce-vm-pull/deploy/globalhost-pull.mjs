#!/usr/bin/env node
// globalhost `gce-vm-pull` puller (ADR-0022 §9; docs/PROFILES.md §3). Rendered into a product repo's `deploy/` by the
// gce-vm-pull adapter and installed on the VM once by the owner. Releases never update it: a release can't change the
// code that decides whether to trust a release.
//
// `<product>-pull.timer` runs `node globalhost-pull.mjs check` as root every minute. When the bucket's `current.json`
// names a commit that isn't running and isn't in `state/bad-releases`, it:
//   1. downloads `releases/<sha>/manifest.json`, `manifest.sig` and `manifest.sig.slhdsa` and requires both
//      signatures to verify, each against its own public key installed on the VM: ECDSA P-256 / SHA-256, and
//      post-quantum SLH-DSA-SHA2-128s (FIPS 205, hash-based; ADR-0022 §8a). Forging a release takes breaking both;
//      a missing or failing signature of either kind refuses it;
//   2. checks the signed repo and SHA equal `current.json`'s and the configured repo, and the signed sequence number is
//      higher than any this VM has installed (a replayed older release is refused);
//   3. downloads `release.tgz` and checks its SHA-256 equals the signed one;
//   4. unpacks it to `releases/<sha>` with its own tar reader: regular files, directories and symlinks that stay
//      inside the release only, no setuid/setgid bits, bounded size and entry count. Anything else (devices, hardlinks,
//      FIFOs, `..`, absolute paths, escaping symlinks, the puller's own file names) refuses the release;
//      then points the `current` symlink at it and restarts `<product>.service`;
//   5. waits up to 60 s for the app's health endpoint to report the new commit. If it doesn't, it points `current` back
//      at the previous release, restarts again and appends the SHA to `bad-releases`, so it's never retried.
// A refused release is appended to `bad-releases` too. Network errors exit 75 and are retried on the next tick.
// A `state/pending` marker spans steps 4-5: a run killed part-way is finished (health-checked or rolled back) by the
// next one, so a release is never left running unchecked.
//
// `node globalhost-pull.mjs rollback` (owner, over SSH) is the one path back to an older release: it marks the running
// release bad and points `current` at the newest earlier release still on disk.
//
// `node globalhost-pull.mjs pq-key-pem < key.b64` (owner, once) turns the SLH-DSA key's public half as Cloud KMS
// exports it (`publicKey.data` for `publicKeyFormat=NIST_PQC`: base64 of the raw 32-byte key) into the PEM file the
// puller reads. It reads no file and makes no network call.
//
// Needs Node 24 LTS or later: older Node has no SLH-DSA, and the puller then refuses to run (`runtime_unsupported`)
// rather than accept a release on one signature.
//
// Single dependency-free file on purpose: the VM already runs Node for the app, and Node gives strict JSON parsing,
// streaming SHA-256 and signature verification in-process. A shell script would need jq and openssl and quote every
// value. It writes only under the release root; app data (/var/lib/<product>) and secrets (/etc/<product>) are never
// touched. Logs are JSON lines on stdout (journald); they carry SHAs and codes, never tokens.
import { execFile } from "node:child_process";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const PRODUCT = /^[a-z][a-z0-9-]{0,18}[a-z0-9]$/;
const BUCKET = /^[a-z0-9][a-z0-9_.-]{1,61}[a-z0-9]$/;
const SMALL_MAX = 64 * 1024;
const TARBALL_MAX = 512 * 1024 * 1024;
const LOCK_STALE_MS = 15 * 60_000;
/** Names the puller writes into every release; an archive may not carry them at its top level. */
const RESERVED = new Set([".release.env", ".globalhost-release.json"]);
/** Pax / GNU long-name records are a few hundred bytes; anything much larger isn't one. */
const META_MAX = 1024 * 1024;
/**
 * Path components walked while resolving one symlink, and across all of them. Nested links can make naive resolution
 * exponential (`aK -> a(K-1)/../a(K-1)`); past the budget the archive is refused instead of running for days.
 */
const RESOLVE_STEPS_PER_LINK = 10_000;
const RESOLVE_STEPS_TOTAL = 5_000_000;
const HISTORY_MAX = 50;
/** Exit code for a failure worth retrying on the next tick (EX_TEMPFAIL). */
const TEMPFAIL = 75;
/**
 * DER SubjectPublicKeyInfo header for SLH-DSA-SHA2-128s (RFC 9909, OID 2.16.840.1.101.3.4.3.20), then a 32-byte BIT
 * STRING: the FIPS 205 public key. Same bytes as the adapter's SLH_DSA_SHA2_128S_SPKI_PREFIX.
 */
const SLH_DSA_SPKI_PREFIX = Buffer.from("3030300b0609608648016503040314032100", "hex");
const SLH_DSA_KEY_TYPE = "slh-dsa-sha2-128s";
const SLH_DSA_PUBLIC_KEY_BYTES = 32;
const RUNTIME_UNSUPPORTED = "this Node runtime has no SLH-DSA support; the puller needs Node 24 LTS or later and installs nothing until then";

/** A release that will never be accepted: the SHA goes to bad-releases. `code` is fixed text. */
class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
/** Worth retrying: the network, the metadata server or the bucket. */
class Transient extends Error {}

function log(event, fields = {}) {
  process.stdout.write(`${JSON.stringify({ event: `pull.${event}`, ...fields })}\n`);
}

function intEnv(env, name, dflt, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === "") return dflt;
  if (!/^[0-9]{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return Number(raw);
}

function need(env, name, pattern) {
  const v = env[name] ?? "";
  if (!pattern.test(v)) throw new Error(`${name} is missing or malformed`);
  return v;
}

function httpUrl(env, name, dflt) {
  const raw = env[name] || dflt;
  if (!raw) throw new Error(`${name} is not set`);
  const u = new URL(raw);
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) throw new Error(`${name} must be an http(s) URL without credentials`);
  return raw.replace(/\/$/, "");
}

export function loadConfig(env) {
  const product = need(env, "GLOBALHOST_PRODUCT", PRODUCT);
  return {
    product,
    repo: need(env, "GLOBALHOST_REPO", REPO),
    bucket: need(env, "GLOBALHOST_BUCKET", BUCKET),
    publicKey: env.GLOBALHOST_PUBLIC_KEY || `/etc/${product}/release-signing.pem`,
    pqPublicKey: env.GLOBALHOST_PQ_PUBLIC_KEY || `/etc/${product}/release-signing-slhdsa.pem`,
    root: env.GLOBALHOST_RELEASE_ROOT || `/opt/${product}`,
    service: `${product}.service`,
    healthUrl: httpUrl(env, "GLOBALHOST_HEALTH_URL"),
    healthTimeoutMs: intEnv(env, "GLOBALHOST_HEALTH_TIMEOUT_SECONDS", 60, 1, 600) * 1000,
    keep: intEnv(env, "GLOBALHOST_KEEP_RELEASES", 5, 2, 50),
    // Unpacked size (MiB) and entry count; above either the archive is refused, not retried (a gzip bomb stays one).
    maxUnpackedBytes: intEnv(env, "GLOBALHOST_MAX_UNPACKED_MB", 2048, 1, 16384) * 1024 * 1024,
    maxEntries: intEnv(env, "GLOBALHOST_MAX_ENTRIES", 200_000, 1, 2_000_000),
    // Transport only: whatever these endpoints serve still has to pass the signature check.
    gcsApi: httpUrl(env, "GLOBALHOST_GCS_API", "https://storage.googleapis.com"),
    metadataUrl: httpUrl(env, "GLOBALHOST_METADATA_URL", "http://metadata.google.internal"),
  };
}

const p = (cfg, ...parts) => path.join(cfg.root, ...parts);
const releaseDir = (cfg, sha) => p(cfg, "releases", sha);

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

const badReleases = (cfg) => new Set(readLines(p(cfg, "state", "bad-releases")).map((l) => l.split(/\s/)[0]).filter((s) => SHA.test(s)));
const history = (cfg) => readLines(p(cfg, "state", "history")).filter((s) => SHA.test(s));

function markBad(cfg, sha, code) {
  fs.appendFileSync(p(cfg, "state", "bad-releases"), `${sha} ${code} ${new Date().toISOString()}\n`);
}

function appendHistory(cfg, sha) {
  const h = [...history(cfg).filter((s) => s !== sha), sha].slice(-HISTORY_MAX);
  writeAtomic(p(cfg, "state", "history"), `${h.join("\n")}\n`);
}

function highWater(cfg) {
  const raw = readLines(p(cfg, "state", "high-water"))[0];
  if (raw === undefined) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) throw new Error("state/high-water is malformed; refusing to guess");
  return Number(raw);
}

function writeAtomic(file, body) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, file);
}

/** The running release: `current` → `releases/<sha>`, or null. */
function runningSha(cfg) {
  try {
    const m = /^releases\/([0-9a-f]{40})$/.exec(fs.readlinkSync(p(cfg, "current")));
    return m ? m[1] : null;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/** Atomically repoints `current` (rename over the old link). */
function switchTo(cfg, sha) {
  const tmp = p(cfg, "current.tmp");
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(`releases/${sha}`, tmp);
  fs.renameSync(tmp, p(cfg, "current"));
}

function strictKeys(o, keys) {
  return o !== null && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join(",") === [...keys].sort().join(",");
}

const isSeq = (n) => Number.isSafeInteger(n) && n >= 1;

/** `current.json`: `{ repo, sha, seq }`, nothing else. Unsigned: only a pointer to the signed manifest. */
export function parsePointer(buf) {
  let o;
  try {
    o = JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
  if (!strictKeys(o, ["repo", "sha", "seq"]) || typeof o.repo !== "string" || typeof o.sha !== "string" || !SHA.test(o.sha) || !isSeq(o.seq)) return null;
  return o;
}

/** The signed manifest: `{ v: 1, repo, sha, sha256, seq, previous }`, nothing else. */
export function parseManifest(buf) {
  let o;
  try {
    o = JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
  if (!strictKeys(o, ["v", "repo", "sha", "sha256", "seq", "previous"]) || o.v !== 1) return null;
  if (typeof o.repo !== "string" || !REPO.test(o.repo) || typeof o.sha !== "string" || !SHA.test(o.sha)) return null;
  if (typeof o.sha256 !== "string" || !SHA256.test(o.sha256) || !isSeq(o.seq)) return null;
  if (o.previous !== null && (typeof o.previous !== "string" || !SHA.test(o.previous))) return null;
  return o;
}

function loadPublicKey(cfg) {
  const key = createPublicKey(fs.readFileSync(cfg.publicKey));
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("the installed release key isn't an EC P-256 public key");
  }
  return key;
}

function loadPqPublicKey(cfg) {
  const key = createPublicKey(fs.readFileSync(cfg.pqPublicKey));
  if (key.asymmetricKeyType !== SLH_DSA_KEY_TYPE) throw new Error("the installed post-quantum release key isn't an SLH-DSA-SHA2-128s public key");
  return key;
}

/** An SLH-DSA-SHA2-128s public key from its raw FIPS 205 bytes, or null. */
function slhDsaKeyFromRaw(raw) {
  if (raw.length !== SLH_DSA_PUBLIC_KEY_BYTES) return null;
  try {
    const key = createPublicKey({ key: Buffer.concat([SLH_DSA_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    return key.asymmetricKeyType === SLH_DSA_KEY_TYPE ? key : null;
  } catch {
    return null;
  }
}

/** Whether this Node can verify SLH-DSA at all (Node 24 LTS can; 22 can't). */
export function slhDsaSupported() {
  return slhDsaKeyFromRaw(Buffer.alloc(SLH_DSA_PUBLIC_KEY_BYTES, 1)) !== null;
}

/** Verifies `sig` over `data`; any error (a malformed signature, a mismatched key type) is a failed check. */
function verifies(alg, data, key, sig) {
  try {
    return verifySignature(alg, data, key, sig);
  } catch {
    return false;
  }
}

async function metadataToken(cfg) {
  let r;
  try {
    r = await fetch(`${cfg.metadataUrl}/computeMetadata/v1/instance/service-accounts/default/token`, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new Transient(`metadata token: ${e.name}`);
  }
  if (!r.ok) throw new Transient(`metadata token: HTTP ${r.status}`);
  const body = await r.json().catch(() => ({}));
  if (typeof body.access_token !== "string" || body.access_token === "") throw new Transient("metadata token: unreadable");
  return body.access_token;
}

async function gcsGet(cfg, token, name) {
  const url = `${cfg.gcsApi}/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o/${encodeURIComponent(name)}?alt=media`;
  let r;
  try {
    r = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(300_000) });
  } catch (e) {
    throw new Transient(`get ${name}: ${e.name}`);
  }
  if (r.status === 404) {
    await r.body?.cancel();
    return null;
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw new Transient(`get ${name}: HTTP ${r.status}`);
  }
  return r;
}

async function getSmall(cfg, token, name) {
  const r = await gcsGet(cfg, token, name);
  if (!r) return null;
  if (Number(r.headers.get("content-length") ?? 0) > SMALL_MAX) {
    await r.body?.cancel();
    throw new Refusal("oversized-object");
  }
  let buf;
  try {
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    throw new Transient(`get ${name}: ${e.name}`);
  }
  if (buf.length > SMALL_MAX) throw new Refusal("oversized-object");
  return buf;
}

/** Streams the tarball to `file`, returning its SHA-256, or null when it doesn't exist. */
async function download(cfg, token, name, file) {
  const r = await gcsGet(cfg, token, name);
  if (!r) return null;
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > TARBALL_MAX) return cb(new Refusal("oversized-tarball"));
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(r.body), meter, fs.createWriteStream(file, { mode: 0o600 }));
  } catch (e) {
    if (e instanceof Refusal) throw e;
    throw new Transient(`download ${name}: ${e.name}`);
  }
  return hash.digest("hex");
}

/** Every check that decides whether this release is trusted. Throws Refusal for anything that won't change. */
async function fetchAndVerify(cfg, keys, token, ptr) {
  if (ptr.repo !== cfg.repo) throw new Refusal("wrong-repo");
  const manifestBytes = await getSmall(cfg, token, `releases/${ptr.sha}/manifest.json`);
  const sig = await getSmall(cfg, token, `releases/${ptr.sha}/manifest.sig`);
  const pqSig = await getSmall(cfg, token, `releases/${ptr.sha}/manifest.sig.slhdsa`);
  if (!manifestBytes || !sig) throw new Refusal("unsigned");
  if (!pqSig) throw new Refusal("unsigned-pq");
  // Both, each against its own key: neither signature alone is enough.
  if (!verifies("sha256", manifestBytes, keys.classical, sig)) throw new Refusal("bad-signature");
  if (!verifies(null, manifestBytes, keys.pq, pqSig)) throw new Refusal("bad-pq-signature");
  const m = parseManifest(manifestBytes);
  if (!m) throw new Refusal("bad-manifest");
  if (m.repo !== cfg.repo || m.repo !== ptr.repo) throw new Refusal("wrong-repo");
  if (m.sha !== ptr.sha) throw new Refusal("wrong-sha");
  if (m.seq !== ptr.seq) throw new Refusal("wrong-seq");
  // Monotonic: never install a release older than (or as old as) one this VM already took. The owner's way back is
  // `rollback`, which works only from releases on disk.
  const hw = highWater(cfg);
  if (hw !== null && m.seq <= hw) throw new Refusal("not-newer");

  const incoming = p(cfg, "state", "incoming");
  fs.rmSync(incoming, { recursive: true, force: true });
  fs.mkdirSync(incoming, { recursive: true, mode: 0o700 });
  const tarball = path.join(incoming, "release.tgz");
  const digest = await download(cfg, token, `releases/${ptr.sha}/release.tgz`, tarball);
  if (digest === null) throw new Refusal("missing-tarball");
  if (digest !== m.sha256) throw new Refusal("tarball-hash");
  return { manifest: m, manifestBytes, tarball };
}

/** Pulls exact byte counts out of the decompressed stream, refusing past the unpacked-size cap. */
class ByteReader {
  constructor(stream, max) {
    this.it = stream[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
    this.total = 0;
    this.max = max;
  }
  async fill(n) {
    while (this.buf.length < n) {
      const { value, done } = await this.it.next();
      if (done) return false;
      this.total += value.length;
      if (this.total > this.max) throw new Refusal("bad-archive");
      this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    }
    return true;
  }
  async take(n) {
    if (!(await this.fill(n))) throw new Refusal("bad-archive");
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  /** Up to `max` bytes (at least one), for streaming a file's content. */
  async takeSome(max) {
    if (!(await this.fill(1))) throw new Refusal("bad-archive");
    return this.take(Math.min(max, this.buf.length));
  }
}

const field = (h, off, len) => {
  const raw = h.subarray(off, off + len);
  const nul = raw.indexOf(0);
  return (nul === -1 ? raw : raw.subarray(0, nul)).toString("utf8");
};

function octal(h, off, len) {
  // Base-256 (high bit set) is only for sizes over 8 GiB: never a release.
  if (h[off] & 0x80) throw new Refusal("bad-archive");
  const t = field(h, off, len).trim();
  if (!/^[0-7]{1,12}$/.test(t)) throw new Refusal("bad-archive");
  return parseInt(t, 8);
}

function checksumOk(h) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return octal(h, 148, 8) === sum;
}

/** `len key=value\n` records; only path and linkpath matter. */
function parsePax(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    if (sp === -1) throw new Refusal("bad-archive");
    const len = Number(buf.subarray(i, sp).toString("ascii"));
    if (!Number.isSafeInteger(len) || len <= sp - i || i + len > buf.length) throw new Refusal("bad-archive");
    const rec = buf.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq === -1) throw new Refusal("bad-archive");
    const k = rec.slice(0, eq);
    // A pax size would change how much data follows the header; nothing legitimate here needs it.
    if (k === "size") throw new Refusal("bad-archive");
    if (k === "path" || k === "linkpath") out[k] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** A member name as release-relative segments; refuses absolute paths and `..`. Empty for the archive root. */
function segments(name) {
  if (name.startsWith("/") || name.includes("\0")) throw new Refusal("bad-archive");
  const parts = name.split("/").filter((x) => x !== "" && x !== ".");
  if (parts.includes("..")) throw new Refusal("bad-archive");
  return parts;
}

/**
 * Where `rel` lands once every symlink in the release is followed, as a release-relative path, or null if it leaves
 * the release, loops, or spends more than its share of `budget` (`{ link, total }` steps left).
 */
function resolveInside(rel, links, budget, depth = 0) {
  if (depth > 40) return null;
  const stack = [];
  for (const part of rel.split("/")) {
    if (--budget.link < 0 || --budget.total < 0) return null;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
    const target = links.get(stack.join("/"));
    if (target === undefined) continue;
    if (target.startsWith("/")) return null;
    stack.pop();
    const r = resolveInside(stack.length ? `${stack.join("/")}/${target}` : target, links, budget, depth + 1);
    if (r === null) return null;
    stack.length = 0;
    if (r !== "") stack.push(...r.split("/"));
  }
  return stack.join("/");
}

/**
 * Extracts the (signed) tarball into `dest` with nothing but regular files, directories and symlinks. Never writes
 * through a symlink: an entry under one, or a second entry at the same path, refuses the archive, and symlink targets
 * are checked against the finished tree before anything can follow them. Modes are 0755/0644 only.
 */
async function extract(cfg, tarball, dest) {
  const gunzip = createGunzip();
  const source = fs.createReadStream(tarball);
  source.on("error", (e) => gunzip.destroy(e));
  source.pipe(gunzip);
  try {
    await extractFrom(cfg, new ByteReader(gunzip, cfg.maxUnpackedBytes), dest);
  } finally {
    source.destroy();
    gunzip.destroy();
  }
}

async function extractFrom(cfg, r, dest) {
  const links = new Map();
  const seen = new Map(); // path -> "dir" | "file" | "link"
  let entries = 0;
  let longName;
  let longLink;
  let pax = {};
  const skip = async (size) => {
    const total = size + ((512 - (size % 512)) % 512);
    for (let left = total; left > 0; ) left -= (await r.takeSome(Math.min(left, 65536))).length;
  };
  // An entry may only sit under directories: never under a symlink (how a write would escape) or a file.
  const underLink = (parts) =>
    parts.some((_, i) => {
      const kind = i > 0 ? seen.get(parts.slice(0, i).join("/")) : "dir";
      return kind === "link" || kind === "file";
    });
  const makeParents = (parts) => {
    for (let i = 1; i < parts.length; i++) {
      const rel = parts.slice(0, i).join("/");
      if (seen.get(rel) === "dir") continue;
      fs.mkdirSync(path.join(dest, rel), { mode: 0o755 });
      seen.set(rel, "dir");
    }
  };
  for (;;) {
    const h = await r.take(512);
    if (h.every((b) => b === 0)) break;
    if (!checksumOk(h)) throw new Refusal("bad-archive");
    if (++entries > cfg.maxEntries) throw new Refusal("bad-archive");
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
    const size = octal(h, 124, 12);
    if (type === "L" || type === "K" || type === "x" || type === "g") {
      if (size > META_MAX) throw new Refusal("bad-archive");
      const data = (await r.take(size + ((512 - (size % 512)) % 512))).subarray(0, size);
      if (type === "L") longName = field(data, 0, data.length);
      else if (type === "K") longLink = field(data, 0, data.length);
      else if (type === "x") pax = parsePax(data);
      continue;
    }
    // The prefix field means a path prefix only in POSIX ustar; GNU headers ("ustar  ") use those bytes for other things.
    const prefix = h.subarray(257, 263).equals(Buffer.from("ustar\0", "latin1")) ? field(h, 345, 155) : "";
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
    const linkname = pax.linkpath ?? longLink ?? field(h, 157, 100);
    longName = longLink = undefined;
    pax = {};
    const parts = segments(name);
    const rel = parts.join("/");
    if (parts.length === 0) {
      if (type !== "5") throw new Refusal("bad-archive");
      await skip(size);
      continue;
    }
    if (parts.length === 1 && RESERVED.has(parts[0])) throw new Refusal("bad-archive");
    if (underLink(parts)) throw new Refusal("bad-archive");
    const existing = seen.get(rel);
    const target = path.join(dest, rel);
    if (type === "5") {
      if (existing !== undefined && existing !== "dir") throw new Refusal("bad-archive");
      makeParents(parts);
      if (existing === undefined) fs.mkdirSync(target, { mode: 0o755 });
      seen.set(rel, "dir");
      await skip(size);
    } else if (type === "0" || type === "7") {
      if (existing !== undefined) throw new Refusal("bad-archive");
      makeParents(parts);
      // O_EXCL: never through a link, never over something already there. Executable bit kept; setuid/setgid never.
      const fd = fs.openSync(target, "wx", (octal(h, 100, 8) & 0o111) !== 0 ? 0o755 : 0o644);
      try {
        for (let left = size; left > 0; ) {
          const chunk = await r.takeSome(Math.min(left, 65536));
          fs.writeSync(fd, chunk);
          left -= chunk.length;
        }
      } finally {
        fs.closeSync(fd);
      }
      seen.set(rel, "file");
      const pad = (512 - (size % 512)) % 512;
      if (pad) await r.take(pad);
    } else if (type === "2") {
      if (existing !== undefined || linkname === "" || linkname.includes("\0")) throw new Refusal("bad-archive");
      makeParents(parts);
      fs.symlinkSync(linkname, target);
      links.set(rel, linkname);
      seen.set(rel, "link");
      await skip(size);
    } else {
      // Hardlinks, character and block devices, FIFOs, and anything unknown.
      throw new Refusal("bad-archive");
    }
  }
  // Every symlink must land inside the release, judged with all of them known.
  const budget = { link: 0, total: RESOLVE_STEPS_TOTAL };
  for (const [rel, target] of links) {
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    budget.link = RESOLVE_STEPS_PER_LINK;
    if (target.startsWith("/") || resolveInside(dir ? `${dir}/${target}` : target, links, budget) === null) throw new Refusal("bad-archive");
  }
}

async function unpack(cfg, sha, tarball, manifestBytes) {
  const dest = releaseDir(cfg, sha);
  const tmp = p(cfg, "releases", `.${sha}.tmp`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { mode: 0o755 });
  try {
    await extract(cfg, tarball, tmp);
    // Written by the puller, not the build: the unit loads it, so the app reports the commit it was started from.
    // O_EXCL, and the archive can't carry these names, so neither write can follow something the archive planted.
    fs.writeFileSync(path.join(tmp, ".release.env"), `GLOBALHOST_RELEASE_COMMIT=${sha}\n`, { mode: 0o644, flag: "wx" });
    fs.writeFileSync(path.join(tmp, ".globalhost-release.json"), manifestBytes, { mode: 0o644, flag: "wx" });
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (e instanceof Refusal || e instanceof Transient) throw e;
    // A full disk is the VM's problem, not the release's; anything else about this archive won't change by retrying.
    if (e?.code === "ENOSPC") throw new Transient("unpack: ENOSPC");
    throw new Refusal("bad-archive");
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
}

async function restart(cfg) {
  try {
    await exec("systemctl", ["restart", cfg.service], { timeout: 120_000 });
    return true;
  } catch (e) {
    log("restart_failed", { service: cfg.service, code: typeof e.code === "number" ? e.code : undefined });
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls the health endpoint until it reports `sha` or the window closes. */
async function healthy(cfg, sha) {
  const deadline = Date.now() + cfg.healthTimeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    try {
      const r = await fetch(cfg.healthUrl, { redirect: "error", signal: AbortSignal.timeout(Math.min(5_000, left)) });
      if (r.ok) {
        const text = await r.text();
        if (text.length <= 1024) {
          const body = JSON.parse(text);
          if (strictKeys(body, ["commit"]) && body.commit === sha) return true;
        }
      } else {
        await r.body?.cancel();
      }
    } catch {
      // not up yet
    }
    await sleep(Math.min(1_000, Math.max(0, deadline - Date.now())));
  }
}

/** Keeps the newest `keep` installed releases plus whatever is running; deletes the rest and stale temp files. */
function prune(cfg) {
  const keep = new Set(history(cfg).slice(-cfg.keep));
  const running = runningSha(cfg);
  if (running) keep.add(running);
  for (const name of fs.readdirSync(p(cfg, "releases"))) {
    const sha = SHA.test(name) ? name : /^\.([0-9a-f]{40})\.tmp$/.exec(name)?.[1];
    if (!sha) continue;
    if (SHA.test(name) && keep.has(name)) continue;
    fs.rmSync(p(cfg, "releases", name), { recursive: true, force: true });
    log("pruned", { sha });
  }
  fs.rmSync(p(cfg, "state", "incoming"), { recursive: true, force: true });
}

const pendingFile = (cfg) => p(cfg, "state", "pending");

/** Switches to `sha`, restarts and health-checks it; keeps it, or goes back to `previous` and never retries it. */
async function finishInstall(cfg, sha, seq, previous) {
  // Never run a release whose seq the replay guard doesn't cover.
  const hw = highWater(cfg);
  if (hw === null || hw < seq) writeAtomic(p(cfg, "state", "high-water"), `${seq}\n`);
  if (runningSha(cfg) !== sha) switchTo(cfg, sha);
  log("switched", { sha, seq, previous });
  if ((await restart(cfg)) && (await healthy(cfg, sha))) {
    appendHistory(cfg, sha);
    fs.rmSync(pendingFile(cfg), { force: true });
    prune(cfg);
    log("released", { sha, seq });
    return 0;
  }
  // Broken: back to the previous release once, and never try this one again.
  markBad(cfg, sha, "unhealthy");
  if (previous && fs.existsSync(releaseDir(cfg, previous))) {
    switchTo(cfg, previous);
    await restart(cfg);
    log("rolled_back", { sha, to: previous });
  } else {
    fs.rmSync(p(cfg, "current"), { force: true });
    log("unhealthy_no_previous", { sha });
  }
  fs.rmSync(pendingFile(cfg), { force: true });
  return 1;
}

async function install(cfg, release, previous) {
  const { manifest: m } = release;
  await unpack(cfg, m.sha, release.tarball, release.manifestBytes);
  // Raised first, before the pending marker and the switch, so no kill point leaves the replay guard behind.
  writeAtomic(p(cfg, "state", "high-water"), `${m.seq}\n`);
  // From here until it's kept or rolled back, a killed run is finished by the next one.
  writeAtomic(pendingFile(cfg), `${JSON.stringify({ sha: m.sha, seq: m.seq, previous })}\n`);
  return finishInstall(cfg, m.sha, m.seq, previous);
}

/** A run that died between unpacking and its health check left `state/pending`: finish it before anything else. */
async function resumePending(cfg) {
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(pendingFile(cfg), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    pending = null;
  }
  const ok =
    strictKeys(pending, ["sha", "seq", "previous"]) &&
    SHA.test(pending.sha) &&
    isSeq(pending.seq) &&
    (pending.previous === null || SHA.test(pending.previous)) &&
    fs.existsSync(releaseDir(cfg, pending.sha));
  if (!ok) {
    // Nothing usable to finish; whatever `current` points at stays, and the next tick starts over.
    fs.rmSync(pendingFile(cfg), { force: true });
    log("pending_discarded");
    return null;
  }
  log("resume_pending", { sha: pending.sha });
  return finishInstall(cfg, pending.sha, pending.seq, pending.previous);
}

async function check(cfg) {
  const resumed = await resumePending(cfg);
  if (resumed !== null) return resumed;
  const keys = { classical: loadPublicKey(cfg), pq: loadPqPublicKey(cfg) };
  const token = await metadataToken(cfg);
  const raw = await getSmall(cfg, token, "current.json");
  if (!raw) {
    log("no_release");
    return 0;
  }
  const ptr = parsePointer(raw);
  if (!ptr) {
    log("bad_pointer");
    return 1;
  }
  const running = runningSha(cfg);
  if (ptr.sha === running || badReleases(cfg).has(ptr.sha)) return 0;
  log("new_release", { sha: ptr.sha, seq: ptr.seq, running });
  try {
    const release = await fetchAndVerify(cfg, keys, token, ptr);
    return await install(cfg, release, running);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    markBad(cfg, ptr.sha, e.code);
    fs.rmSync(p(cfg, "state", "incoming"), { recursive: true, force: true });
    log("refused", { sha: ptr.sha, code: e.code });
    return 1;
  }
}

/** Owner action: mark the running release bad and go back to the newest earlier release on disk. */
async function rollback(cfg) {
  const running = runningSha(cfg);
  if (!running) throw new Error("nothing is running");
  const bad = badReleases(cfg);
  const target = history(cfg)
    .filter((s) => s !== running && !bad.has(s) && fs.existsSync(releaseDir(cfg, s)))
    .at(-1);
  if (!target) throw new Error("no earlier release on disk to roll back to");
  markBad(cfg, running, "owner-rollback");
  switchTo(cfg, target);
  const ok = (await restart(cfg)) && (await healthy(cfg, target));
  appendHistory(cfg, target);
  log("owner_rollback", { from: running, to: target, healthy: ok });
  return ok ? 0 : 1;
}

/** One run at a time: the timer won't overlap itself, but an owner's `rollback` could. */
function lock(cfg) {
  const dir = p(cfg, "state", "lock");
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    if (Date.now() - fs.statSync(dir).mtimeMs < LOCK_STALE_MS) return null;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
  }
  return () => fs.rmSync(dir, { recursive: true, force: true });
}

/** Owner, once: base64 of the raw SLH-DSA public key (Cloud KMS `publicKey.data`) on stdin, PEM on stdout. */
function pqKeyPem(input) {
  const text = input.toString("utf8").trim();
  const raw = /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? Buffer.from(text, "base64") : Buffer.alloc(0);
  const key = slhDsaKeyFromRaw(raw);
  if (!key) {
    process.stderr.write("pq-key-pem: stdin isn't the base64 of a 32-byte SLH-DSA-SHA2-128s public key\n");
    return 1;
  }
  process.stdout.write(key.export({ type: "spki", format: "pem" }));
  return 0;
}

async function main(argv, env) {
  const cmd = argv[0] ?? "check";
  if (argv.length > 1 || (cmd !== "check" && cmd !== "rollback" && cmd !== "pq-key-pem")) {
    process.stderr.write("usage: globalhost-pull.mjs [check|rollback|pq-key-pem]\n");
    return 2;
  }
  // Before anything else: without SLH-DSA a release could be checked against one signature only, so nothing runs.
  if (!slhDsaSupported()) {
    log("runtime_unsupported", { error: RUNTIME_UNSUPPORTED, node: process.versions.node });
    return 1;
  }
  if (cmd === "pq-key-pem") return pqKeyPem(fs.readFileSync(0));
  let cfg;
  try {
    cfg = loadConfig(env);
  } catch (e) {
    log("config_error", { error: e.message.slice(0, 300) });
    return 1;
  }
  for (const d of [cfg.root, p(cfg, "releases"), p(cfg, "state")]) fs.mkdirSync(d, { recursive: true, mode: 0o755 });
  const unlock = lock(cfg);
  if (!unlock) {
    log("busy");
    return 0;
  }
  // A run killed mid-unpack leaves a temp tree (up to the unpack cap) and a download behind; clear them first.
  for (const name of fs.readdirSync(p(cfg, "releases"))) {
    if (/^\.[0-9a-f]{40}\.tmp$/.test(name)) fs.rmSync(p(cfg, "releases", name), { recursive: true, force: true });
  }
  fs.rmSync(p(cfg, "state", "incoming"), { recursive: true, force: true });
  try {
    return cmd === "check" ? await check(cfg) : await rollback(cfg);
  } catch (e) {
    if (e instanceof Transient) {
      log("transient", { error: e.message });
      return TEMPFAIL;
    }
    log("error", { error: e instanceof Error ? e.message.slice(0, 300) : "unknown" });
    return 1;
  } finally {
    unlock();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
