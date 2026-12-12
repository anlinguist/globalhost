// ADR-0035 decision 5: the preview job. It handles a pull request's build, so everything it names is the preview-only
// Worker, and what a preview is given comes from the default branch's `previews` block alone.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOWED_PREVIEWS_KEYS, DeployApiError, DeployRefusal, RELEASE_COMMIT_VAR, deleteWorkerPreview, deployWorkerPreview, previewConfig, type WorkerPreviewDeps } from "../src/index.js";

const SHA = "a".repeat(40);
const TOKEN = "cfat_previewpreviewpreviewpreview12";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SECRET = "projects/example-factory/secrets/example-site-worker-preview";

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof DeployRefusal) return e.code;
    throw e;
  }
  return "no refusal";
}
async function refusalOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DeployRefusal) return e.code;
    throw e;
  }
  return "no refusal";
}

const PROD = {
  $schema: "x",
  name: "example",
  main: "src/index.ts",
  compatibility_date: "2026-11-01",
  compatibility_flags: ["nodejs_compat"],
  routes: [{ pattern: "example.com", custom_domain: true }],
  workers_dev: false,
  vars: { API: "https://prod.example.com", SITEKEY: "prod" },
  kv_namespaces: [{ binding: "DATA", id: "prodprodprodprodprodprodprodprod" }],
  send_email: [{ name: "EMAIL" }],
  assets: { directory: "dist/public", binding: "ASSETS", run_worker_first: ["/api/*"] },
  previews: { vars: { API: "https://dev.example.com", [RELEASE_COMMIT_VAR]: "f".repeat(40) }, kv_namespaces: [{ binding: "DATA", id: "devdevdevdevdevdevdevdevdevdevde" }] },
};

describe("previewConfig", () => {
  it("names the preview-only Worker and carries nothing of production's but the compatibility and assets settings", () => {
    const out = previewConfig(PROD, "example", true);
    expect(out).toEqual({
      name: "example-preview",
      main: "worker/index.js",
      no_bundle: true,
      upload_source_maps: false,
      workers_dev: false,
      compatibility_date: "2026-11-01",
      compatibility_flags: ["nodejs_compat"],
      assets: { directory: "assets", binding: "ASSETS", run_worker_first: ["/api/*"] },
      previews: { vars: { API: "https://dev.example.com" }, kv_namespaces: [{ binding: "DATA", id: "devdevdevdevdevdevdevdevdevdevde" }] },
    });
    const text = JSON.stringify(out);
    for (const prod of ["prod.example.com", "prodprod", "send_email", "routes", "custom_domain", "SITEKEY"]) expect(text).not.toContain(prod);
  });

  it("gives a preview an empty block when the configuration has none", () => {
    const rest = Object.fromEntries(Object.entries(PROD).filter(([key]) => key !== "previews"));
    expect(previewConfig(rest, "example", true).previews).toEqual({});
  });

  it.each(["name", "main", "assets", "routes", "route", "workers_dev", "preview_urls", "triggers", "migrations", "previews", "build", "env", "alias", "define", "rules", "site", "unsafe", "no_bundle", "account_id", "base_dir"])(
    "refuses previews.%s",
    (key) => {
      expect(refusal(() => previewConfig({ ...PROD, previews: { [key]: {} } }, "example", true))).toBe("config-key");
      expect(ALLOWED_PREVIEWS_KEYS.has(key)).toBe(false);
    },
  );

  it("refuses what the release job refuses, a previews block that isn't an object, and names only a plain key", () => {
    expect(refusal(() => previewConfig(PROD, "other", true))).toBe("wrong-worker");
    expect(refusal(() => previewConfig({ ...PROD, build: { command: "curl evil" } }, "example", true))).toBe("config-key");
    expect(refusal(() => previewConfig(PROD, "example", false))).toBe("assets-mismatch");
    expect(refusal(() => previewConfig({ ...PROD, previews: [] }, "example", true))).toBe("bad-config");
    expect(refusal(() => previewConfig({ ...PROD, previews: { vars: [] } }, "example", true))).toBe("bad-config");
    expect(() => previewConfig({ ...PROD, previews: { "x\n::error::": 1 } }, "example", true)).toThrow(/a previews key with unexpected characters$/);
    expect(() => previewConfig({ ...PROD, previews: { main: "x" } }, "example", true)).toThrow(/\(config-key\): previews\.main$/);
  });
});

function world(opts: { files?: Record<string, string>; config?: unknown; wrangler?: WorkerPreviewDeps["wrangler"]; secret?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gh-worker-preview-"));
  const artifactDir = join(dir, "artifact");
  for (const [rel, text] of Object.entries(opts.files ?? { "worker/index.js": "export default {}", "assets/index.html": "<h1>pr</h1>" })) {
    mkdirSync(join(artifactDir, rel, ".."), { recursive: true });
    writeFileSync(join(artifactDir, rel), text);
  }
  writeFileSync(join(dir, "wrangler.jsonc"), `// main's\n${JSON.stringify(opts.config ?? PROD)}`);
  mkdirSync(join(dir, "work"));
  const calls: Array<{ args: string[]; env: Record<string, string>; cwd: string }> = [];
  const urls: string[] = [];
  const logs: string[] = [];
  const deps: WorkerPreviewDeps = {
    accessToken: async () => "google-token",
    log: (l) => logs.push(l),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer google-token");
      return new Response(JSON.stringify({ payload: { data: Buffer.from(JSON.stringify(opts.secret ?? { accountId: ACCOUNT, token: TOKEN })).toString("base64") } }));
    }) as typeof fetch,
    wrangler:
      opts.wrangler ??
      (async (args, env, cwd) => {
        calls.push({ args: [...args], env: { ...env }, cwd });
        return { code: 0, stdout: "{}" };
      }),
  };
  const input = { worker: "example", pr: "58", sha: SHA, configPath: join(dir, "wrangler.jsonc"), artifactDir, workDir: join(dir, "work"), deploySecret: SECRET };
  return { dir, input, deps, calls, urls, logs };
}

describe("deployWorkerPreview", () => {
  it("uploads the build as pr-<n> of the preview-only Worker, from a directory it wrote itself", async () => {
    const w = world();
    expect(await deployWorkerPreview(w.input, w.deps)).toEqual({ preview: "pr-58", worker: "example-preview" });
    expect(w.urls).toEqual([`https://secretmanager.googleapis.com/v1/${SECRET}/versions/latest:access`]);
    expect(w.calls).toHaveLength(1);
    const call = w.calls[0]!;
    expect(call.args).toEqual(["preview", "--config", "wrangler.json", "--name", "pr-58", "--ignore-base-config", "--tag", SHA.slice(0, 12), "--var", `${RELEASE_COMMIT_VAR}:${SHA}`, "--message", `globalhost preview ${SHA}`, "--json"]);
    expect(call.env).toEqual({ CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, WRANGLER_SEND_METRICS: "false", CI: "true" });
    expect(call.cwd).toBe(w.input.workDir);
    expect(readdirSync(w.input.workDir).sort()).toEqual(["assets", "worker", "wrangler.json"]);
    const written = JSON.parse(readFileSync(join(w.input.workDir, "wrangler.json"), "utf8")) as Record<string, unknown>;
    expect(written.name).toBe("example-preview");
    // A `sourceMappingURL` line in the pull request's module points nowhere Wrangler will look.
    expect(written.upload_source_maps).toBe(false);
    expect(written.workers_dev).toBe(false);
    // Never a command that deploys, and never the production Worker's name as a target.
    expect(call.args).not.toContain("deploy");
    expect(call.args).not.toContain("example");
    expect(w.logs.join("\n")).not.toContain(TOKEN);
  });

  it("refuses bad inputs before reading the secret", async () => {
    const cases: Array<Record<string, string>> = [
      { pr: "0" },
      { pr: "58; rm -rf /" },
      { pr: "12345678" },
      { pr: "-1" },
      { pr: "5 8" },
      { sha: "main" },
      { worker: "Example" },
      { worker: "a".repeat(45) },
      { worker: "ex--ample" },
      { worker: "example --name x" },
      { deploySecret: "projects/x/secrets/y/versions/1" },
      { deploySecret: "https://evil.example.com/secret" },
      { configPath: "/tmp/wrangler.toml" },
    ];
    for (const patch of cases) {
      const w = world();
      expect(await refusalOf(deployWorkerPreview({ ...w.input, ...patch }, w.deps)), JSON.stringify(patch)).toBe("bad-input");
      expect(w.urls).toEqual([]);
      expect(w.calls).toEqual([]);
    }
  });

  it("refuses a build output that could steer Wrangler, before reading the secret", async () => {
    const outputs: Array<Record<string, string>> = [
      { "worker/index.js": "x", "wrangler.toml": "name='example'" },
      { "worker/index.js": "x", "assets/.env": "CLOUDFLARE_API_TOKEN=x" },
      { "worker/index.js": "x", "assets/.wrangler/deploy/config.json": "{}" },
      { "worker/index.js": "x", "worker/extra.js": "x" },
      { "assets/index.html": "x" },
    ];
    for (const files of outputs) {
      const w = world({ files });
      expect(["bad-artifact", "forbidden-file"]).toContain(await refusalOf(deployWorkerPreview(w.input, w.deps)));
      expect(w.urls).toEqual([]);
    }
    const w = world();
    symlinkSync("/etc/passwd", join(w.input.artifactDir, "assets", "link"));
    expect(await refusalOf(deployWorkerPreview(w.input, w.deps))).toBe("bad-artifact");
  });

  it("refuses a malformed secret and reports a Wrangler failure without its output in the error", async () => {
    const bad = world({ secret: { accountId: ACCOUNT, token: "short" } });
    expect(await refusalOf(deployWorkerPreview(bad.input, bad.deps))).toBe("bad-secret");
    const w = world({ wrangler: async () => ({ code: 1, stdout: "", detail: "  | Worker not found" }) });
    await expect(deployWorkerPreview(w.input, w.deps)).rejects.toMatchObject({ message: "worker-release-deploy: uploading the preview failed (1)" });
    expect(w.logs).toEqual(["worker-preview-deploy: wrangler said:\n  | Worker not found"]);
  });
});

describe("deleteWorkerPreview", () => {
  const del = (w: ReturnType<typeof world>, patch: Record<string, string> = {}) =>
    deleteWorkerPreview({ worker: w.input.worker, pr: w.input.pr, workDir: w.input.workDir, deploySecret: SECRET, ...patch }, w.deps);

  it("deletes pr-<n> of the preview-only Worker, by name, with no configuration file", async () => {
    const w = world();
    expect(await del(w)).toEqual({ preview: "pr-58", outcome: "deleted" });
    expect(w.calls[0]!.args).toEqual(["preview", "delete", "--worker-name", "example-preview", "--name", "pr-58", "--skip-confirmation"]);
    expect(readdirSync(w.input.workDir)).toEqual([]);
  });

  it("treats a preview that isn't there as done, and any other failure as a failure", async () => {
    const gone = world({ wrangler: async () => ({ code: 1, stdout: "", detail: "  | Preview not found. [code: 10025]" }) });
    expect(await del(gone)).toEqual({ preview: "pr-58", outcome: "absent" });
    const denied = world({ wrangler: async () => ({ code: 1, stdout: "", detail: "  | Authentication error [code: 10000]" }) });
    await expect(del(denied)).rejects.toBeInstanceOf(DeployApiError);
    const silent = world({ wrangler: async () => ({ code: 1, stdout: "" }) });
    await expect(del(silent)).rejects.toBeInstanceOf(DeployApiError);
  });

  it("refuses bad inputs", async () => {
    const patches: Array<Record<string, string>> = [{ pr: "58 --worker-name example" }, { pr: "" }, { worker: "a".repeat(45) }, { worker: "--config" }, { deploySecret: "x" }];
    for (const patch of patches) {
      const w = world();
      expect(await refusalOf(del(w, patch))).toBe("bad-input");
      expect(w.calls).toEqual([]);
    }
  });
});
