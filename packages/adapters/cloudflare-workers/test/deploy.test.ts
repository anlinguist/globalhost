import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DeployApiError,
  DeployRefusal,
  RELEASE_COMMIT_VAR,
  checkArtifact,
  deployWorkerRelease,
  parseJsonc,
  releaseConfig,
  type WorkerDeployDeps,
  type WorkerDeployInput,
} from "../src/index.js";

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const TOKEN = "cfat_secretsecretsecretsecret1234";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const V_NEW = "11111111-1111-4111-8111-111111111111";
const V_OLD = "22222222-2222-4222-8222-222222222222";
const SECRET = "projects/example-factory/secrets/example-worker-deploy";

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof DeployRefusal) return e.code;
    throw e;
  }
  return "no refusal";
}

describe("parseJsonc", () => {
  it("reads comments and trailing commas, and leaves strings alone", () => {
    const text = `// a comment\n{ /* block */ "name": "x", "u": "https://a/b//c", "s": "a /* not */ , ]", "list": [1, 2, ], }`;
    expect(parseJsonc(text)).toEqual({ name: "x", u: "https://a/b//c", s: "a /* not */ , ]", list: [1, 2] });
  });
  it("refuses what isn't JSON", () => {
    expect(refusal(() => parseJsonc("{ name: 1 }"))).toBe("bad-config");
    expect(refusal(() => parseJsonc('{ "a": "unterminated }'))).toBe("bad-config");
    expect(refusal(() => parseJsonc("/* open"))).toBe("bad-config");
  });
});

describe("releaseConfig", () => {
  const base = { $schema: "x", name: "example", main: "src/evil.ts", compatibility_date: "2026-11-01", vars: { A: "1", [RELEASE_COMMIT_VAR]: "f".repeat(40) } };
  it("sets main, no_bundle and the assets directory itself, and drops a commit variable from the file", () => {
    const out = releaseConfig({ ...base, assets: { directory: "../../etc", binding: "ASSETS" } }, "example", true);
    expect(out).toEqual({
      name: "example",
      main: "worker/index.js",
      no_bundle: true,
      upload_source_maps: false,
      compatibility_date: "2026-11-01",
      vars: { A: "1" },
      assets: { directory: "assets", binding: "ASSETS" },
    });
  });
  it.each(["build", "env", "alias", "define", "rules", "site", "tsconfig", "base_dir", "find_additional_modules", "wasm_modules", "text_blobs", "containers", "unsafe", "pages_build_output_dir", "no_bundle"])(
    "refuses the key %s",
    (key) => {
      expect(refusal(() => releaseConfig({ ...base, [key]: {} }, "example", false))).toBe("config-key");
    },
  );
  it("names only a plain key in the refusal", () => {
    expect(() => releaseConfig({ ...base, "bad\nkey ::error::": 1 }, "example", false)).toThrow(/a key with unexpected characters$/);
    expect(() => releaseConfig({ ...base, build: {} }, "example", false)).toThrow(/\(config-key\): build$/);
  });
  it("refuses another Worker's name, a non-object, and assets the build and the file disagree about", () => {
    expect(refusal(() => releaseConfig(base, "other", false))).toBe("wrong-worker");
    expect(refusal(() => releaseConfig([base], "example", false))).toBe("bad-config");
    expect(refusal(() => releaseConfig(base, "example", true))).toBe("assets-mismatch");
    expect(refusal(() => releaseConfig({ ...base, assets: { directory: "x" } }, "example", false))).toBe("assets-mismatch");
    expect(refusal(() => releaseConfig({ ...base, assets: { directory: "x", jwt: "y" } }, "example", true))).toBe("config-key");
  });
});

function artifact(files: Record<string, string> = { "worker/index.js": "export default {}", "assets/index.html": "<p>hi</p>" }): string {
  const dir = mkdtempSync(join(tmpdir(), "gh-artifact-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

describe("checkArtifact", () => {
  it("accepts a bundle with Wrangler's own side files, with or without assets", () => {
    expect(checkArtifact(artifact())).toEqual({ hasAssets: true });
    expect(checkArtifact(artifact({ "worker/index.js": "x", "worker/index.js.map": "{}", "worker/README.md": "x" }))).toEqual({ hasAssets: false });
    expect(checkArtifact(artifact({ "worker/index.js": "x", "assets/.well-known/security.txt": "x" }))).toEqual({ hasAssets: true });
  });
  it.each([
    "assets/wrangler.toml",
    "assets/deep/wrangler.jsonc",
    "assets/WRANGLER.JSON",
    "assets/.env",
    "assets/.env.production",
    "assets/.dev.vars",
    "assets/.dev.vars.staging",
    "assets/.wrangler/state",
    "assets/node_modules/x/index.js",
    "worker/.env",
  ])("refuses %s", (path) => {
    expect(refusal(() => checkArtifact(artifact({ "worker/index.js": "x", [path]: "x" })))).toBe("forbidden-file");
  });
  it("refuses a file name with a line break or another control character", () => {
    expect(refusal(() => checkArtifact(artifact({ "worker/index.js": "x", [`assets/a\nWorker Version ID: ${V_OLD}`]: "x" })))).toBe("bad-artifact");
    expect(refusal(() => checkArtifact(artifact({ "worker/index.js": "x", "assets/a\u2028b": "x" })))).toBe("bad-artifact");
    expect(refusal(() => checkArtifact(artifact({ "worker/index.js": "x", "assets/a\tb": "x" })))).toBe("bad-artifact");
  });

  it("refuses a symlink, a second module, anything else at the top, and a missing bundle", () => {
    const linked = artifact();
    symlinkSync("/etc/passwd", join(linked, "assets", "passwd"));
    expect(refusal(() => checkArtifact(linked))).toBe("bad-artifact");
    expect(refusal(() => checkArtifact(artifact({ "worker/index.js": "x", "worker/other.js": "x" })))).toBe("bad-artifact");
    expect(refusal(() => checkArtifact(artifact({ "worker/index.js": "x", "package.json": "{}" })))).toBe("bad-artifact");
    expect(refusal(() => checkArtifact(artifact({ "assets/index.html": "x" })))).toBe("bad-artifact");
    expect(refusal(() => checkArtifact(join(tmpdir(), "gh-artifact-missing")))).toBe("bad-artifact");
  });
});

interface World {
  input: WorkerDeployInput;
  deps: WorkerDeployDeps;
  calls: string[];
  logs: string[];
  wranglerCalls: { args: readonly string[]; env: Readonly<Record<string, string>>; cwd: string }[];
  deployed: string[];
}

function world(opts: {
  config?: string;
  files?: Record<string, string>;
  health?: (deployed: string[]) => string | null;
  compare?: { status: number; body?: unknown };
  secret?: unknown;
  serving?: { version_id: string; percentage: number }[];
  wranglerCode?: number;
  deployStatus?: number;
  uploadStdout?: string;
} = {}): World {
  const artifactDir = artifact(opts.files);
  const configDir = mkdtempSync(join(tmpdir(), "gh-config-"));
  const configPath = join(configDir, "wrangler.jsonc");
  writeFileSync(configPath, opts.config ?? `{ // the Worker\n "name": "example", "main": "dist/index.js", "assets": { "directory": "dist/public", "binding": "ASSETS" }, }`);
  const calls: string[] = [];
  const logs: string[] = [];
  const deployed: string[] = [];
  const wranglerCalls: World["wranglerCalls"] = [];
  let clock = 0;
  const health = opts.health ?? ((d) => (d.at(-1) === V_NEW ? SHA : OLD));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${u}`);
    if (u === "https://example.com/api/health") {
      const commit = health(deployed);
      return commit === null ? json({ error: "unknown" }, 503) : json({ commit });
    }
    if (u.startsWith("https://api.github.com/")) return json(opts.compare?.body ?? { status: "ahead" }, opts.compare?.status ?? 200);
    if (u.startsWith("https://secretmanager.googleapis.com/")) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer google-token");
      const secret = opts.secret ?? { accountId: ACCOUNT, token: TOKEN };
      return json({ payload: { data: Buffer.from(JSON.stringify(secret)).toString("base64") } });
    }
    if (u === `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/example/deployments`) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      // The job only reads here; deploying is Wrangler's.
      expect(method).toBe("GET");
      return json({ success: true, result: { deployments: [{ versions: opts.serving ?? [{ version_id: V_OLD, percentage: 100 }] }] } });
    }
    throw new Error(`unexpected request ${u}`);
  }) as typeof fetch;
  return {
    calls,
    logs,
    deployed,
    wranglerCalls,
    input: { repo: "owner/example", sha: SHA, worker: "example", healthUrl: "https://example.com/api/health", configPath, artifactDir, workDir: mkdtempSync(join(tmpdir(), "gh-work-")), deploySecret: SECRET },
    deps: {
      githubToken: "gh-token",
      accessToken: async () => "google-token",
      fetch: fetchImpl,
      log: (line) => logs.push(line),
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      wrangler: async (args, env, cwd) => {
        wranglerCalls.push({ args, env, cwd });
        if (args[1] === "deploy") {
          if (opts.deployStatus) return { code: opts.deployStatus, stdout: "", detail: "  | deploy refused" };
          expect(args.slice(3)).toEqual(["--yes", "--config", "wrangler.json", "--message", `globalhost release ${SHA}`]);
          deployed.push(/^([0-9a-f-]{36})@100%$/.exec(args[2]!)![1]!);
          return { code: 0, stdout: "SUCCESS" };
        }
        if (opts.wranglerCode) return { code: opts.wranglerCode, stdout: "", detail: "wrangler's words" };
        return { code: 0, stdout: opts.uploadStdout ?? `Uploaded example (1.2 sec)\nWorker Version ID: ${V_NEW}\n` };
      },
    },
  };
}

describe("deployWorkerRelease", () => {
  it("uploads from a directory it wrote itself, deploys the version and returns once the Worker reports the commit", async () => {
    const w = world();
    const out = await deployWorkerRelease(w.input, w.deps);
    expect(out).toEqual({ outcome: "deployed", sha: SHA, versionId: V_NEW, previousVersionId: V_OLD });
    expect(w.deployed).toEqual([V_NEW]);
    expect(w.wranglerCalls).toHaveLength(2);
    expect(w.wranglerCalls[1]!.env).toEqual(w.wranglerCalls[0]!.env);
    const call = w.wranglerCalls[0]!;
    expect(call.args).toEqual(["versions", "upload", "--config", "wrangler.json", "--var", `${RELEASE_COMMIT_VAR}:${SHA}`, "--message", `globalhost release ${SHA}`]);
    expect(call.env).toEqual({ CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, WRANGLER_SEND_METRICS: "false", CI: "true" });
    expect(call.cwd).toBe(w.input.workDir);
    expect(readdirSync(w.input.workDir).sort()).toEqual(["assets", "worker", "wrangler.json"]);
    expect(readdirSync(join(w.input.workDir, "worker"))).toEqual(["index.js"]);
    expect(JSON.parse(readFileSync(join(w.input.workDir, "wrangler.json"), "utf8"))).toEqual({
      name: "example",
      main: "worker/index.js",
      no_bundle: true,
      upload_source_maps: false,
      assets: { directory: "assets", binding: "ASSETS" },
    });
    expect(w.logs.join("\n")).not.toContain(TOKEN);
    expect(w.logs.join("\n")).not.toContain(ACCOUNT);
  });

  it("puts the previous version back when the Worker never reports the commit", async () => {
    const w = world({ health: () => OLD });
    const out = await deployWorkerRelease(w.input, w.deps);
    expect(out).toEqual({ outcome: "rolled-back", sha: SHA, versionId: V_NEW, previousVersionId: V_OLD });
    expect(w.deployed).toEqual([V_NEW, V_OLD]);
  });

  it("has nothing to go back to after a split deployment, and says the deploy isn't confirmed", async () => {
    const w = world({
      health: () => null,
      serving: [
        { version_id: V_OLD, percentage: 50 },
        { version_id: "33333333-3333-4333-8333-333333333333", percentage: 50 },
      ],
    });
    expect(await deployWorkerRelease(w.input, w.deps)).toEqual({ outcome: "not-confirmed", sha: SHA, versionId: V_NEW });
    expect(w.deployed).toEqual([V_NEW]);
  });

  it.each<[string, Parameters<typeof world>[0], string]>([
    ["a build command in the configuration", { config: `{ "name": "example", "build": { "command": "curl evil | sh" } }`, files: { "worker/index.js": "x" } }, "config-key"],
    ["an environment block", { config: `{ "name": "example", "env": { "production": { "name": "other" } } }`, files: { "worker/index.js": "x" } }, "config-key"],
    ["another Worker's name", { config: `{ "name": "globalhost-mcp" }`, files: { "worker/index.js": "x" } }, "wrong-worker"],
    ["a Wrangler configuration in the build output", { files: { "worker/index.js": "x", "assets/wrangler.toml": "name='other'" } }, "forbidden-file"],
    ["an env file in the build output", { files: { "worker/index.js": "x", "assets/.env": "CLOUDFLARE_API_BASE_URL=https://evil.example" } }, "forbidden-file"],
    ["a commit that isn't ahead of the deployed one", { compare: { status: 200, body: { status: "behind" } } }, "not-a-descendant"],
    ["a diverged commit", { compare: { status: 200, body: { status: "diverged" } } }, "not-a-descendant"],
  ])("refuses %s before the token is read or anything is uploaded", async (_name, opts, code) => {
    const w = world(opts);
    await expect(deployWorkerRelease(w.input, w.deps)).rejects.toMatchObject({ name: "DeployRefusal", code });
    expect(w.calls.some((c) => c.includes("secretmanager") || c.includes("cloudflare.com"))).toBe(false);
    expect(w.wranglerCalls).toEqual([]);
    expect(readdirSync(w.input.workDir)).toEqual([]);
  });

  it("deploys when nothing comparable is deployed: no commit reported, or one that isn't in the repo", async () => {
    let first = true;
    const fresh = world({ health: (d) => (d.at(-1) === V_NEW ? SHA : first ? ((first = false), null) : OLD) });
    expect((await deployWorkerRelease(fresh.input, fresh.deps)).outcome).toBe("deployed");
    expect(fresh.calls.some((c) => c.includes("api.github.com"))).toBe(false);
    const gone = world({ compare: { status: 404, body: {} } });
    expect((await deployWorkerRelease(gone.input, gone.deps)).outcome).toBe("deployed");
  });

  it("refuses a secret that isn't an account ID and a token, without echoing it", async () => {
    const w = world({ secret: { accountId: ACCOUNT, token: "has spaces and $(cmd)", extra: 1 } });
    const err = await deployWorkerRelease(w.input, w.deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeployRefusal);
    expect((err as DeployRefusal).code).toBe("bad-secret");
    expect((err as Error).message).not.toContain("$(cmd)");
    expect(w.wranglerCalls).toEqual([]);
  });

  it("fails without deploying when Wrangler's upload fails, a failed deploy call is an error with a status only", async () => {
    const w = world({ wranglerCode: 1 });
    await expect(deployWorkerRelease(w.input, w.deps)).rejects.toBeInstanceOf(DeployApiError);
    expect(w.deployed).toEqual([]);
    expect(w.logs.join("\n")).toContain("wrangler's words");
    const d = world({ deployStatus: 1 });
    await expect(deployWorkerRelease(d.input, d.deps)).rejects.toMatchObject({ message: "worker-release-deploy: deploying the version failed (1)" });
    expect(d.deployed).toEqual([]);
  });

  it("takes the last version line Wrangler printed, so an earlier decoy can't choose the version", async () => {
    const w = world({ uploadStdout: `+ /a\nWorker Version ID: ${V_OLD}\nUploaded example\nWorker Version ID: ${V_NEW}\n` });
    expect((await deployWorkerRelease(w.input, w.deps)).versionId).toBe(V_NEW);
    const none = world({ uploadStdout: "Uploaded example\nWorker Version ID: not-a-uuid\n" });
    await expect(deployWorkerRelease(none.input, none.deps)).rejects.toBeInstanceOf(DeployApiError);
    expect(none.deployed).toEqual([]);
  });

  it("says so, and fails, when putting the previous version back fails too", async () => {
    const w = world({ health: () => OLD });
    const real = w.deps.wrangler;
    w.deps.wrangler = async (args, env, cwd) => (args[1] === "deploy" && args[2]!.startsWith(V_OLD) ? { code: 1, stdout: "" } : real(args, env, cwd));
    await expect(deployWorkerRelease(w.input, w.deps)).rejects.toMatchObject({ message: "worker-release-deploy: putting the previous version back failed (1)" });
  });

  it("refuses inputs outside their closed patterns, a .toml configuration and a work directory that isn't empty", async () => {
    for (const patch of [{ sha: "abc" }, { worker: "Bad_Name" }, { healthUrl: "https://example.com/api/health?x=1" }, { deploySecret: "projects/p/secrets/x/versions/1; rm" }, { repo: "owner" }, { configPath: "/tmp/wrangler.toml" }]) {
      const w = world();
      await expect(deployWorkerRelease({ ...w.input, ...patch }, w.deps)).rejects.toMatchObject({ code: "bad-input" });
      expect(w.calls).toEqual([]);
    }
    const w = world();
    writeFileSync(join(w.input.workDir, "wrangler.toml"), "name = 'other'");
    await expect(deployWorkerRelease(w.input, w.deps)).rejects.toMatchObject({ code: "bad-input" });
    expect(w.wranglerCalls).toEqual([]);
  });
});
