#!/usr/bin/env node
// globalhost `gce-vm-pull` puller (ADR-0022 §9; docs/PROFILES.md §3). Rendered into a product repo's `deploy/` by the
// gce-vm-pull adapter and installed on the VM once by the owner. Releases never update it: a release can't change the
// code that decides whether to trust a release.
//
// `<product>-pull.timer` runs `node globalhost-pull.mjs check` as root every minute. When the bucket's `current.json`
// names a commit that isn't running and isn't in `state/bad-releases`, it:
//   1. downloads `releases/<sha>/manifest.json` and `manifest.sig` and verifies the signature (ECDSA P-256, SHA-256)
//      against the public key installed on the VM;
//   2. checks the signed repo and SHA equal `current.json`'s and the configured repo, and the signed sequence number is
//      higher than any this VM has installed (a replayed older release is refused);
//   3. downloads `release.tgz` and checks its SHA-256 equals the signed one;
//   4. unpacks it to `releases/<sha>`, points the `current` symlink at it and restarts `<product>.service`;
//   5. waits up to 60 s for the app's health endpoint to report the new commit. If it doesn't, it points `current` back
//      at the previous release, restarts again and appends the SHA to `bad-releases`, so it's never retried.
// A refused release is appended to `bad-releases` too. Network errors exit 75 and are retried on the next tick.
//
// `node globalhost-pull.mjs rollback` (owner, over SSH) is the one path back to an older release: it marks the running
// release bad and points `current` at the newest earlier release still on disk.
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
const HISTORY_MAX = 50;
/** Exit code for a failure worth retrying on the next tick (EX_TEMPFAIL). */
const TEMPFAIL = 75;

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
    root: env.GLOBALHOST_RELEASE_ROOT || `/opt/${product}`,
    service: `${product}.service`,
    healthUrl: httpUrl(env, "GLOBALHOST_HEALTH_URL"),
    healthTimeoutMs: intEnv(env, "GLOBALHOST_HEALTH_TIMEOUT_SECONDS", 60, 1, 600) * 1000,
    keep: intEnv(env, "GLOBALHOST_KEEP_RELEASES", 5, 2, 50),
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
async function fetchAndVerify(cfg, key, token, ptr) {
  if (ptr.repo !== cfg.repo) throw new Refusal("wrong-repo");
  const manifestBytes = await getSmall(cfg, token, `releases/${ptr.sha}/manifest.json`);
  const sig = await getSmall(cfg, token, `releases/${ptr.sha}/manifest.sig`);
  if (!manifestBytes || !sig) throw new Refusal("unsigned");
  let valid;
  try {
    valid = verifySignature("sha256", manifestBytes, key, sig);
  } catch {
    valid = false;
  }
  if (!valid) throw new Refusal("bad-signature");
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

async function unpack(cfg, sha, tarball, manifestBytes) {
  // The archive is already authenticated; refusing absolute or `..` member names is defence in depth.
  let listing;
  try {
    listing = (await exec("tar", ["-tzf", tarball], { maxBuffer: 256 * 1024 * 1024 })).stdout;
  } catch {
    throw new Refusal("bad-archive");
  }
  for (const entry of listing.split("\n").filter(Boolean)) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) throw new Refusal("bad-archive");
  }
  const dest = releaseDir(cfg, sha);
  const tmp = p(cfg, "releases", `.${sha}.tmp`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o755 });
  try {
    await exec("tar", ["-xzf", tarball, "-C", tmp, "--no-same-owner"], { maxBuffer: 16 * 1024 * 1024 });
  } catch {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Refusal("bad-archive");
  }
  // Written by the puller, not the build: the unit loads it, so the app reports the commit it was started from.
  fs.writeFileSync(path.join(tmp, ".release.env"), `GLOBALHOST_RELEASE_COMMIT=${sha}\n`, { mode: 0o644 });
  fs.writeFileSync(path.join(tmp, ".globalhost-release.json"), manifestBytes, { mode: 0o644 });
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

async function install(cfg, release, previous) {
  const { manifest: m } = release;
  await unpack(cfg, m.sha, release.tarball, release.manifestBytes);
  // Raised before the switch, so a crash part-way can't let an older signed release in afterwards.
  writeAtomic(p(cfg, "state", "high-water"), `${m.seq}\n`);
  switchTo(cfg, m.sha);
  log("switched", { sha: m.sha, seq: m.seq, previous });
  if ((await restart(cfg)) && (await healthy(cfg, m.sha))) {
    appendHistory(cfg, m.sha);
    prune(cfg);
    log("released", { sha: m.sha, seq: m.seq });
    return 0;
  }
  // Broken: back to the previous release once, and never try this one again.
  markBad(cfg, m.sha, "unhealthy");
  if (previous && fs.existsSync(releaseDir(cfg, previous))) {
    switchTo(cfg, previous);
    await restart(cfg);
    log("rolled_back", { sha: m.sha, to: previous });
  } else {
    fs.rmSync(p(cfg, "current"), { force: true });
    log("unhealthy_no_previous", { sha: m.sha });
  }
  return 1;
}

async function check(cfg) {
  const key = loadPublicKey(cfg);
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
    const release = await fetchAndVerify(cfg, key, token, ptr);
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

async function main(argv, env) {
  const cmd = argv[0] ?? "check";
  if (argv.length > 1 || (cmd !== "check" && cmd !== "rollback")) {
    process.stderr.write("usage: globalhost-pull.mjs [check|rollback]\n");
    return 2;
  }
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
