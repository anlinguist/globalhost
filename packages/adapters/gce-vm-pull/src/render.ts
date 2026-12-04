// What the gce-vm-pull adapter renders into a product repo: the release workflow and the VM's `deploy/` files
// (ADR-0022 Consequences: both belong to the release execution set). `templates/gce-vm-pull/` holds these files
// rendered for a sample product; a test keeps them byte-identical to this code, so CI's zizmor and actionlint check
// exactly what the adapter renders.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ALWAYS_PACKED, gceVmPullConfigSchema, type GceVmPullConfigInput } from "./config.js";
import { HEALTH_PATH } from "./health.js";
import { REPO_PATTERN } from "./manifest.js";

/** The release workflow's path: the same file name as the observer-only template, which it replaces. */
export const RELEASE_WORKFLOW = ".github/workflows/globalhost-release.yml";
export const PULLER_SCRIPT = "deploy/globalhost-pull.mjs";
/** Where the owner installs the puller on the VM: root-owned, outside the release root, so no release can replace it. */
export const PULLER_INSTALL_PATH = "/usr/local/lib/globalhost/globalhost-pull.mjs";
/** The GitHub environment the publish job runs in; the `<product>-release` WIF binding requires it. */
export const RELEASE_ENVIRONMENT = "release";
/** The owner (anlinguist). Written into the workflow file, never read from factory.yaml or a repo variable. */
export const DEFAULT_OWNER_IDS: readonly string[] = Object.freeze(["47403803"]);
/** `globalhost install` replaces this with the factory commit it installs from. */
export const PLACEHOLDER_ACTION_SHA = "0".repeat(40);

/** Third-party actions, pinned by commit SHA. */
export const PINNED_ACTIONS = Object.freeze({
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupNode: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0",
  uploadArtifact: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
  downloadArtifact: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2",
  googleAuth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
});

const PRODUCT_PATTERN = /^[a-z][a-z0-9-]{0,18}[a-z0-9]$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,100}$/;
const OWNER_ID_PATTERN = /^[1-9][0-9]{0,15}$/;

export interface RenderInput {
  /** factory.yaml `product`: names the units, the app user and the paths on the VM. */
  product: string;
  /** `owner/name`. */
  repo: string;
  defaultBranch: string;
  config: GceVmPullConfigInput;
  /** The globalhost commit the workflow's action is pinned to. */
  actionSha?: string;
  ownerIds?: readonly string[];
}

/** Repo-relative path → file content. */
export type RenderedFiles = Record<string, string>;

const FACTORY_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const TEMPLATE_DIR = `${FACTORY_ROOT}templates/gce-vm-pull/`;

export function renderReleaseFiles(input: RenderInput): RenderedFiles {
  const { product, repo, defaultBranch } = input;
  if (!PRODUCT_PATTERN.test(product)) throw new Error("product must be lowercase letters, digits and hyphens");
  if (!REPO_PATTERN.test(repo)) throw new Error("repo must be owner/name");
  if (!BRANCH_PATTERN.test(defaultBranch)) throw new Error("defaultBranch has unexpected characters");
  const actionSha = input.actionSha ?? PLACEHOLDER_ACTION_SHA;
  if (!/^[0-9a-f]{40}$/.test(actionSha)) throw new Error("actionSha must be a 40-character commit SHA");
  const ownerIds = input.ownerIds ?? DEFAULT_OWNER_IDS;
  if (ownerIds.length === 0 || ownerIds.some((id) => !OWNER_ID_PATTERN.test(id))) throw new Error("ownerIds must be GitHub user IDs");
  const config = gceVmPullConfigSchema.parse(input.config);
  const action = `anlinguist/globalhost/packages/action@${actionSha} # globalhost-action-sha (set by \`globalhost install\`)`;
  const pack = [...ALWAYS_PACKED, ...config.build.pack.filter((p) => !(ALWAYS_PACKED as readonly string[]).includes(p))];

  const workflow = `# globalhost release, gce-vm-pull adapter (ADR-0022 §8-10, docs/PROFILES.md §3). Rendered by the adapter; part of the
# release execution set (ADR-0015 §10), so any change to this file escalates to the owner.
# On a push to the default branch:
#   verify   the pushed commit must be an owner's PR merge. The owner IDs are written here, never read from factory.yaml
#            or a repo variable.
#   build    the product's npm build, with no cloud identity and no secrets; packs the output and runtime dependencies.
#   publish  runs no product code. As ${product}-release it signs {repo, sha, sha256} with Cloud KMS, uploads the
#            release create-only and repoints current.json. It refuses a commit that isn't a descendant of the last one.
#   observe  waits up to 15 min for the app's ${HEALTH_PATH} to report the merged commit, then reports on the PR.
# The VM pulls and verifies releases itself (deploy/globalhost-pull.mjs); nothing here can reach the VM.
# Repo variables (identifiers, not secrets): GLOBALHOST_VM_RELEASE_WIF_PROVIDER, GLOBALHOST_VM_RELEASE_SA,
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
      - uses: ${PINNED_ACTIONS.checkout}
        with:
          persist-credentials: false
      - uses: ${PINNED_ACTIONS.setupNode}
        with:
          node-version: ${config.build.nodeVersion}
          package-manager-cache: false
      - name: Install and build
        run: |
          npm ci
${config.build.scripts.map((s) => `          npm run ${s}`).join("\n")}
      - name: Runtime dependencies only (the VM never runs npm)
        run: |
          rm -rf node_modules
          npm ci --omit=dev --ignore-scripts
      - name: Pack
        # --hard-dereference: the VM refuses hardlinks, so they're packed as plain copies.
        run: tar -czf "$RUNNER_TEMP/release.tgz" --hard-dereference --owner=0 --group=0 --numeric-owner -- ${pack.join(" ")}
      - uses: ${PINNED_ACTIONS.uploadArtifact}
        with:
          name: release
          path: \${{ runner.temp }}/release.tgz
          if-no-files-found: error
          retention-days: 1
          compression-level: 0

  publish:
    needs: [verify, build]
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    environment: ${RELEASE_ENVIRONMENT}
    # One publish at a time. A queued one is replaced by a newer push, which descends from it.
    concurrency:
      group: globalhost-release-publish
      cancel-in-progress: false
    permissions:
      contents: read # the compare API, for the descendant check
      id-token: write # WIF as ${product}-release
    steps:
      - uses: ${PINNED_ACTIONS.downloadArtifact}
        with:
          name: release
          path: \${{ runner.temp }}/release
      - uses: ${PINNED_ACTIONS.googleAuth}
        with:
          workload_identity_provider: \${{ vars.GLOBALHOST_VM_RELEASE_WIF_PROVIDER }}
          service_account: \${{ vars.GLOBALHOST_VM_RELEASE_SA }}
      - uses: ${action}
        with:
          step: vm-release-publish
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GLOBALHOST_RELEASE_TARBALL: \${{ runner.temp }}/release/release.tgz
          GLOBALHOST_RELEASE_BUCKET: ${config.bucket}
          GLOBALHOST_RELEASE_KMS_KEY: ${config.signingKey}
          GLOBALHOST_RELEASE_PQ_KMS_KEY: ${config.pqSigningKey}

  observe:
    needs: publish
    runs-on: ubuntu-24.04
    # Health is polled for up to 15 minutes; the rest is setup.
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

  const root = `/opt/${product}`;
  const pullService = `# globalhost release puller for ${product} (ADR-0022 §9), run by ${product}-pull.timer. Installed once by the owner
# (packages/adapters/gce-vm-pull/README.md); releases never change it.
[Unit]
Description=globalhost release puller for ${product}
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=root
Environment=GLOBALHOST_PRODUCT=${product}
Environment=GLOBALHOST_REPO=${repo}
Environment=GLOBALHOST_BUCKET=${config.bucket}
Environment=GLOBALHOST_HEALTH_URL=http://127.0.0.1:${config.port}${HEALTH_PATH}
Environment=GLOBALHOST_PUBLIC_KEY=/etc/${product}/release-signing.pem
Environment=GLOBALHOST_PQ_PUBLIC_KEY=/etc/${product}/release-signing-slhdsa.pem
Environment=GLOBALHOST_RELEASE_ROOT=${root}
ExecStart=${config.nodePath} ${PULLER_INSTALL_PATH} check
# 75: a network error, retried on the next tick; not a failed unit.
SuccessExitStatus=75
TimeoutStartSec=15min
# It writes only the release root (which the owner creates), and can't see the app's data or secrets.
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
# Even a hostile archive can't make a device node or a setuid file (the puller refuses both anyway).
PrivateDevices=yes
RestrictSUIDSGID=yes
CapabilityBoundingSet=~CAP_MKNOD CAP_SYS_ADMIN CAP_SYS_MODULE CAP_SYS_RAWIO
ReadWritePaths=${root}
InaccessiblePaths=-/var/lib/${product}
InaccessiblePaths=-/etc/${product}/app.env
`;

  const pullTimer = `# Checks for a new ${product} release a minute after the last check finished (ADR-0022 §9).
[Unit]
Description=Check for a new ${product} release every minute

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
`;

  const appService = `# ${product}, run from the release the puller installed (ADR-0022 §9, §11). Data lives in /var/lib/${product} and is
# never part of a release; secrets live in /etc/${product}/app.env (root-owned, mode 0600, set by the owner).
[Unit]
Description=${product}
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=${product}
Group=${product}
WorkingDirectory=${root}/current
# GLOBALHOST_RELEASE_COMMIT, written by the puller; ${HEALTH_PATH} reports it as {"commit": "<sha>"}.
EnvironmentFile=${root}/current/.release.env
EnvironmentFile=/etc/${product}/app.env
Environment=NODE_ENV=production
Environment=PORT=${config.port}
Environment=DATA_DIR=/var/lib/${product}
ExecStart=${config.nodePath} ${root}/current/${config.entrypoint}
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateDevices=yes
RestrictSUIDSGID=yes
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/${product}

[Install]
WantedBy=multi-user.target
`;

  return {
    [RELEASE_WORKFLOW]: workflow,
    [PULLER_SCRIPT]: readFileSync(`${TEMPLATE_DIR}deploy/globalhost-pull.mjs`, "utf8"),
    [`deploy/${product}-pull.service`]: pullService,
    [`deploy/${product}-pull.timer`]: pullTimer,
    [`deploy/${product}.service`]: appService,
  };
}
