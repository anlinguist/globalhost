# @globalhost/adapter-cloudflare-workers

The `cloudflare-workers` deploy adapter (ADR-0035): a Cloudflare Worker, with or without static assets.

```yaml
release:
  - adapter: cloudflare-workers
    config:
      worker: example-site                         # the script name in the Wrangler configuration
      healthUrl: https://example.com/api/health    # 200 {"commit":"<40-hex sha>"}, nothing else
      wranglerConfig: wrangler.jsonc               # default; relative to the part's path
      assets: dist/public                          # the built static assets, if the Worker has any
      build: { scripts: [build] }                  # npm scripts the build job runs (default), nodeVersion 24
      deploySecret: projects/globalhost-factory/secrets/example-worker-deploy   # from the stack output
```

`healthUrl` must be a public DNS name (lowercase, no port, no IP address). `wranglerConfig` must be a tracked file at
most two directories below the part, never under `dist`, `build`, `out` or `node_modules`; the release workflow reads
`wrangler.jsonc` or `wrangler.json`, not `wrangler.toml`.

| File | What it is |
|---|---|
| `src/config.ts` | the config schema; every value is a closed character set, since it ends up in a workflow file |
| `src/index.ts` | the adapter: release execution set, release safety, the observer's health check |
| `src/render.ts` | renders `.github/workflows/globalhost-release.yml` for a product |
| `src/deploy.ts` | the deploy job (`globalhost dispatch worker-release-deploy`) |
| `templates/cloudflare-workers/` | the workflow rendered for a sample product; a test keeps it identical to `render.ts`, and CI lints it |

## The release workflow

On a push to the default branch: `verify` (the commit is an owner's PR merge), `build`, `deploy`, `observe`.

- **build** has no identity and no secrets. It runs `npm ci`, the configured npm scripts, and the product's own
  Wrangler as a dry run (`wrangler deploy --dry-run --outdir`), which writes one bundled module. Wrangler must be a
  devDependency of the product. The bundle (renamed `index.js`) and the assets directory are uploaded as the artifact.
  A Worker that needs a second module (wasm, text) can't be released this way yet: the deploy job takes exactly one.
- **deploy** runs in the `release` environment as `<product>-worker-release` and runs no product code. It checks out
  only the Wrangler configuration, reads the deploy token from Secret Manager, and then:
  1. refuses a build output that holds anything but `worker/index.js` and `assets/`, or a symlink, a Wrangler
     configuration, `.wrangler`, `.env*` or `.dev.vars*` anywhere in it;
  2. rebuilds the Wrangler configuration from an allowlist of keys (`ALLOWED_CONFIG_KEYS`), setting `main`,
     `assets.directory` and `no_bundle` itself. A `build` command, `env`, `alias`, `define`, `rules` or any other key
     outside the list refuses the release. Add a key to the list when a product needs it and it names no file or command;
  3. refuses a commit that GitHub's compare API doesn't report as ahead of the one the Worker reports;
  4. uploads a version with the factory's pinned Wrangler (`packages/wrangler-pin`, installed without install
     scripts), passing the commit as the `GLOBALHOST_RELEASE_COMMIT` variable (`wrangler versions upload`), and
     deploys it at 100% (`wrangler versions deploy`);
  5. waits up to 3 minutes for `healthUrl` to report the commit. If it doesn't, the job fails, and the version that
     served before is deployed again when exactly one did. After a split deployment, or a first release, there is
     nothing to go back to and the new version stays. A job cancelled during the wait doesn't roll back either.

The descendant check in step 3 can't refuse when the Worker reports no commit at all (it is down, or was deployed by
hand), so it stops an old run from rolling back a healthy prod, not a broken one.
- **observe** reports on the PR and closes the issue only when the Worker reports the commit.

The Worker must serve the health contract (ADR-0022 §10): `GET /api/health` → `200 {"commit":"<sha>"}` from that
variable. The check trusts the Worker's code to report it honestly, as it does a VM's.

One deploy switches all traffic, so there is no staged rollout and `autonomy: L3` is refused (ADR-0033).

## The preview workflows

`renderPreviewWorkflows` renders two files for a part previewed as a Worker Preview (ADR-0035 decision 5), sampled in
`templates/cloudflare-workers/`. Like the release renderer it is called by hand; no CLI command installs them yet.

- **`globalhost-preview-build.yml`**, on `pull_request`: the same build steps as the release workflow's build job, on
  the pull request's code, with a read-only token and nothing else.
- **`globalhost-preview.yml`**, from the default branch only (`workflow_run` after that build, `pull_request_target`
  on close). It never checks out or runs the pull request's code.
  - `resolve`: the build succeeded for a same-repo PR, caused by the owner or the factory bot; the PR number comes
    from GitHub's API; the default branch's `factory.yaml` doesn't disable previews for the part.
  - `deploy` (`globalhost dispatch worker-preview-deploy`, environment `preview-deploy`): checks the build output as
    the release job does, writes its own Wrangler configuration and runs the pinned Wrangler's `preview --name pr-<n>`
    against the preview-only Worker `<worker>-preview`.
  - `comment`: the preview's address, `https://<product>-<part>-pr-<n>.globalhost.ai`.
  - `teardown` (`worker-preview-delete`): deletes the preview when the PR closes.

What a preview is given is the `previews` block of the **default branch's** Wrangler configuration, and only keys
that declare bindings and runtime settings. Production's routes, variables, bindings and secrets are not carried
over, and a pull request can't change the block for its own preview. The job's token is scoped to the preview-only
Worker; it is refused on the production Worker (checked live).

The deploy job asks GitHub again, once it holds the PR's slot, whether the PR is still open at the built commit, and
uploads nothing otherwise. A close in the seconds between that check and the upload can still leave a preview behind
until the nightly sweep exists. Teardown doesn't run for a fork's PR (it never had a preview), nor for a PR retargeted
away from the default branch before it closed.

Not built yet: screenshots, the nightly sweep of previews whose teardown failed, and removing a closed PR's share
records. A product can't have both this workflow and the Cloud Run preview workflow: they share a file name.

## The token

An account API token with "Individual Workers Editor" on the one Worker, created by the owner in the dashboard and
stored in Secret Manager by the owner's Pulumi (`workerReleases`, `infra/factory/README.md`); only the deploy job's
identity reads it.
Checked live (ADR-0035 decision 3): it can upload and deploy versions of that Worker and change its settings and
secrets; it is refused on every other Worker, on custom domains, KV and API tokens.

So a release applies the Worker's code, assets, bindings, variables, and its logpush and observability settings.
What only `wrangler deploy` applies stays with the owner, by hand, once and again whenever it changes: routes, custom
domains, cron triggers and queue consumers. A merged change to those in the Wrangler configuration does nothing until
then. A new Durable Object migration makes the upload fail until the owner has applied it the same way.

## Owner setup

1. Deploy the Worker once by hand (`wrangler deploy`), so it exists with its routes and secrets.
2. Create the Worker-scoped token, set it as `workerDeployTokens.<product>`, add the product to `workerReleases` in
   `infra/factory/Pulumi.prod.yaml` and `pulumi up` (`infra/factory/README.md`).
3. In the product repo: set the variables `GLOBALHOST_WORKER_RELEASE_WIF_PROVIDER` and `GLOBALHOST_WORKER_RELEASE_SA`
   from the stack output, and `GLOBALHOST_APP_SLUG`. Create the `release` environment, limited to the default branch.
4. Put `deploySecret` in `factory.yaml`, render the workflow (`renderReleaseWorkflow`) and merge it.

Previews are stage 3 and don't exist yet.
