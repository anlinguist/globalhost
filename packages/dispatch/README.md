# @globalhost/dispatch

The dispatcher and publisher (PLAN P1-07, ARCHITECTURE §2.3). It's the logic behind the workflow installed in product repos, `templates/.github/workflows/globalhost.yml`. That workflow runs it through the composite action `packages/action`, pinned by commit SHA.

## Flow

```
issues.labeled / issue_comment / pull_request_target.labeled (factory:fix-review)
  └─ gate      (read-only GITHUB_TOKEN, no environment)
       factory.yaml from the default branch → trust gate (owner IDs) → start | resume | fix-review | ignore
  └─ dispatch  (environment `globalhost`; id-token: write)
       WIF → GCP as sa:globalhost-gh-dispatch
       kill switch, daily budget, branch claim, builder slot      (gs://globalhost-control)
       each part's profile detects on a REST snapshot of the default branch
         → guidance + network environment for the run
       Managed Agents session via the GitHub OIDC → Anthropic rule (ADR-0014)
       archive outputs                                            (gs://globalhost-runs)
       App installation token (key from Secret Manager, minted per write)
       publisher: re-verify bundle → path policy → push factory/issue-<n> (never forced)
                  → draft PR → run report + labels
```

**Run and publish share one job.** The agent never executes in the Actions job: it runs in the Managed Agents sandbox and returns a git bundle. The job only fetches that bundle into a bare repo, with no checkout and no hooks. Splitting the job would add an artifact hop without separating any untrusted code.

**What triggers what:**

| Trigger | Result |
|---|---|
| An owner applies `factory:plan` | Planner run. The plan is posted as an issue comment, and the issue is labeled `factory:planned`. |
| An owner applies `factory:build` | Builder run, which starts from the latest plan if there is one. It pushes `factory/issue-<n>`, opens a draft PR, and labels the issue `factory:in-review`. |
| An owner comments on a `factory/*` PR | The builder's session resumes with the comment as feedback, plus a budget top-up of `limits.perRunUsd`. A comment starting with `>`, containing `[no-factory]`, or carrying a machine record (`<!-- globalhost:` ... `-->`, as the MCP server's share and ship comments do), is ignored. |
| An owner replies on an issue labeled `factory:planned` or `factory:blocked` | The planner's session resumes with the reply as feedback (same budget top-up) and posts a revised plan. Same opt-outs as PR steering. |
| An owner applies `factory:fix-review` to a `factory/*` PR (ADR-0027) | If the bot posted a review of the PR's current head and its archived record has findings to fix (completed, no reviewer-aimed text, a finding outside `meta`), the builder's session resumes for one round with each finding's structured fields only (`id`, `area`, `category`, `code`, `severity`, `file`, `line`), same budget top-up. Otherwise a fixed-text comment says why. The label is removed either way (`src/fix-review.ts`). |
| Anything by a non-owner | Nothing. No run and no comment. |

The session ID travels in a hidden marker on the bot's run-report comment. Only markers on comments by the App's bot user are trusted, and agent text has `<!--` neutralized before it's posted.

**After a merge** (P1-12), `templates/.github/workflows/globalhost-release.yml` runs `globalhost dispatch observe` on the default branch. It waits for each `cloud-build-trigger` part's prod build for the merge commit, comments the result on the merged PR and on a factory PR's issue (build id, state, fixed text and console link only), and closes the issue once every part's merged commit is confirmed live, but only for PRs the App opened (needs `GLOBALHOST_APP_SLUG`; a factory branch whose PR was opened by hand doesn't auto-close).

A successful build is not a deploy (ADR-0019). Once a build succeeds, the adapter's `verifyLive` checks the part's `cloudRun: { service, region }` in `environments.prod.gcpProject`, retrying for up to `VERIFY_MINUTES` (5) after the build succeeds:

| Check | Fails as |
|---|---|
| the build pushed at least one image (`results.images`, i.e. the build config lists `images:`) | ❌ "the build pushed no images", at once |
| the service isn't reconciling, and 100% of `trafficStatuses` is on one revision | ❌ "traffic isn't 100% on one revision" or "revision … isn't ready" |
| that revision is Ready and its serving container (the one with ports, or the only one) runs this build's image, and no other container runs an older image from a pushed repository: a pinned digest equal to a pushed digest (preferred), else a tag equal to the full or 7+ char short SHA in a pushed repository | ❌ "isn't serving an image built from this commit" |
| Cloud Run answers: 401/403/404 at once; 429/5xx/network until the window ends; malformed responses at once | ⚠️ "Cloud Run couldn't be read" |

Only when all checks pass does the comment say "Deployed to prod via Cloud Build `<id>` ✅" and the issue close. Each ❌/⚠️ fails the job and leaves the issue open. Without `cloudRun` (or without `environments.prod`) the comment says "succeeded, but deployment can't be verified (no deploy target configured)", with no ✅; the issue stays open and the job stays green. Comments never carry image names, digests or revision names.

A failed or cancelled build, no build found, or a 401/403/404 from Cloud Build leaves the issue open and fails the job; a build still running at the deadline is reported and leaves the job green. Only the pushed head commit's PR is reported when one push lands several merges. Factory PRs reference their issue with `Refs #<n>`, and the publisher rewrites closing keywords in agent commit messages and the PR title to `refs`, so merging alone doesn't close it. Polling costs Actions minutes for up to the timeout on every push to the default branch (free on public repos; counts against the private-repo quota). Settings: `OBSERVE_TIMEOUT_MINUTES` (default 30, max 60), `OBSERVE_POLL_SECONDS` (default 20).

**Acceptance tests first** (P2-02, ADR-0029): `globalhost dispatch tests-first`, run by the installed `globalhost-tests-first.yml` (`step: tests-first`, `phase-minutes`, `total-minutes`). Env: `GITHUB_WORKSPACE` (a full-history checkout of the PR head), `GLOBALHOST_PR_BASE_SHA` and `GLOBALHOST_PR_HEAD_SHA` (from the event, through `env:`), `GLOBALHOST_PRODUCT_PATH` (the PATH the product's tests run with), `GLOBALHOST_TESTS_FIRST_PHASE_MINUTES` (1–60, default 15), `GLOBALHOST_TESTS_FIRST_TOTAL_MINUTES` (1–330, default 80; the step reports `timeout` past it) and `GITHUB_STEP_SUMMARY`. No token. It reads `factory.yaml` and each part's `testsFirst` at the base, classifies the first commit, refuses a head that no longer has the first commit's test files, then runs install + the base's test command in a temporary git worktree on the PR's merge base with only the first commit's test changes applied, on the plain merge base and on the head, stopping at the first deciding result. Exit 0 for `pass` or `not-applicable`, 1 for any other code (the template's step is `continue-on-error`); the summary and annotation (a warning for a finding) are fixed text per code plus `safePath`'d paths, and the report goes to the `report` output as one line of JSON. `globalhost dispatch tests-first-report` (the same workflow's report job, `step: tests-first-report`; ADR-0029, amended 2026-12-04) posts the check `globalhost/tests-first`. Env: `GITHUB_TOKEN` (checks write), `GITHUB_REPOSITORY`, `GITHUB_RUN_ID`, `GLOBALHOST_PR_HEAD_SHA`, `GLOBALHOST_TESTS_FIRST_REPORT` (the run job's `report` output) and `GLOBALHOST_TESTS_FIRST_RESULT` (how its step ended). Conclusion: `success` for a pass or nothing to check, `neutral` for a finding or a missing or malformed report, never `failure`.

**Owner-merge check** (ADR-0022 §1): `globalhost dispatch verify-owner-merge`, run by a release job before it signs or deploys (`step: verify-owner-merge`, `owner-ids: "<id>[,<id>…]"`). Env: `GITHUB_TOKEN` (`contents: read`, `pull-requests: read`), `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF` (must be the default branch), `GITHUB_EVENT_NAME` (must be `push`) and `GLOBALHOST_OWNER_IDS` (the action's `owner-ids`, hard-coded in the workflow file, never a repo variable). An empty PR list is asked again twice (3 s, then 10 s), since GitHub can lag in linking a fresh merge commit to its PR. Run it in its own job that the signing job `needs:`. It passes only when `commits/{sha}/pulls` and the full PR show a PR merged into the default branch with this SHA as its merge commit, by a `User` in `owner-ids`; anything else exits 1 with a fixed-text reason. The owner IDs live in the workflow file because neither App can edit workflows, while a direct push could rewrite `factory.yaml`. The `gce-vm-pull` release workflow runs it as its first job (`verify`), which the build and publish jobs `needs:`.

**VM release publish** (ADR-0022 §8, `gce-vm-pull`): `globalhost dispatch vm-release-publish`, the publish job of the adapter's release workflow, in the `release` environment, after `verify` and the credential-free `build`. It runs no product code and never checks out the repo. Env: `GITHUB_TOKEN` (`contents: read`, for the compare API), `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF` (the default branch), `GITHUB_EVENT_NAME` (`push`), `GLOBALHOST_RELEASE_TARBALL` (the build artifact), and `GLOBALHOST_RELEASE_BUCKET`, `GLOBALHOST_RELEASE_KMS_KEY` and `GLOBALHOST_RELEASE_PQ_KMS_KEY` (written in the workflow file), plus gcloud signed in as `<product>-release` through WIF. It reads `current.json`. If that already names this commit, it does nothing. Otherwise it refuses unless GitHub's compare API says the commit is ahead of the last released one, then signs `{v, repo, sha, sha256, seq, previous}` with both KMS key versions (P-256, and SLH-DSA over the bytes themselves; ADR-0022 §8a), checks each signature against its key's public half, uploads the tarball, manifest and both signatures under `releases/<sha>/` create-only, and rewrites `current.json` against the generation it read. Refusals exit 1 with fixed text (`not-descendant`, `release-exists`, `pointer-moved`, …); details in `packages/adapters/gce-vm-pull/README.md`.

**Cloud Run deploy** (ADR-0033, `cloud-run`): `globalhost dispatch cloud-run-deploy`, the deploy job of the adapter's release workflow, in the `release` environment, after `verify` and the credential-free `build`. It runs no product code and never checks out the repo. Env: `GITHUB_TOKEN` (`contents: read`, for the compare API), `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF` (the default branch), `GITHUB_EVENT_NAME` (`push`), `GITHUB_RUN_ATTEMPT`, `GLOBALHOST_OCI_LAYOUT` (the build artifact), `GLOBALHOST_IMAGE_DIGEST` (the build job's output; only compared), and `GLOBALHOST_PROD_PROJECT` and `GLOBALHOST_CLOUD_RUN_CONFIG` (written in the workflow file), plus gcloud signed in as `<product>-deploy` through WIF. Exit 0 only on promotion; a refusal (nothing changed) or a rollback (previous revision serving again) exits 1, and a failed rollback says so. On SIGINT/SIGTERM (a cancelled job) it rolls back before exiting. Details in `packages/adapters/cloud-run` (`rollout.ts`).

**Cloud Run rollback** (`cloud-run-rollback`): the same job's last step, `if: cancelled() || failure()`, as the same deployer identity. Env: `GITHUB_SHA`, `GITHUB_EVENT_NAME` (`push`), `GLOBALHOST_PROD_PROJECT`, `GLOBALHOST_CLOUD_RUN_CONFIG`. If the service's template is this commit's and the rollout didn't finish (split, tagged, or not 100% on the new revision), it puts 100% back on the revision named by the new revision's `globalhost-previous` label; otherwise it changes nothing. Idempotent; exits 1 only if the rollback itself fails.

**Observing a `cloud-run` part:** `observe` reads the service with the release observer identity for up to 5 minutes and says "Deployed to prod" only when 100% is on one ready revision labelled `globalhost-commit=<sha>` running a digest of the configured image. The workflow runs it after a failed or cancelled deploy too, with `GLOBALHOST_DEPLOY_RESULT`; then it reads the service once and reports the part failed: a finished rollback, or (split traffic, an unready revision) one that needs the owner. Either way the release is `failed` and `deploy_failed` is sent.

**Observing a `gce-vm-pull` part:** `observe` polls the part's `healthUrl` (`https://<host>/api/health`, exactly `{"commit":"<sha>"}`) every `OBSERVE_POLL_SECONDS` until it reports the merged commit, then says "Deployed to prod: the VM reports this commit ✅" and closes a factory issue. If it hasn't after 15 minutes it fails the job with a fixed-text ❌ (the VM may have rolled back). If the endpoint couldn't be read at the end it says so with the HTTP status. It never follows a redirect, never quotes the body, and needs no GCP identity.

**Worker preview deploy and delete** (ADR-0035 decision 5, `cloudflare-workers`): `globalhost dispatch worker-preview-deploy` and `worker-preview-delete`, the deploy and teardown jobs of the adapter's preview workflow, in the `preview-deploy` environment as `<product>-wpreview`. They refuse any event but `workflow_run` (deploy) or `pull_request_target` (delete) on the default branch, read the preview-only Worker's token from Secret Manager, and run the pinned Wrangler with a minimal environment. Neither runs product code.

**Worker release deploy** (ADR-0035, `cloudflare-workers`): `globalhost dispatch worker-release-deploy`, the deploy job of the adapter's release workflow, in the `release` environment, after `verify` and the credential-free `build`. It runs no product code. It needs WIF as `<product>-worker-release` (google-github-actions/auth before it), `GITHUB_TOKEN` with `contents: read`, and from the workflow file `GLOBALHOST_WORKER`, `GLOBALHOST_WORKER_HEALTH_URL`, `GLOBALHOST_WORKER_CONFIG` (the checked-out Wrangler configuration), `GLOBALHOST_WORKER_ARTIFACT` (the build output) and `GLOBALHOST_WORKER_DEPLOY_SECRET`. It refuses anything but a push to the default branch, installs the pinned Wrangler (`packages/wrangler-pin`) before reading the token, and gives Wrangler a minimal environment. Exit 0 only when the Worker reports the commit; details in `packages/adapters/cloudflare-workers/README.md`.

**Observing a `cloudflare-workers` part** (ADR-0035): the same health poll as `gce-vm-pull`, for up to 5 minutes, then "Deployed to prod: the Worker reports this commit ✅". No cloud identity is used. `GLOBALHOST_DEPLOY_RESULT` is not read for it: that variable is the cloud-run workflow's deploy job. No release workflow deploys a Worker yet (ADR-0035 stage 2).

**Ship** (P2-04, ADR-0025): `globalhost dispatch ship` in the installed `globalhost-ship.yml` (`step: ship`), environment `globalhost-merge`. Env and inputs:
- `GLOBALHOST_TOKEN_BROKER_URL`. Required: the merge App's token comes only from the broker, job `merge`. Unset means the step logs "not configured" and does nothing.
- The action's `owner-ids` and `factory-app-slug`, written in the workflow file.
- `owner-passkeys`: a JSON array of `{ id, jwk }`: the owner's ship passkey, as `https://ship.globalhost.ai/register` prints it (ADR-0025 §4). Empty means ships made through the MCP server never count.
- `ci-checks`: the factory CI's check-run names, comma-separated (required). Each must have completed with `success` on the head.
- Optional: `merge-app-slug` (default `globalhost-merge`), `passkey-rp-id` (`ship.globalhost.ai`, the static ship page's RP ID; the expected origin is `https://` plus it. attestations count only for exactly `ship.globalhost.ai`: with any other value, such as `mcp.globalhost.ai`, none counts and the run logs why, while direct-label ships with `require-attestation: "false"` still work), `pause-url` (the public mirror), `merge-method` (`merge`), `wait-minutes` (20, at most 60), `require-factory-branch` (`true`), `require-verdict` (`false`; a verdict is always required for a ship made through the MCP server), `require-attestation` (`true` by default: every ship needs the passkey, even a label GitHub reports as direct, and no start label counts as proof an owner started a stranger's issue; `"false"` is an explicit opt-out, ADR-0025).
- From the runner: `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID`, `GITHUB_EVENT_PATH`, and the OIDC request variables.

- `merge-policy` (`GLOBALHOST_MERGE_POLICY`; ADR-0034): `shadow` (default) records the merge policy's own decision on every open factory PR as the neutral check `globalhost/merge-decision` and never merges; `acting` lets it merge only at an effective L3; `off` skips it. Optional: an earlier `google-github-actions/auth` step (repo variable `GLOBALHOST_MERGE_POLICY_WIF_PROVIDER`) so it can read the PR's review ledger; without it every decision escalates.

Each run sweeps the open PRs labelled `factory:ship` (at most 10, the event's PR first), then, unless `merge-policy` is `off`, decides the open factory PRs (at most 10, at most 3 final diffs, nothing new after 4 minutes; its errors are recorded on the PR and never fail the job). For each, it reads the PR, its `factory:ship` events, GitHub's push record for the head (the repository activity API), the factory issue and its events, and the head's check runs, statuses and branch rules. When the label came through an App, it also reads the owner's attestation comments and the bot's newest review. Then it posts `globalhost/merge-policy` and merges, waits, updates the branch, or refuses (ARCHITECTURE §2.7). The policy is `evaluateMergePolicy` in core (`ship.ts`), and attestations are checked in `ship-attestation.ts` with Node's crypto (ES256, EdDSA, RS256 public keys as JWKs). Logs and posted text are fixed text, codes, numbers and SHAs. The job fails only when a PR's handling errors.

**Guardrails** (P2-03, ADR-0028, shadow mode): `globalhost dispatch guardrails` in the installed `globalhost-guardrails.yml` (`step: guardrails`). Env and inputs:
- `GITHUB_TOKEN`: the job's own, with contents, pull requests and issues read and checks write.
- The action's `owner-ids` and `factory-app-slug`, written in the workflow file; optional `merge-app-slug` (default `globalhost-merge`). An owner ID counts only if factory.yaml on the default branch lists it too.
- From the runner: `GITHUB_REPOSITORY`, `GITHUB_EVENT_PATH` (the PR, or `inputs.pr` for a manual run).

For an open same-repo `factory/issue-<n>` PR against the default branch it posts `globalhost/guardrails` in progress on the head, reads GitHub's push record for the head, the PR's label events and both Apps' bot IDs, re-reads the PR (a moved head fails this run's check), and bundles the default branch and the head into a bare repo (`createReviewBundle`). The engine runs in `globalhost dispatch guardrails-eval` (`guardrails-eval.ts`), a child with a 1 GB heap, a 5-minute SIGKILL and only `PATH` and `HOME` in its environment: JSON in on stdin, JSON out on stdout. The step validates the answer (`parseEvalResult`), recomputes every approval from its own label evidence (the child's are ignored; the child's owner IDs are intersected with the workflow file's) and the verdict, and completes the check (`renderGuardrailCheck`); a crash, a timeout, too much output or a malformed answer completes it as a failure. Other PRs are skipped without a check. The job fails only on a harness error, after completing the check as a failure.

**Failures** of the dispatcher itself (sign-in, API or harness errors) are reported on the issue or PR with a link to the Actions run, and the issue is labeled `factory:failed`; the error text stays in the run log.

**Push notifications** (ADR-0031, `notify.ts`): off unless the repo variable `GLOBALHOST_NOTIFY_URL` is set (a plain https origin, `https://mcp.globalhost.ai`); the installed workflows pass it through. When set, after the step has written to GitHub, it POSTs `{ v: 1, kind, number, verdict? }` to `<url>/notify` with a fresh GitHub OIDC token (audience `globalhost-notify`, so the job needs `id-token: write`):

| Step | Kind |
|---|---|
| run, after publishing | `plan_ready` (issue), `blocked`, `pr_opened` or `pr_updated` (steering), `run_failed` (failed or rejected by the path policy) |
| run, factory error | `run_failed`, after the failure comment |
| review, after posting | `review_posted` with the verdict |
| observe | `deployed` or `deploy_failed` per merged PR (at most 3); nothing while pending or unverified. Not yet for `gce-vm-pull` releases, whose `observe` job has no `id-token` |

Refusals (paused, budget, busy slot) send nothing: they answer the owner's own action. A kind whose `factory.yaml` `notifications` tier is `none` isn't sent. Never text: the Worker writes the words. A notification never fails a step: an error is one log line with the HTTP status or the error's name, and nothing is retried.

**Refusals** are posted as a comment, and nothing runs. They happen when:
- the factory is paused;
- today's per-repo spend plus `perRunUsd` would exceed `dailyUsd`;
- `factory/issue-<n>` already exists, which is the branch claim: steer the existing PR instead;
- all `maxConcurrentBuilders` slots are busy.

## Review control state (P2-01)

`ControlPlane` also holds the reviewer's state in `gs://globalhost-control/reviews/<owner>/<name>/` (repo lowercased; repo, PR number, SHA and run ID are validated before they go into an object name; the SHA must be 40-hex, so a SHA-256 repository fails closed):

- **`pr-<n>/<sha>.claim.json`:** one live review attempt per head SHA. `reviewClaim(head, runId, { perRunMinutes, rereview })` creates it (create-only). An uncompleted claim older than `minReviewStaleMinutes(perRunMinutes)` (= `perRunMinutes` + 30) is a crashed run and is taken over by compare-and-swap. The claim stores the `perRunMinutes` it was taken with, and staleness is judged by that, so lowering the limit mid-run can't cut a live claim short (claims without it use the current value). A completed claim is replaced only with `rereview` (an owner's `factory:review`), as the next `attempt`; a re-review never displaces an in-flight one. A corrupt claim is never taken over (`reason: "corrupt"`).
- **`pr-<n>.json`:** the PR's review ledger and shadow index (`ReviewLedgerSchema` in core): settled spend, open reservations, and one `ShadowEntry` per run (runs past 200 drop off, their cost kept in `truncatedSpendUsd`). A corrupt ledger counts as over budget and is never overwritten.
- **Daily spend:** reviews share `spend/<day>/<repo>.json` with builders. Open review reservations sit there too, and `spentTodayUsd` counts them.

**Contract for the review step** (also at the top of the review section in `src/gcp.ts`):

1. `reviewClaim`. If it isn't claimed, don't run and don't reserve, so a duplicate trigger costs nothing.
2. `reserveReview(head, runId, { perRun, perPr, dailyUsd })` before anything runs. It holds `reviewPerRunUsd` on the PR ledger and then on the day's spend record. If either is refused, don't run; record a budget-exhausted review, which escalates.
3. Archive under `reviewArchivePrefix(head, runId)` in `globalhost-runs` (`<repo>/reviews/pr-<n>/<sha>/<runId>/`), per attempt.
4. `recordReviewRun` **always** once claimed, with the actual cost (0 if nothing ran, the per-run cap if a session may exist and its cost is unknown). It settles the reservation on the reservation's day, then the ledger, and it is idempotent per run ID.
5. `completeReviewClaim(head, runId)`, only after archiving. Post the GitHub review only if it returned true.

## Review steps (P2-01, shadow mode)

`globalhost dispatch review-gate` and `globalhost dispatch review` are the steps of the installed review workflow, `templates/.github/workflows/globalhost-review.yml`, run through `packages/action` (`step: review-gate` / `step: review`). Why it has its own environment and identities: ADR-0018. `src/review.ts`:

```
workflow_run (globalhost-ci completed) / pull_request_target labeled factory:review
  └─ review-gate  (read-only GITHUB_TOKEN)  decideReview → review | unlabel | ignore, pr, timeout (= limits.perRunMinutes)
  └─ unlabel      (GITHUB_TOKEN pull-requests: write; no environment)  remove the refused factory:review
  └─ review       (environment globalhost-review)
       decideReview again with its own reads → validate the step's environment → kill switch → mint the review App token → claim → reserve
       bundle base + PR head once (read-only token) → diff, commits, paths, patch-id
       CI summary (jobs, steps, log tails; capped) + CI `smoke` artifact screenshots (zip parsed in memory)
       scanDiff over diff, commits, paths and the CI summary → startReview (budget reviewPerRunUsd)
       ReviewRecord via overallVerdict → archive create-only → settle → complete claim → post (same token, re-minted if 50+ min old)
```

- **Who triggers it.** A same-repo PR from `factory/issue-<n>` into the default branch, opened by `<GLOBALHOST_APP_SLUG>[bot]` (type Bot), open, with its head equal to the CI run's head; the CI run must be `globalhost-ci` (`.github/workflows/globalhost-ci.yml`) for a `pull_request` event, and its actor and triggering actor the bot or an owner. `factory:review` counts only when an owner applies it; it re-reviews the current head if CI succeeded on it, and is removed once acted on (also when refused). Only that path re-reviews a SHA. Reviews don't take a builder slot.
- **Inputs are untrusted and capped before scanning.** The CI summary is at most 18 000 characters (job list ≤ 5 000, an equal share of the rest per job's log tail, logs read at most 64 KB from the end), with timestamps, control characters and ANSI escapes removed and secrets masked. Screenshots are PNGs under `screenshots/` in the CI run's `smoke` artifact: at most 20, 10 MB each, 50 MB zipped; `readZip` refuses symlinks, special files, traversal, duplicates, zip64, encryption and size lies, and nothing from the zip is written except the chosen PNGs, under harness names in a realpath'd directory. Entry names are passed as untrusted labels. Downloads time out after 60 s per request and body, and the CI logs (fetched 4 at a time) and the artifact share one 3-minute deadline, past which the review goes ahead with what was read (`inputsDeadlineReached` in `inputs.json`). The issue's comments are never passed. The spec beyond the issue (ADR-0027) is the approved plan (the bot's latest planner comment on the issue, fenced and scanned) and the owner's steering comments on the PR (owner ID, type `User`, not `>`-quoted, no `[no-factory]`; fenced, not scanned). `inputs.json` `spec` lists their comment IDs.
- **Smoke artifact contract (for PR 5 and each profile's CI).** Only entries whose path starts with `screenshots/` are read. `actions/upload-artifact` strips the least common ancestor of its `path`s, so the artifact must be uploaded from a parent directory with the screenshots in a `screenshots/` subdirectory, alongside at least one other path (as numu-know's CI does: `playwright-report`, `test-results`, `screenshots`). Uploading `screenshots/` alone would flatten its entries to the root, and the review would see no screenshots.
- **Harness checks.** The scan covers the diff, commit messages and paths, plus the CI summary, the PR title and body, and the screenshot labels. A finding whose `file` isn't in the diff has its file and line cleared (the original is in `inputs.json`). Any scan hit escalates. Verdicts come only from `overallVerdict` over the validated output.
- **Timeouts.** The job's deadline is `GLOBALHOST_JOB_STARTED_AT` (epoch seconds, recorded by the job's first step and passed to this one; without it, 5 min before this step) plus `GLOBALHOST_JOB_TIMEOUT_MINUTES` (≤ `limits.perRunMinutes`). startReview gets `deadlineEpochMs` = that deadline less 2 min for archiving, settling and posting. The runner cuts the turn at `deadlineEpochMs` less its 3-minute settle margin, however long the clone, agent sync and uploads took, and keeps the interrupt and settle waits inside it.
- **Cost when it fails.** A failure before a session could exist (`ReviewNotStartedError`, or anything before startReview) settles at $0. A `ReviewRunError` settles at its cost. Any other startReview failure settles at `reviewPerRunUsd`, since a session may exist with an unknown cost.
- **Posting.** One review per head SHA, event `COMMENT` on that commit, found again by the first-line marker `<!-- globalhost:review {"sha","run"} -->` on the bot's own reviews and updated in place. Reviewer text is shown only in code spans and fenced blocks it can't close, with control and bidi characters stripped and HTML comment delimiters broken, so it can't mention, link, close issues, inject HTML or forge a marker. An escalation adds `needs:owner-approval`; the reasons are fixed text. The token is minted by `reviewInstallationToken` with `REVIEW_PERMISSIONS` (issues and pull requests write, metadata read; no contents), through its own seam (`reviewToken`), never the publisher's `appToken`. A PR with more than 3 000 reviews is refused rather than risk a duplicate post.

Step environment: `GITHUB_*`, `RUNNER_TEMP`, `GLOBALHOST_APP_ID`, `GLOBALHOST_APP_SLUG`, `GLOBALHOST_TOKEN_BROKER_URL` (optional, "App tokens" below), `GLOBALHOST_JOB_TIMEOUT_MINUTES`, `GLOBALHOST_JOB_STARTED_AT`, the job's OIDC request variables, and the Anthropic federation variables of the review's own rule (`ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_SERVICE_ACCOUNT_ID` come from the repo variables `ANTHROPIC_REVIEW_FEDERATION_RULE_ID` and `ANTHROPIC_REVIEW_SERVICE_ACCOUNT_ID`). `review` checks all of them before it claims, so a misconfigured repo fails without stranding a claim for `perRunMinutes` + 30. `review-gate` needs only `GITHUB_*`, `GITHUB_TOKEN` and `GLOBALHOST_APP_SLUG`, and outputs `action` (`ignore | review | unlabel`), `pr` and `timeout`.

**Workflow** (`globalhost-review.yml`). The `gate` job has a read-only `GITHUB_TOKEN` (contents, pull requests, actions) and no environment. The `unlabel` job runs only for `unlabel` (an owner's `factory:review` that's refused by the gate, e.g. because CI hasn't succeeded on the head; a label the review step can't act on, such as one for a SHA whose review is in flight, is removed by that step). Its token can only write pull requests, it has no environment and no concurrency group, and it only removes the label with `gh api`, so it can't displace a review waiting in the PR's group. The `review` job runs only for `review`, in the environment `globalhost-review`, with `timeout-minutes` set to the gate's `timeout`. Its token is read-only (contents, issues for the spec issue, pull requests, actions) plus `id-token: write`, it uses GCP WIF as `sa:globalhost-gh-review`, and it runs with `concurrency: globalhost-review-pr-<n>`, `cancel-in-progress: false`. GitHub keeps only the newest waiting run per group, so an owner's `factory:review` that was replaced while waiting stays on the PR: remove it and apply it again.

A run that crashes never settles, so its hold stays counted at the full per-run cap. `releaseStaleReservation` clears one, for the owner or `cleanup.yml` only: the dispatcher and the review step never call it. See below.

## Metrics and the budget watcher (P1-13, ADR-0020)

`globalhost metrics` is the factory repo's nightly job, not a product-repo step. `metrics.ts` is pure: it parses `run.json` files and spend records and aggregates them. `metrics-step.ts` does the I/O: it reads both buckets and GitHub, writes `metrics/<day>.json` and edits the rolling issue. The job exits 1 when the watcher has a finding, after publishing.

The output is public. Only numbers, enums and slug-checked repo names are taken from a record, and any repo not confirmed public is `other`. Errors logged carry fixed text and a status, never an object name. To find a record the watcher flagged, read `gs://globalhost-control/metrics/<day>.problems.json`, which lists object names and stays in the private bucket.

The drift check compares two records of the same run, so a session killed or throwing mid-run, which writes neither, doesn't show there. It leaves the hold `dispatch.ts` takes before the session, which the watcher reports. ADR-0020 lists this and the check's other limits.

Env: `GITHUB_TOKEN`, `GITHUB_REPOSITORY`. `METRICS_DRY_RUN=1` writes nothing and prints the report, so the owner can run it locally with `gcloud` signed in.

## Cleanup (P1-13 slice 2, ADR-0020)

`globalhost cleanup` is the factory repo's `cleanup.yml`, which runs before `nightly.yml`. `cleanup.ts` is the pure policy, with the adversarial tests; `cleanup-step.ts` does the I/O: it reads everything into a plan, checks the plan against the cap, and only then writes.

It removes preview tags and authorized domains (a PR's owner host and its guest host `<product>-<part>-pr-<n>-share.globalhost.ai`, ADR-0026 §8, one change between them) whose PR GitHub says closed over an hour ago, deletes a PR's claims a week after closing, and its ledger only if that's empty (one with a review in it stays until P2-01c sets its retention), releases review reservations over 24 hours old on closed PRs, and releases dispatch holds over 48 hours old. Any GitHub answer but a clean one keeps the thing and reports it. Over 20 changes, it changes nothing and exits 1. When the factory is paused, it only dry-runs.

The output is public: PR numbers, amounts and fixed text, in the log and the job summary. A release also goes under `released` on its day's spend record, which the metrics issue reports.

**Private repos' Managed Agents sessions (ADR-0022 §4).** A session holds the repo's source text in the shared workspace, so the sweep lists every session (archived ones too) and deletes those whose `globalhost_repo` metadata names a repo GitHub doesn't confirm as public right now. A private repo, a 404, an error or an odd answer all count as private. It deletes only a session that isn't running and has been unchanged for 24 hours (reviewer, assessor: never resumed, and their records are archived as the run ends) or 7 days (planner, builder or an unknown role, which an owner can resume by replying or steering). Each session is re-read just before deletion, so one resumed since the listing is kept. A session without the factory's metadata isn't the factory's and is left alone. A failed listing or deletion, a session that can't be read, or more than 5000 sessions fails the job; the session is still listed, so the next night tries again. Deletions have their own cap, 200 a night, oldest first; the rest are reported as kept ("over session cap") and wait for the next night. They don't count toward the shared 20-change cap, so a backlog never turns the rest of the cleanup into a dry run, and the shared cap being exceeded doesn't stop them. A GitHub error on a public repo's lookup makes its sessions deletable too: fail-closed by design. The output is counts only, never a repo or session ID. On a private repo, steering a builder PR more than 7 days after its last turn finds no session and fails as a factory error; re-applying `factory:build` (after deleting the branch) starts fresh.

Env: `GITHUB_TOKEN`, and `CLEANUP_APPLY`, which must be exactly `true` for any write. For the session sweep, the cleanup's own Anthropic federation rule (ADR-0014): `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID`, which `cleanup.yml` maps from `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_CLEANUP_FEDERATION_RULE_ID`, `ANTHROPIC_CLEANUP_SERVICE_ACCOUNT_ID` and `ANTHROPIC_RUNNERS_WORKSPACE_ID`. The three cleanup-specific variables decide: with none of them set, the job reports "not swept"; a run with `CLEANUP_APPLY=true` also carries a warning annotation (not a failure, so the nightly isn't red before any private repo exists; P25-05 requires the sweep before `related`'s first run). With only some of them set, every run fails. `CLEANUP_DRY_RUN=1` and a paused factory override it. A dry run needs no token for public repos, so the owner can run one locally with `gcloud` signed in, from the repo root: `CLEANUP_DRY_RUN=1 pnpm globalhost cleanup`.

## Product-repo setup

`globalhost install` will automate this (P1-09). Until then, set it up by hand, once per repo:

1. **Factory side:** make sure the factory infra is applied (P1-04) with the repo in `dispatchRepos`, and that the `globalhost-ai` App is created and installed on the repo (P1-05).
2. **Anthropic Console:** nothing to add. The dispatcher's and the reviewer's federation rules each cover every repo of the owner (ADR-0014), so reuse the existing rule and service-account IDs as repo variables. They're kept outside this public repo.
3. **In the product repo:**
   - Create an environment `globalhost` whose deployment branches are limited to the default branch.
   - Add these repo variables. They're identifiers, not secrets:

     | Variable | Value |
     |---|---|
     | `GLOBALHOST_WIF_PROVIDER` | stack output `workloadIdentityProvider` |
     | `GLOBALHOST_DISPATCH_SA` | `globalhost-gh-dispatch@globalhost-factory.iam.gserviceaccount.com`; leave unset once the factory uses per-repository principals (`infra/factory/README.md`, same for `GLOBALHOST_REVIEW_SA`) |
     | `GLOBALHOST_APP_ID`, `GLOBALHOST_APP_SLUG` | printed by `infra/github-app` |
     | `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID` | the existing dispatcher rule's (step 2) |
     | `GLOBALHOST_TOKEN_BROKER_URL` | optional until the broker is deployed: stack output `tokenBrokerUrl` (see "App tokens" below) |

   - For release observation, add `GLOBALHOST_RELEASE_WIF_PROVIDER` and `GLOBALHOST_RELEASE_SA` (the read-only Cloud Build identity) and commit `.github/workflows/globalhost-release.yml` too.
   - For reviews (P2-01, shadow; ADR-0018):
     - add the repo to `reviewRepos` in `infra/factory` (GitHub's canonical `owner/name` casing) and apply;
     - create an environment `globalhost-review` whose deployment branches are limited to the default branch, with **no** required reviewers, **no** wait timer and **no** environment secrets. Everything it needs is a repo variable or comes from WIF. A reviewer or wait timer would hold the job past its claim window;
     - add the variables `GLOBALHOST_REVIEW_WIF_PROVIDER` and `GLOBALHOST_REVIEW_SA` (stack outputs `reviewWorkloadIdentityProvider` and `reviewServiceAccount`), plus `ANTHROPIC_REVIEW_FEDERATION_RULE_ID` and `ANTHROPIC_REVIEW_SERVICE_ACCOUNT_ID` (the existing review rule's IDs; no Console setup);
     - create the labels `factory:review` and `factory:fix-review` (ADR-0027; the latter also needs `pull_request_target` in the dispatcher federation rule's `event_name` CEL and the broker allowlist applied);
     - make sure CI uploads the `smoke` artifact as described above;
     - commit `.github/workflows/globalhost-review.yml`.

     The App's permissions already cover `REVIEW_PERMISSIONS`.
   - Commit `factory.yaml` and `.github/workflows/globalhost.yml`. In the workflow, the placeholder SHA is replaced with a `globalhost` commit on `main`.

   - For acceptance-tests-first (P2-02, ADR-0029), on a repo with a test command: commit `.github/workflows/globalhost-tests-first.yml` with its toolchain steps edited to match the product's CI. No variables, environment or labels. Don't add `globalhost/tests-first` to the ruleset's required checks or to the ship action's `ci-checks`: it reports and doesn't block.

   - For the ship action (P2-04, ADR-0025), once the owner has created the `globalhost-merge` App and the broker lists the repo's `merge` job (`infra/factory/README.md`, "Merge App"):
     - create an environment `globalhost-merge` whose deployment branches are limited to the default branch, with no required reviewers, no wait timer and no secrets;
     - create the label `factory:ship`;
     - commit `.github/workflows/globalhost-ship.yml`, with the owner IDs, the factory App's slug, the factory CI's check names (`ci-checks`) and the ship passkey's public key (`owner-passkeys`, from `https://ship.globalhost.ai/register`) filled in, and `passkey-rp-id: ship.globalhost.ai`. Leave `require-attestation: "true"` unless `globalhost-owner` isn't installed on the repo;
     - make the factory CI checks required in the ruleset (from GitHub Actions), then add `globalhost/merge-policy` from the `globalhost-merge` App, keeping the owner as the only bypass actor. Do this last: the check exists only once a ship has run.
     - Known limitation: a check that isn't from `globalhost-ci` and finishes last doesn't re-run the ship; re-apply `factory:ship` or run the workflow by hand.
   - For the guardrails check (P2-03, ADR-0028, shadow mode): create the labels the profiles' guardrails use (`approved:deps`, `approved:visual`, `approved:worker-config`, `approved:load-bearing`), and commit `.github/workflows/globalhost-guardrails.yml` with the owner IDs and the factory App's slug filled in. Don't add `globalhost/guardrails` to the ruleset: it's posted with the job's `GITHUB_TOKEN`, which any workflow with `checks: write` could imitate (ADR-0028 §2).

## App tokens (ADR-0022 §2)

The dispatcher (`run`) and the reviewer (`review`) each write to GitHub with an App installation token. Where it comes from depends on the repo variable `GLOBALHOST_TOKEN_BROKER_URL`, which both installed workflows pass to their step:

- **Set** (the target): the step asks the token broker (`packages/token-broker`) with its own GitHub OIDC token, audience `globalhost-token-broker`, and the job name (`dispatch` or `review`). The broker picks the repository from the token and the permissions from its allowlist. The step accepts the token only if it is for this repository (`GITHUB_REPOSITORY_ID`), for this job, and no wider than `PUBLISH_PERMISSIONS` or `REVIEW_PERMISSIONS`. It never reads `github-app-key`.
- **Unset or empty** (until the owner has deployed and verified the broker): the step reads `github-app-key` from Secret Manager and mints the token itself, as before.

A repo installed before this change needs its workflows re-rendered (they gain the `GLOBALHOST_TOKEN_BROKER_URL` line) before the variable has any effect. The owner rollout is in `infra/factory/README.md` ("Token broker").
