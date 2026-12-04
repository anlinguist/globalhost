// What the cloud-run adapter renders into a product repo: the release workflow (ADR-0033 §5), which is the adapter's
// whole release execution set. `templates/cloud-run/` holds it rendered for a sample product; a test keeps that
// byte-identical to this code, so CI's zizmor and actionlint check exactly what the adapter renders.
import { fileURLToPath } from "node:url";
import { cloudRunConfigSchema, type CloudRunConfig, type CloudRunConfigInput } from "./config.js";
import { ROLLBACK_ATTEMPTS } from "./rollout.js";
import { OPERATION_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./run-api.js";

/** Same path as the observer-only template, which this replaces. */
export const RELEASE_WORKFLOW = ".github/workflows/globalhost-release.yml";
/** The GitHub environment the deploy job runs in; the `<product>-deploy` WIF binding requires it. */
export const RELEASE_ENVIRONMENT = "release";
/** The owner (anlinguist). Written into the workflow file, never read from factory.yaml or a repo variable. */
export const DEFAULT_OWNER_IDS: readonly string[] = Object.freeze(["47403803"]);
export const PLACEHOLDER_ACTION_SHA = "0".repeat(40);
/** BuildKit for the credential-free build, pinned by digest (v0.32.0). */
export const BUILDKIT_IMAGE = "moby/buildkit:v0.32.0@sha256:1f8167fcb0eca5b7126353d35299386945cbb8949cc516c592a49f80cfce4fa2";

/** Third-party actions, pinned by commit SHA (the same pins as gce-vm-pull's workflow). */
export const PINNED_ACTIONS = Object.freeze({
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  uploadArtifact: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
  downloadArtifact: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2",
  googleAuth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
});

const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,100}$/;
const OWNER_ID_PATTERN = /^[1-9][0-9]{0,15}$/;
const PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

export interface RenderInput {
  defaultBranch: string;
  /** environments.prod.gcpProject: where the service runs. */
  prodProject: string;
  config: CloudRunConfigInput;
  actionSha?: string;
  ownerIds?: readonly string[];
}

/** Minutes the rollback step may take: every attempt's write timing out, plus installing the factory action. */
export const ROLLBACK_STEP_MINUTES = Math.ceil((ROLLBACK_ATTEMPTS * (OPERATION_TIMEOUT_MS + 3 * REQUEST_TIMEOUT_MS)) / 60_000) + 5;
/** Pushing the image and installing the factory action, generously. */
const PUSH_AND_SETUP_MINUTES = 30;

/** The download and auth steps before the deploy step. */
const PRE_STEPS_MINUTES = 10;

/**
 * Timeouts for the deploy job. The deploy step's covers its worst case: every health window at its longest, every
 * write waiting out its operation, then its own rollback. If it is hit anyway, the step fails and the rollback step
 * runs with its own budget, which the job's timeout leaves room for: the job can't time out mid-rollback.
 */
export function deployTimeouts(config: CloudRunConfig): { stepMinutes: number; jobMinutes: number } {
  const { health, rollout } = config;
  const probeMs = health.intervalSeconds * 1000 + 2 * health.maxLatencyMs;
  const windowsMs = (rollout.steps.length + 1) * health.probes * probeMs + rollout.steps.length * (rollout.soakSeconds * 1000 + probeMs);
  const writesMs = (rollout.steps.length + 2) * (OPERATION_TIMEOUT_MS + 3 * REQUEST_TIMEOUT_MS);
  const inStepRollbackMs = ROLLBACK_ATTEMPTS * (OPERATION_TIMEOUT_MS + 3 * REQUEST_TIMEOUT_MS);
  const stepMinutes = Math.ceil((windowsMs + writesMs + inStepRollbackMs) / 60_000) + PUSH_AND_SETUP_MINUTES;
  return { stepMinutes, jobMinutes: PRE_STEPS_MINUTES + stepMinutes + ROLLBACK_STEP_MINUTES + 5 };
}

const FACTORY_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const TEMPLATE_DIR = `${FACTORY_ROOT}templates/cloud-run/`;

export function renderReleaseWorkflow(input: RenderInput): string {
  const { defaultBranch, prodProject } = input;
  if (!BRANCH_PATTERN.test(defaultBranch)) throw new Error("defaultBranch has unexpected characters");
  if (!PROJECT_PATTERN.test(prodProject)) throw new Error("prodProject must be a GCP project id");
  const actionSha = input.actionSha ?? PLACEHOLDER_ACTION_SHA;
  if (!/^[0-9a-f]{40}$/.test(actionSha)) throw new Error("actionSha must be a 40-character commit SHA");
  const ownerIds = input.ownerIds ?? DEFAULT_OWNER_IDS;
  if (ownerIds.length === 0 || ownerIds.some((id) => !OWNER_ID_PATTERN.test(id))) throw new Error("ownerIds must be GitHub user IDs");
  const config = cloudRunConfigSchema.parse(input.config);
  // Every value is from a closed character set (config.ts), so the JSON has no quote that could end the YAML string.
  const configJson = JSON.stringify({ ...config, releaseInputs: undefined });
  if (configJson.includes("'")) throw new Error("config renders with a quote");
  const action = `anlinguist/globalhost/packages/action@${actionSha} # globalhost-action-sha (set by \`globalhost install\`)`;
  const { stepMinutes, jobMinutes } = deployTimeouts(config);
  if (jobMinutes > 360) throw new Error("the rollout's worst case exceeds GitHub's 6-hour job limit; use fewer steps or shorter soaks");

  return `# globalhost release, cloud-run adapter (ADR-0033, ADR-0015 §9). Rendered by the adapter; it is the adapter's release
# execution set (ADR-0015 §10), so any change to this file escalates to the owner.
# On a push to the default branch:
#   verify   the pushed commit must be an owner's PR merge. The owner IDs are written here, never read from factory.yaml
#            or a repo variable.
#   build    docker buildx with no cloud identity, no secrets and no registry: exports an OCI image layout and its digest.
#   deploy   runs no product code. As the deployer, verifies the layout against the build's digest, pushes exactly those
#            bytes to Artifact Registry, then rolls out: tagged no-traffic revision, health checks, traffic
#            ${config.rollout.steps.join("% → ")}%, each soaked ${config.rollout.soakSeconds}s and checked; any failure puts 100% back on the previous revision.
#            If the job fails or is cancelled, its last step does the same again from what Cloud Run records.
#   observe  runs whatever the deploy's result: confirms the service serves the merged commit by digest, or reports
#            the rollback (or a rollback that didn't finish), on the PR and to the owner's phone.
# Repo variables (identifiers, not secrets): GLOBALHOST_RUN_DEPLOY_WIF_PROVIDER, GLOBALHOST_RUN_DEPLOY_SA,
# GLOBALHOST_RELEASE_WIF_PROVIDER, GLOBALHOST_RELEASE_SA, GLOBALHOST_APP_SLUG. Optional: GLOBALHOST_NOTIFY_URL.
# Restrict the \`${RELEASE_ENVIRONMENT}\` environment to the default branch.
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
    # Runs the product's Dockerfile, so it gets nothing else: no id-token, no secrets, no environment, no registry.
    permissions:
      contents: read
    outputs:
      digest: \${{ steps.image.outputs.digest }}
    steps:
      - uses: ${PINNED_ACTIONS.checkout}
        with:
          persist-credentials: false
      - name: Build the image as an OCI layout
        id: image
        env:
          BUILDKIT_IMAGE: ${BUILDKIT_IMAGE}
        run: |
          docker buildx create --name globalhost --driver docker-container --driver-opt "image=$BUILDKIT_IMAGE" --use
          docker buildx build --platform linux/amd64 --provenance=false --sbom=false \\
            --file ${config.build.dockerfile} --output "type=oci,dest=$RUNNER_TEMP/image,tar=false" ${config.build.context}
          digest="$(jq -r '.manifests[0].digest' "$RUNNER_TEMP/image/index.json")"
          echo "digest=$digest" >> "$GITHUB_OUTPUT"
      - uses: ${PINNED_ACTIONS.uploadArtifact}
        with:
          name: image
          path: \${{ runner.temp }}/image
          if-no-files-found: error
          retention-days: 1
          compression-level: 0

  deploy:
    needs: [verify, build]
    runs-on: ubuntu-24.04
    # Room for the deploy step's worst case and then the rollback step's (deployTimeouts in the adapter's render.ts).
    timeout-minutes: ${jobMinutes}
    environment: ${RELEASE_ENVIRONMENT}
    # One deploy at a time. A queued one is replaced by a newer push, which descends from it.
    concurrency:
      group: globalhost-release-deploy
      cancel-in-progress: false
    permissions:
      contents: read # the compare API, for the descendant check
      id-token: write # WIF as the deployer
    steps:
      - uses: ${PINNED_ACTIONS.downloadArtifact}
        with:
          name: image
          path: \${{ runner.temp }}/image
      - uses: ${PINNED_ACTIONS.googleAuth}
        with:
          workload_identity_provider: \${{ vars.GLOBALHOST_RUN_DEPLOY_WIF_PROVIDER }}
          service_account: \${{ vars.GLOBALHOST_RUN_DEPLOY_SA }}
      - uses: ${action}
        # Every health window and Cloud Run write at its limit, then its own rollback. Past this the step fails and
        # the rollback step below still runs.
        timeout-minutes: ${stepMinutes}
        with:
          step: cloud-run-deploy
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GLOBALHOST_OCI_LAYOUT: \${{ runner.temp }}/image
          GLOBALHOST_IMAGE_DIGEST: \${{ needs.build.outputs.digest }}
          GLOBALHOST_PROD_PROJECT: ${prodProject}
          GLOBALHOST_CLOUD_RUN_CONFIG: '${configJson}'
      # Cancelled, timed out or failed anywhere above: put 100% back on the previous revision unless the rollout
      # finished. Idempotent, reads only Cloud Run, runs no product code.
      - if: cancelled() || failure()
        uses: ${action}
        timeout-minutes: ${ROLLBACK_STEP_MINUTES}
        with:
          step: cloud-run-rollback
        env:
          GLOBALHOST_PROD_PROJECT: ${prodProject}
          GLOBALHOST_CLOUD_RUN_CONFIG: '${configJson}'

  observe:
    needs: [verify, deploy]
    # Also after a failed or cancelled deploy, so a rollback (or one that didn't finish) reaches the PR and the phone.
    if: always() && needs.verify.result == 'success'
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    permissions:
      contents: read
      issues: write # comment on and close the factory issue
      pull-requests: write # comment on the merged PR and list a commit's PRs
      id-token: write # WIF: read-only Cloud Run access in the prod project; notifications
    steps:
      - uses: ${PINNED_ACTIONS.googleAuth}
        with:
          workload_identity_provider: \${{ vars.GLOBALHOST_RELEASE_WIF_PROVIDER }}
          service_account: \${{ vars.GLOBALHOST_RELEASE_SA }}
      - uses: ${action}
        with:
          step: observe
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GLOBALHOST_APP_SLUG: \${{ vars.GLOBALHOST_APP_SLUG }}
          GLOBALHOST_NOTIFY_URL: \${{ vars.GLOBALHOST_NOTIFY_URL }}
          GLOBALHOST_DEPLOY_RESULT: \${{ needs.deploy.result }}
`;
}
