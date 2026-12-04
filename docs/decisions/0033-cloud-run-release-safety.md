# ADR-0033: Cloud Run release safety: credential-free build, deploy from the digest, staged rollout, auto-rollback

- Status: proposed
- Date: 2026-12-03
- Relates to: ADR-0015 §8–9 (release safety before L3), ADR-0017 and ADR-0019 (release observer, "deployed" means served), ADR-0022 §1 and §8 (owner-merge check, build/sign split for VMs)
- PLAN: P2-01d (numu-know release safety)
- Numbering: written in parallel with other tracks; renumber if 0033 is taken when this merges.

## Context

ADR-0015 §9 lets a part be agent-merged (L3) only if its deploy adapter gives three guarantees: the build runs with no prod or deploy credentials and a separate deploy step consumes only the built artifact; a staged rollout with synthetic health checks; automatic rollback. `globalhost validate` was supposed to refuse L3 without them and didn't.

numu-know deploys through a Cloud Build trigger on push to `main` (`cloudbuild.yaml`, managed in `infra/factory` per ADR-0019). One build, as one identity, runs the Dockerfile (product code) and then deploys to 100% of traffic. Build-time code therefore runs next to deploy credentials, which is why a `release-set` pass says nothing about build-time code today, and nothing rolls back a bad revision.

`gce-vm-pull` (ADR-0022) already separates the build from the signer; this ADR applies the same shape to Cloud Run.

## Decision

1. **Adapters declare release safety; validate enforces it.** Core's `AdapterDescriptor` gains an optional, pure `releaseSafety(cfg) → { buildDeploySplit, stagedRollout, autoRollback }`. With `autonomy: L3`, `validateFactoryConfig` reports `l3_release_unsafe` on every release target whose adapter doesn't return a literal `true` for all three for its parsed config; a missing or throwing declaration lacks all three. Declarations today:
   - `cloud-build-trigger`: none (observe-only; the trigger builds and deploys in one run);
   - `gce-vm-pull`: split and rollback, not staged (one VM switches all at once after a health check; owner decision 7);
   - `cloud-run` (new): all three, unless `rollout.steps` is `[100]`.

2. **A new `cloud-run` adapter: build without credentials, deploy only the digest.** It renders its own `globalhost-release.yml` (its whole release execution set, plus `releaseInputs`), which replaces the observer-only template:
   - `verify`: `verify-owner-merge` (ADR-0022 §1).
   - `build`: `contents: read` only, no `id-token`, no environment, no secrets or variables. Checkout without persisted credentials; `docker buildx` on a digest-pinned BuildKit exports a single-platform OCI image layout (`--provenance=false --sbom=false`, no registry, no push) and outputs its manifest digest; the layout is uploaded as a one-day artifact. Because the job can't mint an OIDC token, it can't reach the deployer or the observer through any WIF provider, whatever its Dockerfile runs.
   - `deploy`: environment `release`, `id-token: write` and `contents: read`, no checkout and no `run:` steps. The pinned factory action's `cloud-run-deploy` verifies the layout against the build's digest (exactly one image manifest, equal to the digest; every blob's size and SHA-256), pushes exactly those bytes to Artifact Registry (credentials only to the registry's own origin; the registry must confirm the same digest) tagged with the commit, and deploys `image@sha256:…`. Nothing is rebuilt or re-compressed. Service, region, image repository and rollout settings come from the workflow file, never from variables.
   - `observe`: the existing read-only observer identity confirms 100% of traffic is on one ready revision labelled `globalhost-commit=<sha>` that runs a digest of the configured image (tags never count).
   Build tooling (Dockerfile, build scripts) leaves the release execution set: it runs without credentials, and only its digest-checked output is deployed. It still runs in prod as the app, like any runtime code (ADR-0015 §9's accepted residual risk).

3. **Staged rollout with synthetic health checks.** The deploy step (`rollout.ts`):
   1. Refuses, changing nothing, unless the service is fully on one ready revision (`previous`), isn't reconciling, and the commit descends from the one `previous` is labelled with (GitHub compare; no replaying an old build).
   2. Creates revision `<service>-<sha7>-a<attempt>` with 0% traffic and tag `c<sha12>`. It changes only the serving container's image and its `GLOBALHOST_COMMIT` env var, the revision name and the `globalhost-commit` label; every other setting (env, secrets, runtime account, scaling, ingress) is written back exactly as read, etag-guarded.
   3. Checks the revision is ready, runs the pushed digest and carries the label, then probes its tagged `*.run.app` URL: `probes` probes, each passing only on HTTP 200 within `maxLatencyMs` and, with `expectCommit`, a body of exactly `{"commit":"<sha>"}`.
   4. For each step in `rollout.steps`, moves that percentage, confirms `trafficStatuses` shows it, and probes for `soakSeconds`. With `rollout.errorRate`, it also reads the new revision's `request_count` by response class from Cloud Monitoring for the step and fails over `maxRatio` 5xx (inconclusive below `minRequests`). Monitoring counts the gate's own probes too and can't tell them apart, so the window's answered probes (and their 5xx) are subtracted first, clamped at zero: only real traffic is judged, and 1 failure in 2 real requests fails a 5% gate however many probes passed.
   5. At 100% (after its soak) it drops the tag.
   A window fails as soon as failures exceed `floor(maxFailureRatio × planned probes)`, and passes only if its last probe passed, so a flapping revision fails.

4. **Automatic rollback.** Any failure after the first write (a failed window or error-rate gate, an API error or timeout, a revision that isn't ready or runs another image, someone else changing the service mid-rollout) puts 100% of traffic back on `previous`, changing only traffic, then confirms it, up to three tries. If that fails, the step throws `RollbackFailedError` and the job fails loudly. The failed revision is left with no traffic and no tag. The step exits green only on promotion; a refusal or rollback is red.

   A rollout interrupted from outside (the job cancelled, timed out, or killed) is covered three ways. The new revision carries a `globalhost-previous` label naming the revision it replaces. On SIGINT/SIGTERM the step runs `rollbackIfNeeded` before it exits. And the deploy job ends with a `cloud-run-rollback` step, `if: cancelled() || failure()`, in the same job with the same deployer identity, running only the factory action: if the service's template is this commit's and traffic is split, tagged, or not 100% on the untagged new revision, it puts 100% back on the labelled previous revision; otherwise it changes nothing, so it is safe to run twice. Per-operation waits are bounded (5 minutes), the deploy step's `timeout-minutes` covers its worst case (every window and write at its limit, then its own rollback), and the job's timeout leaves the rollback step its full budget after that. The renderer refuses a config whose worst case doesn't fit GitHub's 6-hour job limit.

5. **The observer** gains `cloud-run` parts: it waits up to 5 minutes for `verifyLive` and comments with fixed text. Nothing new in its role (`run.services.get`, `run.revisions.get` already cover it). It runs whatever the deploy job's result (once the owner-merge check passed) and gets that result as `GLOBALHOST_DEPLOY_RESULT`: after a failed or cancelled deploy it reads the service once and reports the part failed, distinguishing a finished rollback from one that didn't finish (split traffic, an unready revision: "owner action needed"). Either way the release is `failed`, so a `RollbackFailedError` reaches the PR and, with notifications on, the owner's phone as `deploy_failed` through the existing notify path.

6. **Infra, off by default.** `infra/factory` `cloudRunReleases: []` creates nothing. Per entry: WIF provider `<product>-run-deploy` (owner, repo ID, `push`, default branch, the default branch's `globalhost-release.yml`, environment `release`, GitHub-hosted; bound through `attribute.run_deploy`); service account `<product>-deploy`; a DOCKER Artifact Registry repository `<product>-releases` in the prod project with cleanup policies (untagged after 7 days, anything after 90, the newest 20 kept) and `artifactregistry.writer` for the deployer only; a custom role with `run.services.get/update` and `run.revisions.get`, bound with an IAM condition on the one service's resource name; a custom role with `run.operations.get` and `monitoring.timeSeries.list`; `iam.serviceAccountUser` on the service's runtime account only. Config refuses a `cloudRunReleases` product without a matching `releaseObservers` entry, and refuses any enabled Cloud Build trigger for it: one deploy path.

## Owner decisions (recommended defaults in bold)

1. **Rollout steps: `[10, 50, 100]`**, soak **180 s** per step (including after 100%). About 10–11 minutes per release with the defaults. numu-know's traffic is low, so 10% for 3 minutes sees few real requests; the synthetic probes carry the gate.
2. **Health endpoint: `GET /api/health` → `200 {"commit":"<GLOBALHOST_COMMIT>"}`**, the gce-vm-pull contract. numu-know must add it (reading the env var the rollout sets) before switching. `expectCommit: false` accepts any 200, which is weaker: a revision that serves an old build would pass.
3. **Probe thresholds: 10 probes every 6 s, 2000 ms latency limit, zero failures tolerated.** Any failure rolls back. A non-zero `maxFailureRatio` (up to 0.5) trades flake tolerance for safety.
4. **Real-traffic error rate: on for numu-know at `maxRatio: 0.05`, `minRequests: 20`.** Off by default in the schema (it needs the Monitoring read the deployer gets anyway). Monitoring data lags 1–3 minutes, so a soak under ~3 minutes sees little.
5. **Cloud Build goes; GitHub Actions builds and deploys.** The trigger is disabled (kept in Pulumi as `disabled: true` for a quick revert), not deleted. Keeping Cloud Build for the build would put build-time code next to its service account again unless that account had no deploy rights; possible, but it adds a second CI system for no gain.
6. **Cost: about $0 a month extra.** Actions minutes for a public repo are free; a private repo spends ~15 minutes per release of the plan's minutes. Artifact Registry: the first 0.5 GB is free, then $0.10/GB-month, bounded by the cleanup policies (≈20 images). Cloud Monitoring reads of built-in metrics are free. Old revisions with 0% traffic cost nothing unless they set min-instances: if numu-know sets min-instances, a tagged 0% revision is billed while it is warm during the rollout (minutes).
7. **`gce-vm-pull` is not L3-eligible** until the owner decides a health-gated cutover on one VM counts as staged, or adds a second instance. Recommended: leave it refused.
8. **Private services:** if numu-know's service doesn't allow unauthenticated invocations, probes need an ID token and the deployer needs `run.invoker` on the service. Not built; numu-know is public.

## Owner rollout (numu-know), none of it done by this change

1. Add `/api/health` returning `{"commit": process.env.GLOBALHOST_COMMIT}` to numu-know, merged and deployed the old way.
2. Note the service's runtime account (refused if it's the default compute account; give the service its own account first if so).
3. In `infra/factory/Pulumi.prod.yaml`: add a `cloudRunReleases` entry (`product: numu-know`, `prodProject: numu-know`, `repo`, `region: us-central1`, `service: numu-know`, `runtimeServiceAccount`), and set the Cloud Build `main` trigger to `disabled: true` in the same PR (config refuses otherwise). `pulumi preview`, then `pulumi up`.
4. In numu-know: create the `release` environment restricted to `main`; set `GLOBALHOST_RUN_DEPLOY_WIF_PROVIDER` and `GLOBALHOST_RUN_DEPLOY_SA` from `pulumi stack output cloudRunReleases`; keep the observer variables.
5. Change numu-know's `factory.yaml` part to `adapter: cloud-run` with `service`, `region`, `image` (the stack output) and, recommended, `rollout.errorRate: {}`; render the workflow with the adapter (`renderReleaseWorkflow`) and replace `globalhost-release.yml`, with `globalhost install` pinning the action SHA. One owner-merged PR.
6. Watch the first release end to end. To revert: re-enable the trigger and restore the observer-only workflow.
7. Only after a few clean releases: consider L3 (it still needs everything else ADR-0015 lists). Before L3, check both by hand, since `globalhost validate` reads only `factory.yaml`: the Cloud Build trigger is disabled (Pulumi config also refuses an enabled one alongside a `cloudRunReleases` entry), and the committed `globalhost-release.yml` is the adapter's render for the current config, not an older render or a hand edit. Checking the render in `validate` isn't cheap: the file pins the factory action SHA and owner IDs that `validate` doesn't have, so it is left to the release-set guard (a change to the workflow needs the owner) and a later `globalhost install --check`.

## Consequences

- `globalhost validate` now refuses L3 for every product until it moves to `cloud-run`; nothing is at L3 today.
- The release execution set for `cloud-run` parts is the workflow file; Dockerfile changes no longer escalate as release-set changes. They still run in prod as the app.
- The deployer can update the one service, so it could change any of that service's settings (env, secret references, scaling) and act as its runtime account. It can't create or delete services, change IAM, read secret values, or touch other services. It is minted only in the `release` environment by the default branch's workflow, whose deploy job runs only factory code pinned by SHA.
- After a rollback the service's template still names the failed revision until the next release. A manual `gcloud run services update` before then would create a revision from that template; deploy through a merge instead.
- The IAM condition on the service's resource name, the `run.operations.get` grant and the registry token flow are written from the API documentation and tested against fakes only; the first owner rollout is their live test. On the condition in particular: IAM evaluates `resource.name` as the API names the resource, and for Cloud Run v2 that may be `projects/<project number>/…` rather than the project ID the condition is written with. If the deployer's first `services.get` is denied, rewrite the condition with the number (`serviceCondition` in `infra/factory/src/run-releases.ts`, one place, with an exact-string test).
- A rolled-back or refused release fails the workflow but posts no PR comment or push notification (the observe job needs the deploy to succeed). A follow-up can run `observe` with `if: !cancelled()`.
