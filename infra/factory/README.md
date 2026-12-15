# infra/factory

Pulumi program for the factory's own GCP resources in project `globalhost-factory` (PLAN P1-04, ARCHITECTURE §5). Stack `prod`, state in `gs://globalhost-pulumi-state`, secrets encrypted with Cloud KMS (ADR-0008).

## What it manages

| Resource | Name | Notes |
|---|---|---|
| APIs | see `REQUIRED_APIS` in `src/factory.ts` | never disabled on destroy |
| Bucket | `globalhost-runs` | run artifacts (bundle, `run.json`, session exports); deleted after 30 days; uniform access, public access prevention |
| Bucket | `globalhost-control` | `state.json` (kill switch), daily spend ledger (`spend/<UTC day>/<owner>__<name>.json`), lock objects, review claims and per-PR review ledgers (`reviews/`), nightly reports (`metrics/`, deleted after 400 days); versioned; noncurrent versions deleted after 30 days or beyond 100 newer |
| WIF pool | `github` | **imported**, not created: it already exists from `infra/bootstrap/security-audit.sh`. `protect: true`. That script still owns the audit provider `github-actions` |
| WIF provider | `github/globalhost-dispatch` | GitHub OIDC; condition pins `repository_owner_id` 47403803, the environment `globalhost`, and each configured repo ID on its default branch |
| Service account | `globalhost-gh-dispatch` | the dispatcher (`sa:gh-dispatch`). Bucket- and secret-level roles only; impersonable only via `principalSet://…/attribute.dispatch/<repo id>@globalhost`. Deleted when `bucketPrincipals` is `per-repo` (each repo's principal then holds its own narrowed grants) |
| Secret | `github-app-key` | no version: the owner adds it with `infra/github-app`. Authoritative IAM policy: the token broker's identity (once `tokenBroker` is set) and, until `removeDirectAppKeyAccess` is true, `sa:gh-dispatch` and the reviewer `sa:globalhost-gh-review` |
| Budget | `globalhost-factory-monthly` | $25/month on this project, 40/80/100% → Pub/Sub `globalhost-budget-alerts` |
| Function | `globalhost-budget-pause` | 2nd gen, Node 24, Pub/Sub trigger. At ≥100% writes `{ "paused": true }` to the public mirror `gs://globalhost-public/pause.json` (retried; a failure throws before `state.json` changes, so Pub/Sub retries), then sets `paused: true` in `gs://globalhost-control/state.json` with a generation-match write. Never un-pauses |
| Bucket | `globalhost-public` | world-readable (`legacyObjectReader`: get, no list), holds only `pause.json` (`{ "paused": <bool> }`, `Cache-Control: no-store`) for the MCP Worker (ADR-0021 §7). Created by Pulumi as paused; after that only the pause and resume paths change it. No versioning; its only writer is the budget-pause identity, limited to that object |
| Service accounts | `globalhost-budget-pause`, `globalhost-fn-build` | function runtime/trigger identity (can write only `state.json`), and its build identity (instead of the default compute SA) |
| Artifact Registry | `globalhost-functions` | only because Cloud Functions 2nd gen builds a container; keeps the 2 newest versions |
| Bucket | `globalhost-functions-source` | the function's source zip (one object, replaced by Pulumi on change) |

### Previews (PLAN P1-11, ADR-0007/0016, `src/previews.ts`)

| Where | Resource | Notes |
|---|---|---|
| factory | AR `globalhost-images`, SA `globalhost-image-publisher`, WIF provider `globalhost-images` | `access-guard`, `token-broker` and `ghost` images; only `access-guard-image.yml`, `token-broker-image.yml` and `ghost-image.yml` on main can push (provider pins `job_workflow_ref`) |
| factory | WIF provider `<product>-preview` per product | only `globalhost-preview.yml` on the repo's default branch (`job_workflow_ref`), in environment `preview-deploy` or `preview-screenshots`; `workflow_run` needs an actor in `previewActorIds` (owner + factory bot) |
| `<product>-dev` | APIs, AR `previews` (untagged 1 day, all 30 days), SAs `preview-deployer`, `preview-screenshots`, `preview-runtime`, custom role `globalhostPreviewAuthDomains` | deployer: push, read `globalhost-images` (deploy checks the guard image), `run.developer` on its services, act as runtime, the custom role (`firebaseauth.configs.get/update`); screenshots: the token secrets and creating screenshot objects; runtime: `datastore.user` (and, with `storage`, object read on the default bucket: see Dev seeders) |
| `<product>-dev` | bucket `<dev project>-previews` | public read by URL, not listable (PR comment screenshots, dev data only), deleted after 30 days |
| `<product>-dev` | Cloud Run `<product>-<part>-preview` per part | `guard` (ingress, :8080, starts first) + `app` (:3000, depends on the guard, replaced per PR). `allUsers` invoker: the guard is the gate. Created once `accessGuardImage` and `cloudflare` are set. Don't refresh these services; an update that changes one drops open PRs' tags, which are re-attached by hand ("Applying changes to a preview service") |
| `<product>-dev` | secrets `preview-access-client-id/secret` | the Access CI service token (1 year); readable by `preview-screenshots` only |
| Cloudflare | proxied `*` AAAA `100::`, Worker `globalhost-preview-router` + route `*.<zone>/*`, Access app `globalhost previews` (owner policy + CI service-token policy), service token | the Worker's `PREVIEW_SERVICES` map is built from the services above |
| Cloudflare, `previewSharing` `router` or `on` (ADR-0026) | `tls` keys `share-hop-key` (Ed25519) and `share-eval-key` (RSA 2048), KV `globalhost-preview-shares`, Access bypass app `share-eval.<zone>`, the router's guest bindings and hourly cron trigger | each guard gets `GUEST_ACCESS_AUD` and `SHARE_HOP_PUBLIC_KEY`; only with `on` does the guests' gate become everyone + External Evaluation (`https://share-eval.<zone>/`). With `off` (the default) or `router`, the guests' application stays owner-only. Stack output `previewSharesKvNamespaceId` |
| Cloudflare, `ghostApp: on` (ADR-0030, `src/ghost-app.ts`) | Access app `G.Host app (ADR-0030)` for `app.<zone>` + owner policy `ghost-app-owner` | owner emails only, 24 h sessions, no service token or bypass; its own AUD (stack output `ghostAppAccessAud`), which the app Worker requires. The Worker (`packages/app`) and its routes are deployed with Wrangler, not here. Default `off` |
| Cloudflare, `site: on` (`src/site.ts`) | Access bypass app `globalhost landing page (public, www redirect)` for `www.<zone>` + policy `site-www-bypass` | lets the landing page Worker (`packages/site`, deployed with Wrangler) redirect `www` to the apex; the apex itself needs nothing here. Default `off` |
| billing | the factory budget's filter includes each dev project | dev spend counts toward the alerts and the `paused` flag (preview workflows don't read the flag yet) |

### Release observers (PLAN P1-12, ADR-0017, `src/releases.ts`)

| Where | Resource | Notes |
|---|---|---|
| factory | WIF provider `<product>-release`, SA `<product>-release-observer` | only `globalhost-release.yml` on the product repo's default branch, on `push` |
| prod project | custom role `globalhostReleaseObserver` (`cloudbuild.builds.get`, `cloudbuild.builds.list`, `run.services.get`, `run.revisions.get`; ADR-0019) and its one grant to the observer | the observer's only access to any prod project; read-only |
| prod project | Cloud Build triggers in `releaseObservers[].triggers` (ADR-0019) | imported (`import` option, by trigger ID) and `protect`ed. Each builds the repo's config file (no inline steps; the schema has no field for them) and sets `_SERVICE_NAME` from `service`. Exactly one enabled trigger per product is on the default branch |

Custom roles are soft-deleted: a destroyed `globalhostReleaseObserver` can be undeleted for 7 days, and its ID can't be reused for about 37 days, so a destroy and re-apply in that window fails. Before the first apply, check the product's Cloud Build trigger holds no plaintext secrets in substitutions or step env/args (ADR-0017). Plain env vars on the prod Cloud Run services are readable by the observer too (ADR-0019): keep secrets in Secret Manager.

The prod triggers are managed here, so a hand edit in the console is drift. Pulumi diffs against its state, not the live trigger, so drift shows only with a refresh: `pulumi preview --refresh --target <trigger urn>` shows it as a diff and `pulumi up --refresh --target <trigger urn>` reverts it (target the trigger: never refresh the preview services, "Applying changes to a preview service"). Nothing checks this on a schedule. Only one trigger per product may be enabled, on the default branch (prod is reached only by merging). To change a trigger, edit `Pulumi.prod.yaml` in a PR, then the owner runs `pulumi preview` and `pulumi up`. The first `pulumi up` after adding a trigger only imports it; preview must show `import` with no diff (a diff means the config doesn't match the live trigger, and the import fails). Removing a trigger from config fails while it's protected: run `pulumi state unprotect` first if it really should be deleted, or `pulumi state delete` to stop managing it. Renaming a trigger's `key` (or the product) changes its URN, which `protect` turns into a failed up: use `pulumi state rename` first. The `import` option can stay: it's ignored once the trigger is in state, and never creates one.

After `pulumi up`, set the product repo's variables `GLOBALHOST_RELEASE_WIF_PROVIDER` and `GLOBALHOST_RELEASE_SA` from `pulumi stack output releaseObservers`.

### Dev seeders (ADR-0036, `src/dev-seeders.ts`)

Off by default: per `previews` entry with `seed: true` (the product name at most 19 characters):

| Where | Resource | Access |
|---|---|---|
| factory project | WIF provider `<product>-seed`, service account `<product>-dev-seeder` | provider condition: owner ID, repo ID, `push` or `workflow_dispatch`, default branch, the default branch's `globalhost-seed.yml` (`job_workflow_ref` + `workflow_ref`), GitHub-hosted. Binding through `attribute.dev_seed/<repo id>`, which no other provider maps |
| dev project | project grant | `roles/datastore.user` for `<product>-dev-seeder` |
| dev project | custom role `globalhostDevSeederObjects` (`storage.objects.create`, `storage.objects.delete`) | granted on bucket `<dev project>.firebasestorage.app` only, never project-wide |

No Firebase Auth role: the workflow seeds with `--skip-users`. The bucket must exist before `pulumi up` (Firebase console → Storage creates it); prefer uniform bucket-level access, so the seeder can't read or re-ACL the objects it writes. After `pulumi up`, set the product repo's variables `GLOBALHOST_SEED_WIF_PROVIDER` and `GLOBALHOST_SEED_SA` from `pulumi stack output devSeeders`, then install `templates/.github/workflows/globalhost-seed.yml` (with the dev project in `SEED_PROJECT`).

Separately, the default bucket itself, per `previews` entry with `storage` (`src/dev-storage.ts`, ADR-0036 amendment):

| Where | Resource | Access |
|---|---|---|
| dev project | bucket `<dev project>.firebasestorage.app` and its Firebase link | always imported (`import` option) and `protect`ed, never created: only Firebase can create it, so make it first (Firebase console, Storage). Pulumi sets only its live settings (us-central1, STANDARD, uniform access) |
| dev project | Firebase Storage ruleset (one file, `storage.rules`, with `storage.rules` from config verbatim) and release `firebase.storage/<bucket>` | the schema refuses rules that mention `write`, `create`, `update` or `delete` anywhere (comments too); what clients may read is reviewed in the PR, not checked. numu-know: anyone may read `stories/**`, nothing else. These three Firebase resources use a provider that bills API calls to the dev project, since the factory project doesn't enable the Firebase Rules and Storage APIs. Whoever runs `pulumi up` needs `serviceusage.services.use` on the dev project, and the provider (`<product>-dev-firebase`) must not be renamed: that replaces everything on it |
| dev project | `roles/storage.objectViewer` for `preview-runtime` | on that bucket only, never project-wide |

With `storage.importRulesetId` (the hand-made ruleset's ID), the first `pulumi up` imports the ruleset, its release and the runtime grant; preview must show only `import`s with no diff (a diff fails the import and changes nothing: usually the live ruleset's source differs from `rules`). The ID is ignored once they're in state; remove it from config after the first `rules` change, which deletes that ruleset (a lost state or a renamed resource would otherwise try to import it). Changing `rules` creates a new ruleset and replaces the release (old one deleted first: a moment of no rules, which is deny-all), then deletes the old ruleset. To stop managing the bucket, `pulumi state delete` the bucket and its link first, then remove `storage`; removing it first fails on the protected bucket partway through the up.

### VM releases (ADR-0022 §8–12, `src/vm-releases.ts`, `packages/adapters/gce-vm-pull`)

Per `vmReleases` entry (`product`, `prodProject`, `repo` with numeric `id`, `region`, `vmServiceAccount`, optional `disk` and `snapshotStartTime`):

| Where | What | Access |
|---|---|---|
| factory project | WIF provider `<product>-vm-release`, service account `<product>-release` | provider condition: owner ID, repo ID, `push`, default branch, the default branch's `globalhost-release.yml` (`job_workflow_ref` + `workflow_ref`), environment `release`, GitHub-hosted. Binding through `attribute.vm_release/<repo id>`, which no other provider maps |
| prod project | Cloud KMS API, key ring `<product>-release`, keys `release-signing` (`ASYMMETRIC_SIGN`, `EC_SIGN_P256_SHA256`, software) and `release-signing-slhdsa` (`ASYMMETRIC_SIGN`, `PQ_SIGN_SLH_DSA_SHA2_128S`, software; ADR-0022 §8a); ring and keys all `protect`ed | `cloudkms.signerVerifier` for `<product>-release`, on each of those two keys only |
| prod project | bucket `<prodProject>-<product>-releases` (or `bucket`), in `region`; uniform access, public access prevented, no soft delete; objects under `releases/` deleted after 365 days | `<product>-release`: `objectCreator` conditioned on `releases/` and `genesis.json`, `objectAdmin` conditioned on `current.json`. The VM's service account (not the default compute one, which config refuses): `objectViewer` |
| prod project | resource policy `<product>-daily-snapshots` (daily, kept 7 days, kept if the disk is deleted); attached to `disk` when set | — |

After `pulumi up`, `pulumi stack output vmReleases` gives the product repo's `GLOBALHOST_VM_RELEASE_WIF_PROVIDER` and `GLOBALHOST_VM_RELEASE_SA`, the bucket, `signingKeyVersion` and `pqSigningKeyVersion` for the part's `factory.yaml` config, and `publicKeyPem` to install on the VM. The SLH-DSA public key isn't an output: the provider's key-version lookup can't read PQC public keys, so the owner fetches it with `publicKeyFormat=NIST_PQC` (adapter README, owner step 3). The rest of the owner steps are in `packages/adapters/gce-vm-pull/README.md`. Cost: cents a month (that README, "Cost").

### Cloud Run releases (ADR-0033, `src/run-releases.ts`, `packages/adapters/cloud-run`)

Off by default: nothing exists until `cloudRunReleases` lists a product. Per entry (`product`, `prodProject`, `repo` with numeric `id`, `region`, `service`, `runtimeServiceAccount`, optional `repository`); the product must also be in `releaseObservers` with the same repo and prod project, and all of its Cloud Build triggers must be `disabled: true` (one deploy path):

| Where | What | Access |
|---|---|---|
| factory project | WIF provider `<product>-run-deploy`, service account `<product>-deploy` | provider condition: owner ID, repo ID, `push`, default branch, the default branch's `globalhost-release.yml` (`job_workflow_ref` + `workflow_ref`), environment `release`, GitHub-hosted. Binding through `attribute.run_deploy/<repo id>`, which no other provider maps |
| prod project | Artifact Registry API; DOCKER repository `<product>-releases` (or `repository`) in `region`, cleanup: untagged after 7 days, anything after 90, newest 20 kept | `artifactregistry.writer` for `<product>-deploy` only |
| prod project | custom roles `globalhostRunDeployer_<product>` (`run.services.get/update`, `run.revisions.get`) and `globalhostRunDeployerOps_<product>` (`run.operations.get`, `monitoring.timeSeries.list`) | the first bound with an IAM condition on the one service's resource name (written with the project ID; IAM may evaluate it with the project number, so if the first deploy's `services.get` is denied, switch `serviceCondition` to the number); the second unconditioned |
| prod project | the service's runtime account | `iam.serviceAccountUser` for `<product>-deploy`, on that account only |

After `pulumi up`, `pulumi stack output cloudRunReleases` gives the product repo's `GLOBALHOST_RUN_DEPLOY_WIF_PROVIDER` and `GLOBALHOST_RUN_DEPLOY_SA`, and the `image` for the part's `factory.yaml` config. The owner steps are ADR-0033's "Owner rollout".

### Cloudflare Workers releases (ADR-0035)

Off by default: nothing exists until `workerReleases` lists a product. Per entry (`product`, `repo` with numeric `id`, `worker`), all in the factory project:

| What | Access |
|---|---|
| WIF provider `<product>-worker-release`, service account `<product>-worker-release` | provider condition: owner ID, repo ID, `push`, default branch, the default branch's `globalhost-release.yml` (`job_workflow_ref` + `workflow_ref`), environment `release`, GitHub-hosted runner |
| secret `<product>-worker-deploy` = `{accountId, token}` | `<product>-worker-release` is its only reader (authoritative policy) |

The token is yours to create, once per product; the stack only stores it. It doesn't mint it, because a stack token that can create tokens can create any.

1. Deploy the Worker once by hand, so it exists: a per-Worker permission can't name a Worker that doesn't.
2. Cloudflare dashboard → Manage Account → Account API Tokens → Create Token → Custom. One permission: **Workers**, scoped to **Specified Workers** → that one Worker → **Editor**. No zone, no other permission. (Through the API the policy resource is the account, then `com.cloudflare.edge.worker.script.<the script's tag>`; the script's name in that place is accepted and matches nothing.)
3. `pulumi config set --secret --path 'workerDeployTokens.<product>'` and paste the token, add the entry to `workerReleases` by PR, then `pulumi up`.

What that token can do was checked live (ADR-0035 decision 3): versions, deployments, settings and secrets of that one Worker. No other Worker, no routes or custom domains, no DNS, Access or KV.

After `pulumi up`, `pulumi stack output workerReleases` gives the product repo's `GLOBALHOST_WORKER_RELEASE_WIF_PROVIDER` and `GLOBALHOST_WORKER_RELEASE_SA`, and the `deploySecret` for the part's `factory.yaml`. To rotate: roll the token in the dashboard, set the config again, `pulumi up`. Removing an entry deletes the secret; delete the token in the dashboard.

### Cloudflare Workers previews (ADR-0035 decision 5, `src/worker-previews.ts`)

Per `workerPreviews` entry (`product`, `repo`, `part`, `worker`), needing the `cloudflare` config:

- the preview-only Worker `<worker>-preview`: no code, no route, no custom domain; its `workers.dev` address off, its
  preview addresses on;
- an Access application over that Worker's previews (a `preview_worker` destination) with one policy: a service token
  made for it. Nobody else gets an answer from a preview's `workers.dev` address;
- the preview router's entry for `<product>-<part>-pr-<n>.<zone>`, the token as a secret binding, the owner
  application's AUD, and the `global_fetch_strictly_public` compatibility flag.

A stack without `workerPreviews` is unchanged.

For the preview workflow's deploy and teardown jobs, in the factory project:

- per product, the service account `<product>-wpreview`, which only the default branch's `globalhost-preview.yml` can
  impersonate, in the `preview-deploy` environment, for a build the owner or the factory bot caused or a PR's close
  (`previewActorIds` is required);
- per part, the secret `<product>-<part>-worker-preview`, read by that account alone.

The token can only be made once the preview Worker exists, so this takes two applies:

1. Add the `workerPreviews` entry and `pulumi up`.
2. In the Cloudflare dashboard (Manage Account → Account API Tokens → Custom), create a token with Workers →
   Specified Workers → `<worker>-preview` → Editor, and nothing else. Never include the production Worker.
3. `pulumi config set --secret --path 'workerPreviewTokens.<product>-<part>' <token>`, add `<product>-<part>` to
   `workerPreviewTokenKeys` (plain config: which parts have a token), and `pulumi up` again. The two must agree, or
   the apply fails.
4. `pulumi stack output workerPreviews` gives the repo variables `GLOBALHOST_WORKER_PREVIEW_WIF_PROVIDER` and
   `GLOBALHOST_WORKER_PREVIEW_SA`, and the `previewSecret` the workflows are rendered with. Create the
   `preview-deploy` environment in the repo, restricted to the default branch.

A preview's `workers.dev` address is public unless that Access application is in front of it. Before removing an
entry, delete the Worker's previews (`wrangler preview delete`), and check after the apply that the Worker is gone.

```yaml
globalhost-factory:workerPreviews:
  - product: example
    repo: { name: owner/example, id: "123456789", defaultBranch: main }
    part: site
    worker: example-site
```

### Reviewer (PLAN P2-01, ADR-0018, `src/reviews.ts`)

Created only once `reviewRepos` lists a repo (each must match a `dispatchRepos` entry).

| Resource | Notes |
|---|---|
| WIF provider `github/globalhost-review` | only `globalhost-review.yml` on a listed repo's default branch (`job_workflow_ref` and `workflow_ref`), event `workflow_run` or `pull_request_target`, environment `globalhost-review`, GitHub-hosted runner |
| SA `globalhost-gh-review` | impersonable only via `principalSet://…/attribute.review/<repo id>@globalhost-review`. Deleted when `bucketPrincipals` is `per-repo` |

| Scope | Role | Condition (object names) | Why |
|---|---|---|---|
| `globalhost-control` | `roles/storage.objectUser` | `reviews/<owner>/<name>/` (lowercased) and `spend/*/<owner>__<name>.json`, per listed repo | review claims and the PR ledger, and the day's spend shared with builders (compare-and-swap) |
| `globalhost-control` | `roles/storage.objectViewer` | `state.json` | the kill switch, read-only |
| `globalhost-runs` | `roles/storage.objectCreator` | `<owner>/<name>/reviews/` (lowercased), per listed repo | create-only review archive; no read, overwrite or delete |
| secret `github-app-key` | `roles/secretmanager.secretAccessor` | — | mint the review-scoped installation token (`REVIEW_PERMISSIONS`). The key can mint any of the App's permissions, so that scoping is self-restraint (ADR-0018). Removed when `removeDirectAppKeyAccess` is true: the review job then gets its token from the broker |

Nothing at project level, no lock objects, no other repo's review state. Renaming a product repo means updating its `reviewRepos` (and `dispatchRepos`) name, or the name conditions stop matching and reviews fail closed. The name must use GitHub's canonical casing (`gh api repos/<owner>/<name> --jq .full_name`). The `reviews/` and runs prefixes are lowercased, but the spend records (`spend/<day>/<owner>__<name>.json`, which builders share) keep `GITHUB_REPOSITORY`'s case, and IAM conditions can't compare case-insensitively. A mismatch fails closed: the review can't reserve its spend. It talks to Anthropic with its own GitHub OIDC token through its own federation rule (Console; environment `globalhost-review`).

After `pulumi up`, set the product repo's variables `GLOBALHOST_REVIEW_WIF_PROVIDER` and `GLOBALHOST_REVIEW_SA` from `pulumi stack output reviewWorkloadIdentityProvider` and `reviewServiceAccount`.

### Nightly identity (PLAN P1-13, ADR-0020)

| Resource | Notes |
|---|---|
| WIF provider `github/globalhost-nightly` | only `.github/workflows/nightly.yml` on main in this repo (`job_workflow_ref` and `workflow_ref`), event `schedule` or `workflow_dispatch`, GitHub-hosted |
| SA `globalhost-gh-nightly` | impersonable only via `principalSet://…/attribute.nightly/<factory repo id>` |

| Scope | Role | Condition (object names) | Why |
|---|---|---|---|
| `globalhost-runs` | `roles/storage.objectViewer` | — | read `run.json` files |
| `globalhost-control` | `roles/storage.objectViewer` | — | read the spend ledger |
| `globalhost-control` | `roles/storage.objectUser` | `metrics/` | write and overwrite the day's report |

Nothing at project level, and no secret. After `pulumi up`, set this repo's variables `GCP_NIGHTLY_WIF_PROVIDER` and `GCP_NIGHTLY_SA` from `pulumi stack output nightlyWorkloadIdentityProvider` and `nightlyServiceAccount`.

### Cleanup identity (PLAN P1-13 slice 2, ADR-0020)

| Resource | Notes |
|---|---|
| WIF provider `github/globalhost-cleanup` | only `.github/workflows/cleanup.yml` on main in this repo (`job_workflow_ref` and `workflow_ref`), event `schedule` or `workflow_dispatch`, GitHub-hosted. A separate workflow from `nightly.yml`, because `job_workflow_ref` can't tell jobs in one file apart |
| SA `globalhost-gh-cleanup` | impersonable only via `principalSet://…/attribute.cleanup/<factory repo id>` |

| Scope | Role | Condition (object names) | Why |
|---|---|---|---|
| `globalhost-control` | `roles/storage.objectViewer` | — | list and read review state and spend records |
| `globalhost-control` | `roles/storage.objectUser` | `reviews/` | delete claims and empty ledgers; rewrite a ledger to release a hold |
| `globalhost-control` | `roles/storage.objectUser` | `spend/` | rewrite a day's record to release a hold (an overwrite needs delete) |
| each `<part>-preview` service in `<product>-dev` | custom `globalhostCleanupPreviewTags` (`run.services.get`, `run.services.update`) | — | remove a tag from its traffic |
| `<product>-dev` project | custom `globalhostCleanupAuthDomains` (`firebaseauth.configs.get`, `firebaseauth.configs.update`, `serviceusage.services.use`) | — | remove an authorized domain, with the dev project as the quota project |

Nothing on a prod project or `globalhost-runs`, no images, no secret. After `pulumi up`, set this repo's variables `GCP_CLEANUP_WIF_PROVIDER` and `GCP_CLEANUP_SA` from `pulumi stack output cleanupWorkloadIdentityProvider` and `cleanupServiceAccount`. The job then dry-runs each night. Set `CLEANUP_APPLY` to `true` once a dry run has looked right.

### Token broker (ADR-0022 §2, `src/broker.ts`, `packages/token-broker`)

Created once `tokenBroker` (`{ image, appId }`) is set. The allowlist is derived from `dispatchRepos` (each repo's `dispatch` job) and `reviewRepos` (its `review` job), validated with the broker's own schema at `pulumi preview`, and passed to the service as `TOKEN_BROKER_CONFIG`. `auditRepos` (`[{ name, id }]`, private repos only; each also in `.github/security-audit-targets.txt`) adds one `audit-<id>` job to the factory repo: `security-audit.yml` on main, `workflow_dispatch`, environment `security-audit`, minting `contents: read` for that target (ADR-0012 amendment 2026-12-11). It needs a broker image that knows job `target`s; the factory App must be installed on the target.

| Resource | Notes |
|---|---|
| SA `globalhost-token-broker` | the service's runtime identity. Its only grant: `secretAccessor` on `github-app-key` (in the secret's authoritative policy) |
| Cloud Run `globalhost-token-broker` | image pinned by digest (`tokenBroker.image`, published by `token-broker-image.yml`), min 0 / max 2 instances, 16 requests per instance, 30 s timeout, 512 MiB with CPU only during requests. The App key is a Secret Manager volume (`latest`) at `/secrets/github-app-key.pem`, read once at startup; it is never an env var |
| Logging exclusion `globalhost-token-broker-noise` | drops this service's 4xx request logs and its DEBUG lines (per-request refusals of unauthenticated calls) before ingestion |
| `run.invoker` for `allUsers` | deliberate: the callers are GitHub-hosted runners with no Google identity, and the broker verifies every request's GitHub OIDC token and allowlist itself. Cloud Run IAM in front would mean a shared impersonable identity per job, which ADR-0022 removes |

A job's token must match one allowlist entry exactly: `repository_id` (the key), `repository_owner_id`, `workflow_ref`, `job_workflow_ref`, the default branch's `ref`, an allowed `event_name`, the job's `environment`, and `runner_environment` = `github-hosted`. The token it returns covers only that repository (`repository_ids`) and only that job's permissions (`DISPATCH_PERMISSIONS` or `REVIEW_PERMISSIONS`, which mirror packages/dispatch). Each mint is one JSON log line in Cloud Logging (`message` = `minted`) with the repository, run and job, never the token or the JWT. A 403 refusal (a real GitHub token that doesn't match) is a WARNING line of its own; refusals of unauthenticated calls (400, 401) are DEBUG, excluded from ingestion, and counted by reason in a `refusals` WARNING line at most once a minute.

Repository names in `dispatchRepos`/`reviewRepos` must follow a rename. The broker restricts the token by ID, but finds the App installation by name (`GET /repos/<name>/installation`, with redirects refused, so GitHub's rename redirect isn't followed): a stale name fails closed with `mint_failed` until the config is updated.

Cost (ADR-0022 §2, as built):

- **Idle:** $0. It scales to zero with no minimum instances. Each real mint is one short request, inside Cloud Run's free tier at the factory's volume.
- **Under a flood:** the endpoint is public, so anyone can send requests. CPU and memory time is bounded by 2 instances × 16 requests and the 2 s body deadline. Per-request charges are not bounded: roughly $0.40 per million requests beyond the free tier. 4xx request logs and per-request refusal lines are excluded from ingestion, so logging adds little.
- **Outside budget-pause:** the budget's pause flag stops factory runs, not this service. To cut it off, set the service's ingress to internal only or remove the `allUsers` invoker binding (in the console, then by a PR here). Not max instances 0: in the Cloud Run v2 API that means the default limit, not none. App tokens then fail closed until it is restored.
- The image is one more in `globalhost-images`, under its cleanup policy.

#### Owner rollout (in order)

Merging the code changes nothing live: `tokenBroker` is unset and no product repo sets `GLOBALHOST_TOKEN_BROKER_URL`, so the dispatcher and reviewer keep reading the key as before.

1. `pulumi preview`, then `pulumi up`: updates the `globalhost-images` provider condition so `token-broker-image.yml` can publish (and the publisher's display name). Nothing else.
2. Run the `token-broker-image` workflow on main (`workflow_dispatch`). Its summary prints the image digest.
3. By PR, set in `Pulumi.prod.yaml`:
   ```yaml
   globalhost-factory:tokenBroker:
     image: <digest from step 2>
     appId: "<the App ID, same as the repo variable GLOBALHOST_APP_ID>"
   ```
   Then `pulumi preview` (expect: the SA, the service, its `allUsers` invoker binding, and the broker added to the `github-app-key` policy next to the dispatcher and reviewer) and `pulumi up`.
4. Check it answers and refuses: a `POST` to `<tokenBrokerUrl>/token` with body `{"job":"dispatch"}` and no token returns `{"error":"invalid_token"}`, and Cloud Logging shows a `refused` line.
5. In each product repo: re-render the installed `globalhost.yml` and `globalhost-review.yml` (they gain the `GLOBALHOST_TOKEN_BROKER_URL` line) and merge that, then set the repo variable `GLOBALHOST_TOKEN_BROKER_URL` to the stack output `tokenBrokerUrl`.
6. Run one planner or builder and one review there. In the service's logs, confirm a `minted` line for job `dispatch` and one for `review`, each with that repo's `repository_id`.
7. By PR, set `globalhost-factory:removeDirectAppKeyAccess: true`, then `pulumi up`. The `github-app-key` IAM policy must list only `globalhost-token-broker`.

To roll back before step 7, delete the repo variable: the jobs go back to the key. After step 7, set the flag back to false and `pulumi up` first.

### Merge App (P2-04, ADR-0015 §10, ADR-0025)

The ship action (`globalhost-ship.yml`, `packages/dispatch` `ship-step.ts`) merges through a second App, `globalhost-merge`, whose token comes only from the broker, for one job: a `mergeRepos` repo's `globalhost-ship.yml` `merge` job on the default branch, environment `globalhost-merge`, with `MERGE_PERMISSIONS` (contents write, pull requests write, checks write, issues read, commit statuses read, metadata read, actions read).

| Config | Effect |
|---|---|
| `tokenBroker.mergeAppId` | creates the secret `github-merge-app-key` (the owner adds the value). Its authoritative policy lists only `sa:globalhost-token-broker`. Nothing is mounted yet |
| `mergeRepos` (each must match a `dispatchRepos` entry; needs `mergeAppId`) | adds each repo's `merge` job (`app: merge`) to the allowlist, and mounts the key at `/merge-secrets/github-merge-app-key.pem` (`GITHUB_MERGE_APP_PRIVATE_KEY_FILE`). The broker refuses to start if a merge job is listed and the key can't be read |
| `mergeEnvironment` (default `globalhost-merge`) | the environment the job must run in. It must differ from the dispatch and review environments |

List only repos whose ruleset enforces the required check (public repos on the free plan). A free private repo doesn't enforce it, and its releases require an owner's merge (ADR-0022 §1).

#### Owner rollout (in order)

Merging the code changes nothing live: no `mergeAppId`, no `mergeRepos`, no installed `globalhost-ship.yml`.

1. **Create the GitHub App `globalhost-merge`** (Settings → Developer settings → GitHub Apps → New): webhook off; no callback; only this account can install it. Repository permissions: **Contents: Read and write**, **Pull requests: Read and write**, **Checks: Read and write**, **Issues: Read-only**, **Commit statuses: Read-only**, **Metadata: Read-only**, **Actions: Read-only** (to tell the ship workflow's own runs from checks, ADR-0025 amendment 2026-12-04). Nothing else: no Workflows, Administration, Secrets or Environments, and no Actions write. Install it on the `mergeRepos` repos only. Generate a private key.
2. By PR, set `globalhost-factory:tokenBroker.mergeAppId` to its App ID, then `pulumi up`: expect only the secret and its policy.
3. Add the key as the secret's first version (`gcloud secrets versions add github-merge-app-key --data-file=<pem> --project globalhost-factory`), then delete the local PEM.
4. By PR, add the repo to `globalhost-factory:mergeRepos`, then `pulumi up`: expect the broker revision to mount the merge key and its allowlist to gain the `merge` job.
5. In the product repo, follow `packages/dispatch/README.md` ("Product-repo setup", ship action): the `globalhost-merge` environment, the `factory:ship` label, and the workflow file. The broker URL variable is already set from the token broker rollout.
6. Ship one factory PR. With `require-attestation` on (the default), that means through the MCP server's `ship` with the passkey. Confirm a `minted` line for job `merge` with `app: merge` in the broker's logs, and the `globalhost/merge-policy` check on the PR. Then, in the ruleset, require the factory CI checks from GitHub Actions and `globalhost/merge-policy` from the `globalhost-merge` App.

To roll back, remove the repo from `mergeRepos` and `pulumi up`. The broker stops minting merge tokens, and the ship step fails at the broker with a 403.

Cost: the secret (about $0.06 a month per active version). Broker requests are in the free tier, and ship jobs run on Actions minutes, free on public repos.

### Per-repository principals (ADR-0022 §3, `src/principals.ts`)

`bucketPrincipals` decides how the dispatcher and reviewer jobs reach the buckets:

| Value | What exists |
|---|---|
| `service-account` (default, today) | the shared `sa:gh-dispatch` and `sa:globalhost-gh-review`, impersonated by every listed repo's job |
| `both` (transition) | the shared accounts, plus one principal set per repository with the grants below |
| `per-repo` (target) | only the per-repository principals; the shared accounts, their WIF bindings and grants are deleted. Needs `removeDirectAppKeyAccess` |

Each repository's dispatcher job is `principalSet://…/attribute.dispatch/<repo id>@globalhost` and its review job `principalSet://…/attribute.review/<repo id>@globalhost-review`. These attributes are mapped only by the dispatch and review providers (whose conditions already pin owner, repo ID, default branch and environment), not the pool-wide `attribute.repository_id`, which the preview provider also maps for PR-triggered workflows. Every grant is bucket-level and conditioned on that repository's object names:

| Principal | Scope | Role | Condition (object names) |
|---|---|---|---|
| dispatch, per repo | `globalhost-control` | `roles/storage.objectUser` | `spend/*/<owner>__<name>.json`, `locks/<owner>__<name>/` |
| dispatch, per repo | `globalhost-control` | `roles/storage.objectViewer` | `state.json` |
| dispatch, per repo | `globalhost-runs` | `roles/storage.objectCreator`, `roles/storage.objectViewer` | `<owner>/<name>/` |
| review, per repo | `globalhost-control` | `roles/storage.objectUser` | `reviews/<owner>/<name>/` (lowercased), `spend/*/<owner>__<name>.json` |
| review, per repo | `globalhost-control` | `roles/storage.objectViewer` | `state.json` |
| review, per repo | `globalhost-runs` | `roles/storage.objectCreator` | `<owner>/<name>/reviews/` (lowercased) |

The objects were already keyed by repository, so nothing moves. The spend, lock and dispatcher run keys keep `GITHUB_REPOSITORY`'s case: the configured name must be GitHub's canonical casing, and a mismatch fails closed. No condition matches the bucket itself, so neither principal can list; neither job lists. The nightly metrics and cleanup identities keep their full reads: they run only factory code from this repo's main (`nightly.yml`, `cleanup.yml`).

#### Owner rollout (in order, after the token broker's step 6)

The per-repository principals can't read the App key, so each product repo must already get its App tokens from the broker.

1. By PR, set `globalhost-factory:bucketPrincipals: both`, then `pulumi preview` (expect only new `dispatch-<id>-*` and `review-<id>-*` bucket grants) and `pulumi up`.
2. In each product repo, delete the repo variables `GLOBALHOST_DISPATCH_SA` and `GLOBALHOST_REVIEW_SA`. With `service_account` empty, the auth step federates the job directly as its repository's principal. Run one planner or builder and one review, and check both finish.
3. By PR, set `removeDirectAppKeyAccess: true` (if it isn't yet) and `bucketPrincipals: per-repo`, then `pulumi preview` (expect the two shared accounts, their WIF bindings and their bucket grants deleted) and `pulumi up`.

To roll back from step 3, set `both` and `pulumi up`, then restore the two variables.

### Permissions of `sa:globalhost-gh-dispatch`

| Scope | Role | Why |
|---|---|---|
| `globalhost-control` | `roles/storage.objectUser` | read/write/delete `state.json`, spend records, lock objects, review claims and ledgers (compare-and-swap via generation match) |
| `globalhost-runs` | `roles/storage.objectCreator` | archive run artifacts (no overwrite or delete) |
| `globalhost-runs` | `roles/storage.objectViewer` | read run artifacts |
| secret `github-app-key` | `roles/secretmanager.secretAccessor` | mint App installation tokens. Removed when `removeDirectAppKeyAccess` is true (the broker mints them then) |

Nothing at project level. It does not talk to Anthropic: the dispatcher job authenticates there with its own GitHub OIDC token (ADR-0014).

### Deliberately not here

- **The state bucket and KMS key.** `infra/bootstrap/pulumi-state.sh` creates them. Pulumi can't create the backend it stores its state in, and a program that manages its own decryption key can destroy it. Importing them would only add that risk.
- **Runner infrastructure.** No Cloud Run Job, no runner image registry, no `sa:runner`: Managed Agents hosts the sandbox (ADR-0011). The Cloud Run Job fallback is built only if a later requirement fails.
- **An Anthropic key.** Every caller uses WIF (ADR-0014).

## Owner steps (apply)

Prerequisites: `gcloud auth login` and `gcloud auth application-default login` as the owner; Pulumi CLI; `pnpm i` at the repo root. The security-audit bootstrap has already run, so the `github` pool exists.

```sh
# 1. Backend: state bucket + KMS key (idempotent)
infra/bootstrap/pulumi-state.sh

# 2. Stack (once). Adds secretsprovider/encryptedkey to Pulumi.prod.yaml; commit that change.
cd infra/factory
pulumi login gs://globalhost-pulumi-state
pulumi stack init prod --secrets-provider="gcpkms://projects/globalhost-factory/locations/global/keyRings/pulumi/cryptoKeys/state"
pulumi config set --secret billingAccount <BILLING_ACCOUNT_ID>   # gcloud billing projects describe globalhost-factory

# 3. Build and apply
pnpm --filter @globalhost/infra-factory build
pulumi preview      # expect: 1 import (github pool), the rest create
pulumi up
pulumi stack output
```

To add a product repo, append it to `dispatchRepos` in `Pulumi.prod.yaml` (name, numeric ID from `gh api repos/<owner>/<repo> --jq .id`, default branch) and `pulumi up`.

In each product repo, create the GitHub environment `globalhost` and restrict its deployment branches to the default branch. The dispatcher job declares `environment: globalhost`.

### Applying changes to a preview service

Two rules for any `pulumi up` that changes a `<product>-<part>-preview` Cloud Run service (its guard image or settings, scaling, probes):
- **Open PRs lose their preview tags.** Traffic is ignored in the program, so Pulumi re-sends the traffic in its state, which never holds the workflow's `pr-<n>` tags, and Cloud Run drops them even when the rest of the update fails. Before applying, list the tags (`gcloud run services describe <service> --project <product>-dev --region us-central1 --format=json`, `status.traffic`); afterwards, put each back with `gcloud run services update-traffic <service> --project <product>-dev --region us-central1 --set-tags pr-<n>=<revision>`, or push to each PR.
- **A failed update can use up the revision name.** If Cloud Run created the revision before the update failed, the next attempt reports "Revision named `<service>-g…` with different configuration already exists". Bump `PREVIEW_REVISION_GENERATION` in `src/previews.ts` by PR and apply again.
- **Never refresh the preview services** (a stack-wide `--refresh` included; to check drift elsewhere, such as the prod triggers above, use `pulumi preview --refresh --target <urn>`). Refresh reads back the workflow's revision name and app image, and the next update re-sends the template's hashed revision name with them, which Cloud Run refuses if that name exists. The template's revision name (`<service>-g<hash>`) changes with every Pulumi-owned template change, so a plain `pulumi up` never reuses one.

### Previews (once)

1. Create a Cloudflare API token (My Profile → API Tokens → Custom) with: Account › Workers Scripts: Edit, Account › Access: Apps and Policies: Edit, Account › Access: Service Tokens: Edit, Account › Workers KV Storage: Edit (ADR-0026's share records; without it Pulumi can't create or delete any KV namespace); Zone (`globalhost.ai` only) › Workers Routes: Edit, DNS: Edit. Then:
   ```sh
   pulumi config set --secret cloudflare:apiToken
   pulumi config set --secret --path 'cloudflare.accountId' <id>   # globalhost-ops/factory/ids.md
   pulumi config set --secret --path 'cloudflare.zoneId' <id>
   pulumi config set --secret --path 'cloudflare.zone' globalhost.ai
   pulumi config set --secret --path 'cloudflare.teamDomain' <team>.cloudflareaccess.com
   pulumi config set --secret --path 'cloudflare.ownerEmails[0]' <owner email>
   pulumi config set --secret --path 'cloudflare.otpIdentityProviderId' <the account's one-time PIN identity provider ID>
   ```
2. `pulumi up` creates the image registry, identities, buckets, edge and Access app (no Cloud Run services yet).
3. Set repo variables on this repo from `pulumi stack output`: `GCP_IMAGES_WIF_PROVIDER`, `GCP_IMAGES_SA`, `GCP_IMAGES_REPOSITORY`. Run `gh workflow run access-guard-image.yml --ref main`; its summary prints the digest.
4. Set `accessGuardImage` in `Pulumi.prod.yaml` to that digest by PR, then `pulumi up` again: this creates the preview services and fills the Worker's service map.
5. In the product repo, create GitHub environments `preview-deploy` and `preview-screenshots` (deployment branches: the default branch only), and set the repo variable `GLOBALHOST_PREVIEW_WIF_PROVIDER` to the provider name from `pulumi stack output previews`.

### Preview sharing (ADR-0026 stage 2)

Everything for guest shares is behind `previewSharing`: `off` (the default; no value means off), `router`, `on`. With `off` the stack is unchanged. `router` deploys everything except the guests' policy, which stays owner-only; `on` then points that policy at the evaluator. Two steps because the policy can't wait for the router script in one `pulumi up` (the script needs the guest application's AUD, which needs the policy): if Cloudflare checked the keys URL when saving the policy and the router weren't serving it yet, a one-step rollout would stop before the router got its key. In order:

1. **Guard image.** The guard that understands `GUEST_ACCESS_AUD`/`SHARE_HOP_PUBLIC_KEY` was merged in #95. `access-guard-image.yml` publishes on every push to main that touches the guard; take the digest from the summary of a run at or after #95's commit (or `gh workflow run access-guard-image.yml --ref main`) and set `accessGuardImage` to it by PR. The program refuses `previewSharing` without `accessGuardImage`, but can't tell an old digest from a new one: an older guard reads only `PORT`, `UPSTREAM_PORT`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `HEALTH_PATH`, so it ignores the new variables and stays owner-only (guests get 403, nothing opens).
2. **Config.** Set `shipPasskeys` in `Pulumi.prod.yaml` to the same JSON array as `SHIP_PASSKEYS` in `packages/mcp/wrangler.jsonc` (public keys; the router verifies only EC P-256), and `previewSharing: router`. Optional: `shareEpoch` (default 1; raising it ends every share), `pulumi config set --secret --path 'previewSeatKeepEmails[0]' <email>` for anyone besides `ownerEmails` whose seat must never be freed.
3. **Step A: `pulumi up` with `router`** (no `--refresh`; list open PRs' tags first and re-attach them afterwards, "Applying changes to a preview service"). It creates the keys, the KV namespace and the `share-eval` bypass, updates the router (bindings, cron) and rolls new preview service revisions; the guests' policy doesn't change. Open PRs' tagged revisions keep the old guard settings until their next preview deploy. Check:
   - `curl -s https://share-eval.<zone>/keys` returns `{"keys":[{"kty":"RSA",...}]}` (a JWKS), with no Access login in front;
   - a `-share` host still asks for the guests' one-time PIN login and, after the owner signs in, answers 403 (no share);
   - the owner's preview hosts behave as before.
4. **Seat token, before the first real share.** Create a Cloudflare API token with exactly Account › Access: Users Read and Account › Zero Trust: Seats Write (nothing else), then `pulumi config set --secret previewSeatToken` and `pulumi up`. Once `on` includes everyone, strangers may be able to request one-time PINs on a `-share` login page and might take seats (unproven: the evaluator should refuse them at login); nothing frees a seat until this token exists. The seat step starts in `dry-run`; once a run's log line (Workers Logs, `globalhost-preview-router`) shows the counts you expect, set `previewSeatCleanup: apply` and `pulumi up`. Record cleanup runs from step A either way.
5. **Step B: `previewSharing: on`, `pulumi up`.** The guests' policy becomes everyone + External Evaluation at `https://share-eval.<zone>/`. Until a share exists, every guest sign-in is refused at login.
6. Put `pulumi stack output previewSharesKvNamespaceId` into the MCP Worker's `wrangler.jsonc` (stage 3).

With `router` or `on`, `pulumi preview` shows the router's bindings and the policy's `requires` as `[secret]` (they derive from the secret `cloudflare` object), so review the change by the resource list (keys, KV, `share-eval` app and policy, cron trigger) and the checks above, not by the diff.

To end every share at once (e.g. the MCP Worker is suspect), raise `shareEpoch` and `pulumi up`. Rotating the hop key is `pulumi up --replace` on `share-hop-key`; shared PRs' guests are locked out until each PR's next preview deploy.

### G.Host chat backend (ADR-0024, `src/ghost.ts`)

Behind `ghost.enabled` (default `off`: nothing is created). On needs `ghostApp: on`, `bucketPrincipals: per-repo` (no shared read-write account on the control bucket), the `cloudflare` config and the secret config `ghostPrivate` (repos G.Host may act on, with GitHub IDs and visibility, and the Anthropic federation IDs: private names stay out of this public repo). It creates `sa:globalhost-ghost`, the KMS key ring `globalhost-ghost` (can't be deleted) and its key with an authoritative IAM policy naming only that account, the secret `globalhost-ghost-mcp-grant`, a conditioned grant on `ghost/` and `ghost-state/` in the control bucket, lifecycle rules for both, and a condition on the nightly and cleanup readers leaving `ghost/` out. The public, one-instance Cloud Run service comes once `ghost.image` is set. Outputs: `ghostServiceAccount`, `ghostServiceAccountUniqueId` (for the Anthropic federation rule), `ghostServiceUrl` (for the app Worker's `GHOST_BACKEND_URL`). Full order of owner steps: `packages/ghost/README.md`.

### G.Host app (ADR-0030)

Behind `ghostApp` (`off` by default). Not applied yet; the owner decides when. In order:

1. Set `ghostApp: on` in `Pulumi.prod.yaml` by PR, then `pulumi up`. It creates only the `app.<zone>` Access application and its owner policy. Check: `https://app.globalhost.ai/` asks for the Access login (the app application's, not the previews'), and after it answers the preview router's 404 until the Worker is deployed.
2. Put `pulumi stack output ghostAppAccessAud` into `ACCESS_AUD` in `packages/app/wrangler.jsonc` (an AUD tag isn't a secret) and follow `packages/app/README.md` to set the Worker's secrets, deploy the MCP Worker with the `ghost-app` client, then deploy the app Worker.

To retire the app, delete the Worker (Wrangler) first, then set `ghostApp: off` and `pulumi up`.

### Landing page (packages/site)

Behind `site` (`off` by default). Set `site: on` in `Pulumi.prod.yaml` by PR, then `pulumi up`: it creates only the `www.<zone>` bypass application and its policy. Then follow `packages/site/README.md` to deploy the Worker. To retire the page, delete the Worker (Wrangler) first, then set `site: off` and `pulumi up`.

## Checks after apply (P1-04 AC)

```sh
# gh-dispatch holds no project-level role (expect no output)
gcloud projects get-iam-policy globalhost-factory --format=json \
  | jq -r '.bindings[] | select(.members[] | contains("globalhost-gh-dispatch")) | .role'
# The App key's readers: gh-dispatch and gh-review, plus the broker once tokenBroker is set; only the broker once
# removeDirectAppKeyAccess is true
gcloud secrets get-iam-policy github-app-key --project=globalhost-factory
# Simulated 100% budget message flips paused (then resume by hand)
gcloud pubsub topics publish globalhost-budget-alerts --project=globalhost-factory \
  --message='{"budgetDisplayName":"globalhost-factory-monthly","alertThresholdExceeded":1.0,"costAmount":25.0,"budgetAmount":25.0,"currencyCode":"USD"}'
gcloud storage cat gs://globalhost-control/state.json
```

## Development

`pnpm test` runs the program against Pulumi mocks (`test/factory.test.ts`) and the budget function's logic against a fake store with generation-match semantics (`test/budget-pause.test.ts`).

The function's deployed dependencies are locked separately in `functions/budget-pause/deploy/` (`package.json` + `package-lock.json`, Cloud Build runs `npm ci`). Regenerate the lockfile with `npm install --package-lock-only --ignore-scripts` in that directory after changing the version.
