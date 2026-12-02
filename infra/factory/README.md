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
| Service account | `globalhost-gh-dispatch` | the dispatcher (`sa:gh-dispatch`). Bucket- and secret-level roles only; impersonable only via `principalSet://…/attribute.dispatch/<repo id>@globalhost` |
| Secret | `github-app-key` | no version: the owner adds it with `infra/github-app`. Authoritative IAM policy: only `sa:gh-dispatch` and the reviewer `sa:globalhost-gh-review` can access it |
| Budget | `globalhost-factory-monthly` | $25/month on this project, 40/80/100% → Pub/Sub `globalhost-budget-alerts` |
| Function | `globalhost-budget-pause` | 2nd gen, Node 24, Pub/Sub trigger. At ≥100% writes `{ "paused": true }` to the public mirror `gs://globalhost-public/pause.json` (retried; a failure throws before `state.json` changes, so Pub/Sub retries), then sets `paused: true` in `gs://globalhost-control/state.json` with a generation-match write. Never un-pauses |
| Bucket | `globalhost-public` | world-readable (`legacyObjectReader`: get, no list), holds only `pause.json` (`{ "paused": <bool> }`, `Cache-Control: no-store`) for the MCP Worker (ADR-0021 §7). Created by Pulumi as paused; after that only the pause and resume paths change it. No versioning; its only writer is the budget-pause identity, limited to that object |
| Service accounts | `globalhost-budget-pause`, `globalhost-fn-build` | function runtime/trigger identity (can write only `state.json`), and its build identity (instead of the default compute SA) |
| Artifact Registry | `globalhost-functions` | only because Cloud Functions 2nd gen builds a container; keeps the 2 newest versions |
| Bucket | `globalhost-functions-source` | the function's source zip (one object, replaced by Pulumi on change) |

### Previews (PLAN P1-11, ADR-0007/0016, `src/previews.ts`)

| Where | Resource | Notes |
|---|---|---|
| factory | AR `globalhost-images`, SA `globalhost-image-publisher`, WIF provider `globalhost-images` | `access-guard` image; only `access-guard-image.yml` on main can push (provider pins `job_workflow_ref`) |
| factory | WIF provider `<product>-preview` per product | only `globalhost-preview.yml` on the repo's default branch (`job_workflow_ref`), in environment `preview-deploy` or `preview-screenshots`; `workflow_run` needs an actor in `previewActorIds` (owner + factory bot) |
| `<product>-dev` | APIs, AR `previews` (untagged 1 day, all 30 days), SAs `preview-deployer`, `preview-screenshots`, `preview-runtime`, custom role `globalhostPreviewAuthDomains` | deployer: push, read `globalhost-images` (deploy checks the guard image), `run.developer` on its services, act as runtime, the custom role (`firebaseauth.configs.get/update`); screenshots: the token secrets and creating screenshot objects; runtime: `datastore.user` |
| `<product>-dev` | bucket `<dev project>-previews` | public read by URL, not listable (PR comment screenshots, dev data only), deleted after 30 days |
| `<product>-dev` | Cloud Run `<product>-<part>-preview` per part | `guard` (ingress, :8080, starts first) + `app` (:3000, depends on the guard, replaced per PR). `allUsers` invoker: the guard is the gate. Created once `accessGuardImage` and `cloudflare` are set. Run `pulumi up --refresh` so live PR tags are in state before an update |
| `<product>-dev` | secrets `preview-access-client-id/secret` | the Access CI service token (1 year); readable by `preview-screenshots` only |
| Cloudflare | proxied `*` AAAA `100::`, Worker `globalhost-preview-router` + route `*.<zone>/*`, Access app `globalhost previews` (owner policy + CI service-token policy), service token | the Worker's `PREVIEW_SERVICES` map is built from the services above |
| billing | the factory budget's filter includes each dev project | dev spend counts toward the alerts and the `paused` flag (preview workflows don't read the flag yet) |

### Release observers (PLAN P1-12, ADR-0017, `src/releases.ts`)

| Where | Resource | Notes |
|---|---|---|
| factory | WIF provider `<product>-release`, SA `<product>-release-observer` | only `globalhost-release.yml` on the product repo's default branch, on `push` |
| prod project | custom role `globalhostReleaseObserver` (`cloudbuild.builds.get`, `cloudbuild.builds.list`, `run.services.get`, `run.revisions.get`; ADR-0019) and its one grant to the observer | the observer's only access to any prod project; read-only |
| prod project | Cloud Build triggers in `releaseObservers[].triggers` (ADR-0019) | imported (`import` option, by trigger ID) and `protect`ed. Each builds the repo's config file (no inline steps; the schema has no field for them) and sets `_SERVICE_NAME` from `service`. Exactly one enabled trigger per product is on the default branch |

Custom roles are soft-deleted: a destroyed `globalhostReleaseObserver` can be undeleted for 7 days, and its ID can't be reused for about 37 days, so a destroy and re-apply in that window fails. Before the first apply, check the product's Cloud Build trigger holds no plaintext secrets in substitutions or step env/args (ADR-0017). Plain env vars on the prod Cloud Run services are readable by the observer too (ADR-0019): keep secrets in Secret Manager.

The prod triggers are managed here, so a hand edit in the console is drift. Pulumi diffs against its state, not the live trigger, so drift shows only with a refresh: `pulumi preview --refresh` shows it as a diff and `pulumi up --refresh` reverts it. Nothing checks this on a schedule. Only one trigger per product may be enabled, on the default branch (prod is reached only by merging). To change a trigger, edit `Pulumi.prod.yaml` in a PR, then the owner runs `pulumi preview` and `pulumi up`. The first `pulumi up` after adding a trigger only imports it; preview must show `import` with no diff (a diff means the config doesn't match the live trigger, and the import fails). Removing a trigger from config fails while it's protected: run `pulumi state unprotect` first if it really should be deleted, or `pulumi state delete` to stop managing it. Renaming a trigger's `key` (or the product) changes its URN, which `protect` turns into a failed up: use `pulumi state rename` first. The `import` option can stay: it's ignored once the trigger is in state, and never creates one.

After `pulumi up`, set the product repo's variables `GLOBALHOST_RELEASE_WIF_PROVIDER` and `GLOBALHOST_RELEASE_SA` from `pulumi stack output releaseObservers`.

### Reviewer (PLAN P2-01, ADR-0018, `src/reviews.ts`)

Created only once `reviewRepos` lists a repo (each must match a `dispatchRepos` entry).

| Resource | Notes |
|---|---|
| WIF provider `github/globalhost-review` | only `globalhost-review.yml` on a listed repo's default branch (`job_workflow_ref` and `workflow_ref`), event `workflow_run` or `pull_request_target`, environment `globalhost-review`, GitHub-hosted runner |
| SA `globalhost-gh-review` | impersonable only via `principalSet://…/attribute.review/<repo id>@globalhost-review` |

| Scope | Role | Condition (object names) | Why |
|---|---|---|---|
| `globalhost-control` | `roles/storage.objectUser` | `reviews/<owner>/<name>/` (lowercased) and `spend/*/<owner>__<name>.json`, per listed repo | review claims and the PR ledger, and the day's spend shared with builders (compare-and-swap) |
| `globalhost-control` | `roles/storage.objectViewer` | `state.json` | the kill switch, read-only |
| `globalhost-runs` | `roles/storage.objectCreator` | `<owner>/<name>/reviews/` (lowercased), per listed repo | create-only review archive; no read, overwrite or delete |
| secret `github-app-key` | `roles/secretmanager.secretAccessor` | — | mint the review-scoped installation token (`REVIEW_PERMISSIONS`). The key can mint any of the App's permissions, so that scoping is self-restraint (ADR-0018) |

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

### Permissions of `sa:globalhost-gh-dispatch`

| Scope | Role | Why |
|---|---|---|
| `globalhost-control` | `roles/storage.objectUser` | read/write/delete `state.json`, spend records, lock objects, review claims and ledgers (compare-and-swap via generation match) |
| `globalhost-runs` | `roles/storage.objectCreator` | archive run artifacts (no overwrite or delete) |
| `globalhost-runs` | `roles/storage.objectViewer` | read run artifacts |
| secret `github-app-key` | `roles/secretmanager.secretAccessor` | mint App installation tokens |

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

### Previews (once)

1. Create a Cloudflare API token (My Profile → API Tokens → Custom) with: Account › Workers Scripts: Edit, Account › Access: Apps and Policies: Edit, Account › Access: Service Tokens: Edit; Zone (`globalhost.ai` only) › Workers Routes: Edit, DNS: Edit. Then:
   ```sh
   pulumi config set --secret cloudflare:apiToken
   pulumi config set --secret --path 'cloudflare.accountId' <id>   # globalhost-ops/factory/ids.md
   pulumi config set --secret --path 'cloudflare.zoneId' <id>
   pulumi config set --secret --path 'cloudflare.zone' globalhost.ai
   pulumi config set --secret --path 'cloudflare.teamDomain' <team>.cloudflareaccess.com
   pulumi config set --secret --path 'cloudflare.ownerEmails[0]' <owner email>
   ```
2. `pulumi up` creates the image registry, identities, buckets, edge and Access app (no Cloud Run services yet).
3. Set repo variables on this repo from `pulumi stack output`: `GCP_IMAGES_WIF_PROVIDER`, `GCP_IMAGES_SA`, `GCP_IMAGES_REPOSITORY`. Run `gh workflow run access-guard-image.yml --ref main`; its summary prints the digest.
4. Set `accessGuardImage` in `Pulumi.prod.yaml` to that digest by PR, then `pulumi up --refresh` again: this creates the preview services and fills the Worker's service map.
5. In the product repo, create GitHub environments `preview-deploy` and `preview-screenshots` (deployment branches: the default branch only), and set the repo variable `GLOBALHOST_PREVIEW_WIF_PROVIDER` to the provider name from `pulumi stack output previews`.

## Checks after apply (P1-04 AC)

```sh
# gh-dispatch holds no project-level role (expect no output)
gcloud projects get-iam-policy globalhost-factory --format=json \
  | jq -r '.bindings[] | select(.members[] | contains("globalhost-gh-dispatch")) | .role'
# Only gh-dispatch and gh-review on the App key secret
gcloud secrets get-iam-policy github-app-key --project=globalhost-factory
# Simulated 100% budget message flips paused (then resume by hand)
gcloud pubsub topics publish globalhost-budget-alerts --project=globalhost-factory \
  --message='{"budgetDisplayName":"globalhost-factory-monthly","alertThresholdExceeded":1.0,"costAmount":25.0,"budgetAmount":25.0,"currencyCode":"USD"}'
gcloud storage cat gs://globalhost-control/state.json
```

## Development

`pnpm test` runs the program against Pulumi mocks (`test/factory.test.ts`) and the budget function's logic against a fake store with generation-match semantics (`test/budget-pause.test.ts`).

The function's deployed dependencies are locked separately in `functions/budget-pause/deploy/` (`package.json` + `package-lock.json`, Cloud Build runs `npm ci`). Regenerate the lockfile with `npm install --package-lock-only --ignore-scripts` in that directory after changing the version.
