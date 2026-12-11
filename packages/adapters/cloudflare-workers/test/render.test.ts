import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RELEASE_WORKFLOW, TEMPLATE_DIR, renderReleaseWorkflow, type RenderInput } from "../src/index.js";

const SAMPLE: RenderInput = {
  product: "example",
  defaultBranch: "main",
  partPath: ".",
  config: { worker: "example", healthUrl: "https://example.com/api/health", assets: "dist/public", deploySecret: "projects/example-factory/secrets/example-worker-deploy" },
};

describe("renderReleaseWorkflow", () => {
  it("renders exactly the template CI lints", () => {
    expect(renderReleaseWorkflow(SAMPLE)).toBe(readFileSync(`${TEMPLATE_DIR}${RELEASE_WORKFLOW}`, "utf8"));
  });

  it("gives the build no identity and the deploy job no product code", () => {
    const text = renderReleaseWorkflow(SAMPLE);
    const job = (name: string) => text.slice(text.indexOf(`\n  ${name}:\n`), text.indexOf("\n\n  ", text.indexOf(`\n  ${name}:\n`) + 1));
    const build = job("build");
    expect(build).not.toContain("id-token:");
    expect(build).not.toContain("environment:");
    expect(build).not.toContain("secrets.");
    const deploy = text.slice(text.indexOf("\n  deploy:\n"), text.indexOf("\n  observe:\n"));
    expect(deploy).toContain("environment: release");
    expect(deploy).toContain("sparse-checkout: /wrangler.jsonc\n");
    expect(deploy).not.toMatch(/\n\s+run:/);
    expect(deploy).not.toContain("npm ");
    // No Cloudflare credential is a GitHub secret anywhere in the file.
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("CLOUDFLARE_API_TOKEN");
  });

  it("takes a part in a subdirectory and a Worker with no assets", () => {
    const text = renderReleaseWorkflow({ ...SAMPLE, partPath: "./apps/web/", config: { ...SAMPLE.config, assets: undefined, wranglerConfig: "worker/wrangler.json", build: { scripts: ["build", "build:worker"] } } });
    expect(text).toContain("working-directory: apps/web\n");
    expect(text).toContain("          npm run build\n          npm run build:worker\n");
    expect(text).toContain("sparse-checkout: /apps/web/worker/wrangler.json\n");
    expect(text).toContain("GLOBALHOST_WORKER_CONFIG: ${{ github.workspace }}/source/apps/web/worker/wrangler.json\n");
    expect(text).not.toContain("Static assets");
  });

  it.each<[string, Partial<RenderInput>]>([
    ["a product with shell characters", { product: "x; rm -rf /" }],
    ["a branch with an expression", { defaultBranch: "${{ github.head_ref }}" }],
    ["a part path that climbs", { partPath: "../other" }],
    ["a part path with a space", { partPath: "apps/my app" }],
    ["an action SHA that isn't one", { actionSha: "main" }],
    ["an owner ID that isn't one", { ownerIds: ["1,2 || true"] }],
    ["no deploy secret", { config: { ...SAMPLE.config, deploySecret: undefined } }],
    ["a deploy secret with a newline", { config: { ...SAMPLE.config, deploySecret: "projects/example-factory/secrets/x\nrun: evil" } }],
    ["a wrangler.toml", { config: { ...SAMPLE.config, wranglerConfig: "wrangler.toml" } }],
    ["an assets path that climbs", { config: { ...SAMPLE.config, assets: "../../secrets" } }],
    ["an assets path with a quote", { config: { ...SAMPLE.config, assets: 'dist" && curl evil #' } }],
    ["a build script with a space", { config: { ...SAMPLE.config, build: { scripts: ["build && curl evil"] } } }],
    ["a health URL with an expression", { config: { ...SAMPLE.config, healthUrl: "https://${{ secrets.X }}.example.com/api/health" } }],
  ])("refuses %s", (_name, patch) => {
    expect(() => renderReleaseWorkflow({ ...SAMPLE, ...patch })).toThrow();
  });
});
