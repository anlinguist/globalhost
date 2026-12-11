// The two preview workflows for a part previewed as a Worker Preview (ADR-0035 decision 5; the same split as ADR-0016):
//   globalhost-preview-build.yml  on `pull_request`: builds the pull request's code with no identity and no secrets.
//   globalhost-preview.yml        from the default branch only (`workflow_run`, `pull_request_target`): uploads that
//                                 build as the preview pr-<n> of the preview-only Worker, comments, and deletes it on
//                                 close. It never checks out or runs the pull request's code.
// Every value rendered into either file is a closed character set.
import { cloudflareWorkersConfigSchema, DEPLOY_SECRET_PATTERN, type CloudflareWorkersConfigInput } from "./config.js";
import { MAX_PREVIEWED_WORKER_NAME, previewWorkerName } from "./preview.js";
import { BRANCH_PATTERN, OWNER_ID_PATTERN, PART_PATH_PATTERN, PINNED_ACTIONS, PLACEHOLDER_ACTION_SHA, PRODUCT_PATTERN, renderBuildSteps } from "./render.js";

export const PREVIEW_BUILD_WORKFLOW = ".github/workflows/globalhost-preview-build.yml";
export const PREVIEW_WORKFLOW = ".github/workflows/globalhost-preview.yml";
/** The GitHub environment the deploy and teardown jobs run in (infra/factory's WORKER_PREVIEW_ENVIRONMENT). */
export const PREVIEW_ENVIRONMENT = "preview-deploy";
export const PREVIEW_ZONE = "globalhost.ai";
/** github-actions[bot]: the author of the preview comments this workflow replaces. */
const ACTIONS_BOT_ID = "41898282";
const PART_PATTERN = /^[a-z][a-z0-9]{0,19}$/;

export interface PreviewRenderInput {
  product: string;
  /** The factory.yaml part name; `<product>-<part>` is the preview hosts' prefix. */
  part: string;
  defaultBranch: string;
  partPath: string;
  config: CloudflareWorkersConfigInput;
  /** `projects/<project>/secrets/<name>`: the preview-only Worker's token (infra/factory `workerPreviews` output). */
  previewSecret: string;
  /** Who may cause a preview: the owner and the factory bot (infra/factory `previewActorIds`). */
  actorIds: readonly string[];
  actionSha?: string;
}

export function renderPreviewWorkflows(input: PreviewRenderInput): { build: string; preview: string } {
  const { product, part, defaultBranch } = input;
  if (!PRODUCT_PATTERN.test(product) || product.includes("--")) throw new Error("product must be lowercase letters, digits and single hyphens");
  if (!PART_PATTERN.test(part)) throw new Error("part must be a factory.yaml part name");
  if (!BRANCH_PATTERN.test(defaultBranch)) throw new Error("defaultBranch has unexpected characters");
  const partPath = input.partPath.replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
  if (!PART_PATH_PATTERN.test(partPath)) throw new Error("partPath must be . or a plain relative directory");
  const actionSha = input.actionSha ?? PLACEHOLDER_ACTION_SHA;
  if (!/^[0-9a-f]{40}$/.test(actionSha)) throw new Error("actionSha must be a 40-character commit SHA");
  if (input.actorIds.length === 0 || input.actorIds.some((id) => !OWNER_ID_PATTERN.test(id))) throw new Error("actorIds must be GitHub user IDs");
  if (!DEPLOY_SECRET_PATTERN.test(input.previewSecret)) throw new Error("previewSecret must be projects/<project>/secrets/<name>");
  const config = cloudflareWorkersConfigSchema.parse(input.config);
  if (config.wranglerConfig.endsWith(".toml")) throw new Error("the preview workflow reads wrangler.jsonc or wrangler.json, not wrangler.toml");
  if (config.worker.length > MAX_PREVIEWED_WORKER_NAME || config.worker.includes("--")) {
    throw new Error(`a previewed Worker's name is at most ${MAX_PREVIEWED_WORKER_NAME} characters, without \`--\``);
  }
  const hostPrefix = `${product}-${part}`;
  // `<prefix>-pr-<7 digits>` must be one DNS label.
  if (hostPrefix.length + "-pr-".length + 7 > 63) throw new Error("the preview host label would be longer than 63 characters");
  const action = `anlinguist/globalhost/packages/action@${actionSha} # globalhost-action-sha (set by \`globalhost install\`)`;
  const configPath = partPath === "." ? config.wranglerConfig : `${partPath}/${config.wranglerConfig}`;
  const previewWorker = previewWorkerName(config.worker);
  const actors = JSON.stringify(input.actorIds);

  const build = `# globalhost previews, step 1, cloudflare-workers adapter (ADR-0035 decision 5, ADR-0016). Rendered by the adapter.
# Builds the pull request's code. It has no cloud identity, no secrets and a read-only token, so there is nothing
# here for that code to take. globalhost-preview.yml (step 2, from ${defaultBranch} only) uploads what this builds.
name: globalhost-preview-build

on:
  pull_request:
    branches: [${defaultBranch}]

permissions: {}

concurrency:
  group: globalhost-preview-build-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    permissions:
      contents: read
    steps:
${renderBuildSteps(config, partPath, "preview", "preview-worker")}
`;

  const preview = `# globalhost previews, step 2, cloudflare-workers adapter (ADR-0035 decision 5, ADR-0016). Rendered by the adapter.
# Each PR gets https://${hostPrefix}-pr-<n>.${PREVIEW_ZONE} behind Cloudflare Access: the preview pr-<n> of the preview-only
# Worker ${previewWorker}, served through the preview router. That Worker has no routes and none of production's
# secrets or bindings; a preview gets what the \`previews\` block of ${defaultBranch}'s Wrangler configuration declares.
#
# This file only ever runs from ${defaultBranch} (workflow_run, pull_request_target), and the WIF provider accepts tokens
# only from ${defaultBranch}'s copy of it, so no PR can change what runs with these credentials. It never checks out or
# runs PR code: it takes the bundle globalhost-preview-build.yml built, as data.
# - resolve:   the build succeeded for a same-repo PR into ${defaultBranch}, caused by the owner or the factory bot, and
#              ${defaultBranch}'s factory.yaml doesn't disable previews for the part.
# - deploy:    as ${product}-wpreview, reads the preview Worker's token from Secret Manager and uploads the build with the
#              pinned Wrangler. The token is scoped to ${previewWorker} alone and can't touch ${config.worker}.
# - comment:   a fresh preview comment for each new head (the bot's previous one is deleted).
# - teardown:  on close, deletes the preview.
# Repo variables (identifiers, not secrets): GLOBALHOST_WORKER_PREVIEW_WIF_PROVIDER, GLOBALHOST_WORKER_PREVIEW_SA.
# Restrict the \`${PREVIEW_ENVIRONMENT}\` environment to ${defaultBranch}.
name: globalhost-preview

on:
  # zizmor: ignore[dangerous-triggers] runs ${defaultBranch}'s copy only; no PR code is checked out or executed.
  workflow_run:
    workflows: [globalhost-preview-build]
    types: [completed]
  # zizmor: ignore[dangerous-triggers] teardown only: deletes a preview, no checkout.
  pull_request_target:
    branches: [${defaultBranch}]
    types: [closed]

permissions: {}

env:
  HOST_PREFIX: ${hostPrefix}
  ZONE: ${PREVIEW_ZONE}
  DEFAULT_BRANCH: ${defaultBranch}

jobs:
  resolve:
    name: resolve
    # The owner or the factory App's bot caused the build; same-repo branch only.
    if: >-
      github.event_name == 'workflow_run' &&
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.head_repository.full_name == github.repository &&
      contains(fromJSON('${actors}'), format('{0}', github.event.workflow_run.actor.id))
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
    outputs:
      enabled: \${{ steps.config.outputs.enabled }}
      pr: \${{ steps.pr.outputs.pr }}
      sha: \${{ steps.pr.outputs.sha }}
    steps:
      - id: pr
        name: Find the PR this build was for
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          HEAD_SHA: \${{ github.event.workflow_run.head_sha }}
          HEAD_BRANCH: \${{ github.event.workflow_run.head_branch }}
        run: |
          # The open PR into the default branch whose head is exactly the commit that was built. A failed listing
          # fails the job; it doesn't read as "no PR".
          gh api "repos/\${REPO}/pulls?state=open&base=\${DEFAULT_BRANCH}&per_page=100" --paginate > "$RUNNER_TEMP/pulls.json"
          pr="$(jq -rs --arg sha "$HEAD_SHA" --arg ref "$HEAD_BRANCH" --arg repo "$REPO" \\
            '[.[][] | select(.head.sha == $sha and .head.ref == $ref and .head.repo.full_name == $repo) | .number][0] // empty' "$RUNNER_TEMP/pulls.json")"
          if ! [[ "$pr" =~ ^[1-9][0-9]{0,6}$ ]] || ! [[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]; then echo "::notice::no open PR into the default branch at this commit"; exit 0; fi
          { echo "pr=$pr"; echo "sha=$HEAD_SHA"; } >> "$GITHUB_OUTPUT"
      - uses: ${PINNED_ACTIONS.checkout}
        if: steps.pr.outputs.pr != ''
        with:
          ref: ${defaultBranch}
          sparse-checkout: /factory.yaml
          sparse-checkout-cone-mode: false
          persist-credentials: false
      - id: config
        name: Check the default branch's factory.yaml allows previews
        if: steps.pr.outputs.pr != ''
        run: |
          # Not \`// true\`: the alternative operator treats an explicit false as missing.
          enabled="$(yq -r '.parts.${part}.preview.enabled' factory.yaml)"
          [ "$enabled" = null ] && enabled=true
          if [ "$enabled" != true ]; then echo "::notice::previews are disabled in the default branch's factory.yaml"; enabled=false; fi
          echo "enabled=$enabled" >> "$GITHUB_OUTPUT"

  deploy:
    name: deploy
    needs: resolve
    if: needs.resolve.outputs.enabled == 'true'
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    # Picks the identity (the WIF provider requires this environment); deployment branches: ${defaultBranch} only.
    environment: ${PREVIEW_ENVIRONMENT}
    concurrency:
      group: globalhost-preview-\${{ needs.resolve.outputs.pr }}
      cancel-in-progress: false
    permissions:
      contents: read # the default branch's Wrangler configuration
      actions: read # the build run's artifact
      pull-requests: read # is the PR still open at this commit, now that this job holds its slot
      id-token: write # WIF as ${product}-wpreview
    steps:
      # Only the default branch's Wrangler configuration, as data: nothing from the repo or the PR runs in this job.
      - uses: ${PINNED_ACTIONS.checkout}
        with:
          ref: ${defaultBranch}
          persist-credentials: false
          sparse-checkout: /${configPath}
          sparse-checkout-cone-mode: false
          path: source
      - uses: ${PINNED_ACTIONS.downloadArtifact}
        with:
          name: preview-worker
          path: \${{ runner.temp }}/preview
          run-id: \${{ github.event.workflow_run.id }}
          github-token: \${{ github.token }}
      - uses: ${PINNED_ACTIONS.googleAuth}
        with:
          workload_identity_provider: \${{ vars.GLOBALHOST_WORKER_PREVIEW_WIF_PROVIDER }}
          service_account: \${{ vars.GLOBALHOST_WORKER_PREVIEW_SA }}
      - uses: ${action}
        with:
          step: worker-preview-deploy
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GLOBALHOST_DEFAULT_BRANCH: "${defaultBranch}"
          GLOBALHOST_WORKER: "${config.worker}"
          GLOBALHOST_PREVIEW_PR: \${{ needs.resolve.outputs.pr }}
          GLOBALHOST_PREVIEW_SHA: \${{ needs.resolve.outputs.sha }}
          GLOBALHOST_WORKER_CONFIG: \${{ github.workspace }}/source/${configPath}
          GLOBALHOST_WORKER_ARTIFACT: \${{ runner.temp }}/preview
          GLOBALHOST_WORKER_PREVIEW_SECRET: "${input.previewSecret}"

  comment:
    name: comment
    needs: [resolve, deploy]
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    # One comment change at a time per PR; a run for a head the PR has moved past then posts nothing.
    concurrency:
      group: globalhost-preview-comment-\${{ needs.resolve.outputs.pr }}
      cancel-in-progress: false
    permissions:
      pull-requests: write # post the preview comment and delete the bot's previous one
    env:
      PR: \${{ needs.resolve.outputs.pr }}
      SHA: \${{ needs.resolve.outputs.sha }}
    steps:
      - name: Comment on the PR
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
        run: |
          host="\${HOST_PREFIX}-pr-\${PR}.\${ZONE}"
          {
            echo "<!-- globalhost-preview -->"
            echo "### Preview: https://\${host}"
            echo
            echo "Behind Cloudflare Access (owner login). Commit \\\`\${SHA::12}\\\`, a Worker preview with preview settings only."
          } > "$RUNNER_TEMP/body.md"
          # A run for a head the PR has since moved past posts nothing: the newer head's run will.
          head="$(gh api "repos/\${REPO}/pulls/\${PR}" --jq '.head.sha')"
          if [ "$head" != "$SHA" ]; then echo "::notice::PR #\${PR} has moved past \${SHA::12}; no comment"; exit 0; fi
          new="$(gh api -X POST "repos/\${REPO}/issues/\${PR}/comments" -F "body=@\${RUNNER_TEMP}/body.md" --jq '.id')"
          if ! [[ "$new" =~ ^[1-9][0-9]*$ ]]; then echo "::error::posting the preview comment failed"; exit 1; fi
          gh api "repos/\${REPO}/issues/\${PR}/comments" --paginate \\
            --jq '.[] | select(.user.id == ${ACTIONS_BOT_ID} and .user.type == "Bot" and (.body | startswith("<!-- globalhost-preview -->"))) | .id' \\
            > "$RUNNER_TEMP/old-comments"
          while read -r old; do
            if [[ "$old" =~ ^[1-9][0-9]*$ ]] && [ "$old" != "$new" ]; then
              gh api -X DELETE "repos/\${REPO}/issues/comments/\${old}" > /dev/null || echo "::warning::couldn't delete an earlier preview comment"
            fi
          done < "$RUNNER_TEMP/old-comments"

  teardown:
    name: teardown
    # A fork's PR never had a preview: no credentialed run for a stranger opening and closing one.
    if: github.event_name == 'pull_request_target' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    environment: ${PREVIEW_ENVIRONMENT}
    concurrency:
      group: globalhost-preview-\${{ github.event.pull_request.number }}
      cancel-in-progress: false
    permissions:
      id-token: write # WIF as ${product}-wpreview
    steps:
      - uses: ${PINNED_ACTIONS.googleAuth}
        with:
          workload_identity_provider: \${{ vars.GLOBALHOST_WORKER_PREVIEW_WIF_PROVIDER }}
          service_account: \${{ vars.GLOBALHOST_WORKER_PREVIEW_SA }}
      - uses: ${action}
        with:
          step: worker-preview-delete
        env:
          GLOBALHOST_DEFAULT_BRANCH: "${defaultBranch}"
          GLOBALHOST_WORKER: "${config.worker}"
          GLOBALHOST_PREVIEW_PR: \${{ github.event.pull_request.number }}
          GLOBALHOST_WORKER_PREVIEW_SECRET: "${input.previewSecret}"
`;
  return { build, preview };
}
