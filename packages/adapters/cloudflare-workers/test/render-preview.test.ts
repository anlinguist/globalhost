import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PREVIEW_BUILD_WORKFLOW, PREVIEW_WORKFLOW, TEMPLATE_DIR, renderPreviewWorkflows, type PreviewRenderInput } from "../src/index.js";

const SAMPLE: PreviewRenderInput = {
  product: "example",
  part: "site",
  defaultBranch: "main",
  partPath: ".",
  config: { worker: "example", healthUrl: "https://example.com/api/health", assets: "dist/public", deploySecret: "projects/example-factory/secrets/example-worker-deploy" },
  previewSecret: "projects/example-factory/secrets/example-site-worker-preview",
  actorIds: ["47403803", "350478808"],
};

/** One job's text: from its key to the next job at the same indent. */
function job(text: string, name: string): string {
  const start = text.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  const next = text.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  return next === -1 ? text.slice(start) : text.slice(start, start + 1 + next);
}

describe("the preview workflows", () => {
  const { build, preview } = renderPreviewWorkflows(SAMPLE);

  it("are byte-identical to the samples CI lints", () => {
    expect(build).toBe(readFileSync(`${TEMPLATE_DIR}${PREVIEW_BUILD_WORKFLOW}`, "utf8"));
    expect(preview).toBe(readFileSync(`${TEMPLATE_DIR}${PREVIEW_WORKFLOW}`, "utf8"));
  });

  it("build the pull request's code with nothing to take", () => {
    expect(build).toContain("on:\n  pull_request:\n    branches: [main]");
    expect(build).not.toMatch(/pull_request_target|workflow_run/);
    expect(build).toContain("permissions: {}");
    expect(build.match(/^ {4}permissions:\n(?: {6}.*\n)+/m)![0]).toBe("    permissions:\n      contents: read\n");
    for (const forbidden of ["id-token", "secrets.", "vars.", "environment:", "google-github-actions", "GITHUB_TOKEN", "github.token"]) expect(build).not.toContain(forbidden);
    expect(build).toContain("persist-credentials: false");
    expect(build).toContain("name: preview-worker");
  });

  it("run the credentialed jobs from the default branch only, without the pull request's code", () => {
    expect(preview).toContain("  workflow_run:\n    workflows: [globalhost-preview-build]\n    types: [completed]");
    expect(preview).toContain("  pull_request_target:\n    branches: [main]\n    types: [closed]");
    expect(preview).not.toMatch(/^ {2}pull_request:/m);
    expect(preview).toContain("permissions: {}");
    // Every checkout names the default branch; none takes the pull request's ref.
    const refs = [...preview.matchAll(/uses: actions\/checkout@[^\n]+\n(?: {8}if: [^\n]+\n)? {8}with:\n((?: {10}[^\n]+\n)+)/g)].map((m) => m[1]!);
    expect(refs).toHaveLength(2);
    for (const withBlock of refs) {
      expect(withBlock).toContain("ref: main\n");
      expect(withBlock).toContain("persist-credentials: false\n");
      expect(withBlock).toMatch(/sparse-checkout: \/(?:factory\.yaml|wrangler\.jsonc)\n/);
    }
    expect(preview).not.toMatch(/ref: \$\{\{/);
    // No npm, npx or node on the pull request's files in the credentialed workflow.
    expect(preview).not.toMatch(/\bnpm\b|\bnpx\b|\bnode \b/);
  });

  it("give the identity only to deploy and teardown, in the environment, and write access only to comment", () => {
    for (const name of ["deploy", "teardown"]) {
      const j = job(preview, name);
      expect(j).toContain("environment: preview-deploy");
      expect(j).toContain("id-token: write");
      expect(j).not.toContain("pull-requests: write");
      expect(j).not.toMatch(/^ {8}run:/m);
    }
    for (const name of ["resolve", "comment"]) {
      const j = job(preview, name);
      expect(j).not.toContain("id-token");
      expect(j).not.toContain("environment:");
      expect(j).not.toContain("google-github-actions");
    }
    expect(job(preview, "comment")).toContain("pull-requests: write");
    expect(job(preview, "resolve")).not.toContain("write");
    expect(job(preview, "deploy")).toContain("step: worker-preview-deploy");
    expect(job(preview, "teardown")).toContain("step: worker-preview-delete");
    // The deploy job's token can only read: the repo's configuration, the build's artifact, the PR's state.
    expect(job(preview, "deploy").match(/^ {4}permissions:\n(?: {6}.*\n)+/m)![0]).not.toMatch(/: write(?! # WIF)/);
    expect(job(preview, "teardown")).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job(preview, "teardown")).not.toContain("GITHUB_TOKEN");
  });

  it("only builds for the owner or the factory bot, on a same-repo pull request, and takes the PR number from the API", () => {
    const r = job(preview, "resolve");
    expect(r).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(r).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(r).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    expect(r).toContain(`contains(fromJSON('["47403803","350478808"]'), format('{0}', github.event.workflow_run.actor.id))`);
    expect(r).toContain('[[ "$pr" =~ ^[1-9][0-9]{0,6}$ ]]');
    // No event field is interpolated into a script: they arrive as environment variables.
    for (const line of preview.split("\n")) {
      if (/^\s+(?:run: |[^#:]*\$\(|gh |echo |if |pr=|head=|new=)/.test(line)) expect(line).not.toContain("${{");
    }
  });

  it("name the preview-only Worker's secret and never the release one", () => {
    expect(preview).toContain('GLOBALHOST_WORKER_PREVIEW_SECRET: "projects/example-factory/secrets/example-site-worker-preview"');
    expect(preview).not.toContain("example-worker-deploy");
    expect(preview).not.toContain("WORKER_RELEASE");
    expect(preview).toContain("HOST_PREFIX: example-site");
  });

  it("render a part in a subdirectory", () => {
    const sub = renderPreviewWorkflows({ ...SAMPLE, partPath: "apps/web", config: { ...SAMPLE.config, wranglerConfig: "worker/wrangler.json" } });
    expect(sub.preview).toContain("sparse-checkout: /apps/web/worker/wrangler.json\n");
    expect(sub.preview).toContain("GLOBALHOST_WORKER_CONFIG: ${{ github.workspace }}/source/apps/web/worker/wrangler.json");
    expect(sub.build).toContain("working-directory: apps/web");
  });

  it.each<[string, Partial<PreviewRenderInput>, RegExp]>([
    ["a product with YAML in it", { product: "x\n  evil: 1" }, /product/],
    ["a product with --", { product: "ex--ample" }, /product/],
    ["a part with a hyphen", { part: "my-site" }, /part/],
    ["a part with an expression", { part: "a${{github.token}}" }, /part/],
    ["a branch with a quote", { defaultBranch: "main'] || true" }, /defaultBranch/],
    ["a path that climbs", { partPath: "../other" }, /partPath/],
    ["no actors", { actorIds: [] }, /actorIds/],
    ["an actor that isn't an ID", { actorIds: ["47403803']) || true || contains(fromJSON('[\"x\"]"] }, /actorIds/],
    ["a secret with a newline", { previewSecret: "projects/example-factory/secrets/x\n  y: z" }, /previewSecret/],
    ["a secret version path", { previewSecret: "projects/example-factory/secrets/x/versions/1" }, /previewSecret/],
    ["an action ref that isn't a SHA", { actionSha: "main" }, /actionSha/],
    ["a toml configuration", { config: { ...SAMPLE.config, wranglerConfig: "wrangler.toml" } }, /toml/],
    ["a Worker name too long to preview", { config: { ...SAMPLE.config, worker: "a".repeat(45) } }, /44 characters/],
  ])("refuses %s", (_name, patch, message) => {
    expect(() => renderPreviewWorkflows({ ...SAMPLE, ...patch })).toThrow(message);
  });
});

describe("the longest names", () => {
  it("still make a preview host of one DNS label", () => {
    const longest = { ...SAMPLE, product: "a".repeat(20), part: "b".repeat(20) };
    expect(() => renderPreviewWorkflows(longest)).not.toThrow();
    expect(`${longest.product}-${longest.part}-pr-1234567-share`.length).toBeLessThanOrEqual(63);
  });
});
