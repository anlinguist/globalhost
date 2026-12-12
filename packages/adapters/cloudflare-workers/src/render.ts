// What the cloudflare-workers adapter renders into a product repo: the release workflow (ADR-0035 decision 4), which
// belongs to the release execution set. `templates/cloudflare-workers/` holds it rendered for a sample product; a test
// keeps that file byte-identical to this code, so CI's zizmor and actionlint check exactly what the adapter renders.
import { fileURLToPath } from "node:url";
import { cloudflareWorkersConfigSchema, type CloudflareWorkersConfig, type CloudflareWorkersConfigInput } from "./config.js";
import { DEPLOY_HEALTH_WAIT_MS } from "./deploy.js";

export const RELEASE_WORKFLOW = ".github/workflows/globalhost-release.yml";
/** The GitHub environment the deploy job runs in; the `<product>-worker-release` WIF binding requires it. */
export const RELEASE_ENVIRONMENT = "release";
/** The owner (anlinguist). Written into the workflow file, never read from factory.yaml or a repo variable. */
export const DEFAULT_OWNER_IDS: readonly string[] = Object.freeze(["47403803"]);
/** `globalhost install` replaces this with the factory commit it installs from. */
export const PLACEHOLDER_ACTION_SHA = "0".repeat(40);

/** Third-party actions, pinned by commit SHA (the same pins as the other adapters' workflows). */
export const PINNED_ACTIONS = Object.freeze({
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupNode: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0",
  uploadArtifact: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
  downloadArtifact: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2",
  googleAuth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
});

export const PRODUCT_PATTERN = /^[a-z][a-z0-9-]{0,18}[a-z0-9]$/;
export const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,100}$/;
export const OWNER_ID_PATTERN = /^[1-9][0-9]{0,15}$/;
/** A part's path: `.` or a plain relative directory, at most four segments. */
export const PART_PATH_PATTERN = /^(?:\.|(?=.{1,100}$)[A-Za-z0-9_][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_-]*){0,3})$/;

export interface RenderInput {
  /** factory.yaml `product`: names the release identity. */
  product: string;
  defaultBranch: string;
  /** The part's `path` in factory.yaml. */
  partPath: string;
  config: CloudflareWorkersConfigInput;
  /** The globalhost commit the workflow's action is pinned to. */
  actionSha?: string;
  ownerIds?: readonly string[];
}

const FACTORY_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const TEMPLATE_DIR = `${FACTORY_ROOT}templates/cloudflare-workers/`;

/** The deploy job's time limit: setup, the upload, and the wait for the Worker to report the commit. */
export const DEPLOY_JOB_MINUTES = 15 + Math.ceil(DEPLOY_HEALTH_WAIT_MS / 60_000);

/**
 * The credential-free build's steps, shared by the release and preview-build workflows: the product's npm build, its
 * own Wrangler as a dry run that writes one bundled module, and the static assets, uploaded as one artifact holding
 * `worker/index.js` and optionally `assets/`.
 */
export function renderBuildSteps(config: CloudflareWorkersConfig, partPath: string, dir: string, artifact: string): string {
  // Wrangler resolves `main` and `assets.directory` against the configuration file's directory.
  const assetsLine =
    config.assets === undefined
      ? ""
      : `
      - name: Static assets
        working-directory: ${partPath}
        run: cp -R -- "${config.assets}" "$RUNNER_TEMP/${dir}/assets"`;
  return `      - uses: ${PINNED_ACTIONS.checkout}
        with:
          persist-credentials: false
      - uses: ${PINNED_ACTIONS.setupNode}
        with:
          node-version: ${config.build.nodeVersion}
          package-manager-cache: false
      - name: Install and build
        working-directory: ${partPath}
        run: |
          npm ci
${config.build.scripts.map((s) => `          npm run ${s}`).join("\n")}
      - name: Bundle the Worker
        # The product's own Wrangler (a devDependency), with nothing to log in to: a dry run that writes one module.
        working-directory: ${partPath}
        run: |
          npx --no-install wrangler deploy --dry-run --config "${config.wranglerConfig}" --outdir "$RUNNER_TEMP/${dir}/worker"
          # Wrangler names the bundle after the entry file; the deploy job takes exactly one module, worker/index.js.
          cd "$RUNNER_TEMP/${dir}/worker"
          rm -f -- *.map README.md
          for f in *.js; do [ "$f" = index.js ] || mv -- "$f" index.js; done${assetsLine}
      - uses: ${PINNED_ACTIONS.uploadArtifact}
        with:
          name: ${artifact}
          path: \${{ runner.temp }}/${dir}
          if-no-files-found: error
          retention-days: 1
          # Static sites have dot-directories (.well-known). The deploy job refuses the ones that matter (.env, .wrangler).
          include-hidden-files: true
`;
}

export function renderReleaseWorkflow(input: RenderInput): string {
  const { product, defaultBranch } = input;
  if (!PRODUCT_PATTERN.test(product)) throw new Error("product must be lowercase letters, digits and hyphens");
  if (!BRANCH_PATTERN.test(defaultBranch)) throw new Error("defaultBranch has unexpected characters");
  const partPath = input.partPath.replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
  if (!PART_PATH_PATTERN.test(partPath)) throw new Error("partPath must be . or a plain relative directory");
  const actionSha = input.actionSha ?? PLACEHOLDER_ACTION_SHA;
  if (!/^[0-9a-f]{40}$/.test(actionSha)) throw new Error("actionSha must be a 40-character commit SHA");
  const ownerIds = input.ownerIds ?? DEFAULT_OWNER_IDS;
  if (ownerIds.length === 0 || ownerIds.some((id) => !OWNER_ID_PATTERN.test(id))) throw new Error("ownerIds must be GitHub user IDs");
  const config = cloudflareWorkersConfigSchema.parse(input.config);
  if (config.deploySecret === undefined) throw new Error("config.deploySecret is needed to render the release workflow");
  if (config.wranglerConfig.endsWith(".toml")) throw new Error("the release workflow reads wrangler.jsonc or wrangler.json, not wrangler.toml");
  const action = `anlinguist/globalhost/packages/action@${actionSha} # globalhost-action-sha (set by \`globalhost install\`)`;
  const configPath = partPath === "." ? config.wranglerConfig : `${partPath}/${config.wranglerConfig}`;
  const cut = config.wranglerConfig.lastIndexOf("/");
  return `# globalhost release, cloudflare-workers adapter (ADR-0035, docs/PROFILES.md §3). Rendered by the adapter; part of the
# release execution set (ADR-0015 §10), so any change to this file escalates to the owner.
# On a push to the default branch:
#   verify   the pushed commit must be an owner's PR merge. The owner IDs are written here, never read from factory.yaml
#            or a repo variable.
#   build    the product's npm build and a Wrangler dry run that bundles the Worker, with no cloud identity and no
#            secrets; uploads the bundle and the static assets.
#   deploy   runs no product code. As ${product}-worker-release it reads the Worker's deploy token from Secret Manager,
#            rebuilds the Wrangler configuration from this commit's ${config.wranglerConfig.slice(cut + 1)}, uploads a version of
#            ${config.worker} with the pinned Wrangler and deploys it. The token is scoped to that one Worker and can't
#            change its routes or custom domains. If the Worker doesn't report this commit, the version that served
#            before is deployed again (when exactly one did) and the job fails.
#   observe  waits for the Worker's /api/health to report the merged commit, then reports on the PR.
# Repo variables (identifiers, not secrets): GLOBALHOST_WORKER_RELEASE_WIF_PROVIDER, GLOBALHOST_WORKER_RELEASE_SA,
# GLOBALHOST_APP_SLUG. Restrict the \`${RELEASE_ENVIRONMENT}\` environment to the default branch.
name: globalhost-release

on:
  push:
    branches: [${defaultBranch}]
    tags-ignore: ["**"]

permissions: {}

# One run per commit; a re-run replaces the comment it wrote.
concurrency:
  group: globalhost-release-\${{ github.sha }}
  cancel-in-progress: false

jobs:
  verify:
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: read # the repo's default branch
      pull-requests: read # the pushed commit's PRs and who merged them
    steps:
      - uses: ${action}
        with:
          step: verify-owner-merge
          owner-ids: "${ownerIds.join(",")}"
        env:
          GITHUB_TOKEN: \${{ github.token }}

  build:
    needs: verify
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    # Runs the product's build, so it gets nothing else: no id-token, no secrets, no environment.
    permissions:
      contents: read
    steps:
${renderBuildSteps(config, partPath, "release", "release")}
  deploy:
    needs: [verify, build]
    runs-on: ubuntu-24.04
    timeout-minutes: ${DEPLOY_JOB_MINUTES}
    environment: ${RELEASE_ENVIRONMENT}
    # One deploy at a time. A queued one is replaced by a newer push, which descends from it.
    concurrency:
      group: globalhost-release-deploy
      cancel-in-progress: false
    permissions:
      contents: read # this commit's Wrangler configuration, and the compare API for the descendant check
      id-token: write # WIF as ${product}-worker-release
    steps:
      # Only the Wrangler configuration, as data: nothing from the repo runs in this job.
      - uses: ${PINNED_ACTIONS.checkout}
        with:
          persist-credentials: false
          sparse-checkout: /${configPath}
          sparse-checkout-cone-mode: false
          path: source
      - uses: ${PINNED_ACTIONS.downloadArtifact}
        with:
          name: release
          path: \${{ runner.temp }}/release
      - uses: ${PINNED_ACTIONS.googleAuth}
        with:
          workload_identity_provider: \${{ vars.GLOBALHOST_WORKER_RELEASE_WIF_PROVIDER }}
          service_account: \${{ vars.GLOBALHOST_WORKER_RELEASE_SA }}
      - uses: ${action}
        with:
          step: worker-release-deploy
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GLOBALHOST_WORKER: "${config.worker}"
          GLOBALHOST_WORKER_HEALTH_URL: "${config.healthUrl}"
          GLOBALHOST_WORKER_CONFIG: \${{ github.workspace }}/source/${configPath}
          GLOBALHOST_WORKER_ARTIFACT: \${{ runner.temp }}/release
          GLOBALHOST_WORKER_DEPLOY_SECRET: "${config.deploySecret}"

  observe:
    needs: [verify, deploy]
    # Also after a failed or cancelled deploy, so the PR hears that prod didn't change.
    if: always() && needs.verify.result == 'success'
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    permissions:
      contents: read
      issues: write # comment on and close the factory issue
      pull-requests: write # comment on the merged PR and list a commit's PRs
      checks: read # the merge App's decision record on a merged head: did the merge policy merge it by itself (ADR-0034)
    steps:
      - uses: ${action}
        with:
          step: observe
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GLOBALHOST_APP_SLUG: \${{ vars.GLOBALHOST_APP_SLUG }}
`;
}
