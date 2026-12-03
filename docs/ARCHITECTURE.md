# globalhost — Architecture

> Status: draft for approval (2026-10-27). Decisions referenced as ADR-NNNN live in `docs/decisions/`.

globalhost is a personal software factory. AI agents plan, build, preview, and maintain software; the owner (one human, GitHub `anlinguist`) supplies direction, taste, and approval. **GitHub is the control plane**: everything the factory does is a GitHub operation, and everything the owner does can be done in GitHub directly.

## 1. Principles

1. **GitHub is the source of truth.** Issues = queue, labels = state, comments = steering, PRs = output. The factory keeps no state that can't be rebuilt from GitHub + Pulumi state + run artifacts.
2. **Merging is the only path to prod.** No agent identity can deploy to prod. Prod credentials are bound (via Workload Identity Federation conditions) to a release workflow running on the default branch.
3. **Builder ≠ grader.** The run that writes code never approves it. Reviewer runs are fresh, with a clean checkout of the exact head SHA and read-only credentials. At L3 a deterministic merge policy, not an agent, decides merges from their verdicts (ADR-0015).
4. **Agents hold no write credentials.** The agent process gets an Anthropic key and a read-only checkout. A *trusted harness* (code we wrote, not influenced by model output) turns the agent's output into a branch + PR after policy checks.
5. **Profiles, not special cases.** The core knows about parts, profiles, adapters, and autonomy levels — never about Next.js, manifests, or OpenAPI.
6. **Rigid kernel, fluid stack** (ADR-0010). The factory enforces only the loop, trust, credentials, budgets and audit. Stack choices belong to each product and can change at any time; vendors plug in as integrations (MCP + IaC + scoped secrets). Agents act freely in dev; prod changes need a merge or an owner-approved `ops:` request. The end-to-end flow is in `docs/SDLC.md`.
7. **Cheap by default.** Target: ≤ $25/mo GCP, Anthropic spend within the Max plan's monthly API credit (ADR-0004), free GitHub (ADR-0006), free Cloudflare.

## 2. Components

```
                         ┌────────────────────────────────────────────────────┐
  Owner (phone/laptop)   │ GitHub (control plane)                             │
  ─ GitHub UI/mobile ───▶│  product repos: issues, labels, PRs, comments       │
  ─ Factory PWA (P3) ───▶│  .github/workflows/globalhost.yml  (installed)     │
  ─ Claude apps ──MCP──▶ │  GitHub App "globalhost-ai" (bot identity)         │
    (mcp.globalhost.ai,  │  GitHub App "globalhost-owner" (acts as the owner, │
     ADR-0021) ─────────▶│   user-to-server; MCP server only)                 │
                         │  GitHub App "globalhost-merge" (ship action only:  │
                         │   merge-policy check + merge, ADR-0025)            │
                         └──────────────┬─────────────────────────────────────┘
                                        │ issues/labeled, issue_comment, PR events
                                        ▼
                         ┌────────────────────────────────────────────────────┐
                         │ Dispatcher (GitHub Actions job in product repo)    │
                         │  • trust gate: sender.id ∈ owners, label allowlist │
                         │  • kill switch / budget check                      │
                         │  • WIF → GCP as sa:gh-dispatch (control, runs);    │
                         │    GitHub OIDC → Anthropic (ADR-0014) and → token  │
                         │    broker for the App token (ADR-0022)             │
                         │  • create Managed Agents session, wait             │
                         │  • Publisher: validate bundle → push factory/* →   │
                         │    open/update PR (App token)                      │
                         └───────┬──────────────────────────────┬─────────────┘
                                 ▼                              ▼
  Claude Managed Agents  ┌──────────────────────────┐  GCP project globalhost-factory
  (ADR-0011)             │ one session per run      │  ┌──────────────────────────────┐
                         │  sandbox, limited egress │  │ gs://globalhost-control      │
                         │  roles: planner | builder│  │ gs://globalhost-runs (30 d)  │
                         │   | reviewer | ...       │  │ secrets github-app-key,      │
                         │                          │  │  github-merge-app-key        │
                         │  output: bundle +        │  │ token broker (Cloud Run)     │
                         │                          │  │ budget → Pub/Sub → pause fn  │
                         │  run.json (Files API)    │  │ WIF pool github              │
                         └──────────────────────────┘  └──────────────────────────────┘
  Fallback, not built: Cloud Run Job runner with sa:runner (§2.4).
  CI (GitHub Actions, per profile): typecheck/lint/test, profile verify, guardrails
  Preview (per profile): Cloud Run tagged revision in <product>-dev project
        └─ Cloudflare Worker router + Access on *.globalhost.ai (ADR-0007)
  Release (per profile, deploy adapter): runs on push to main with sa:<product>-release
  Watchers (scheduled Actions in globalhost repo): store review status, orphan cleanup, budgets
```

### 2.1 The factory repo (`anlinguist/globalhost`)

pnpm + Turborepo monorepo:

| Path | Contents |
|---|---|
| `packages/core` | `factory.yaml` parser + schema (zod) + validator against an injected profile/adapter registry, label state machine, trust policy, path policy, budget accounting, review output/record schemas + `overallVerdict` + reviewer-text diff scan (ADR-0015), Profile/DeployAdapter interfaces |
| `packages/cli` | `globalhost` CLI: `assess`, `install`, `validate`, `run` (local), `pause`/`resume`, `budget`, `preview`, `cleanup` |
| `packages/runner` | Harness + container image for Cloud Run Jobs |
| `packages/dispatch` | Dispatcher + publisher behind the installed `globalhost.yml` workflow |
| `packages/assess` | Onboarding assessment: deterministic checks (GitHub, git, gitleaks, gcloud), readiness score, proposed `factory.yaml`, onboarding issue body |
| `packages/roles` | Role prompts + tool policies (planner, builder, reviewer, triager, …) |
| `packages/profiles/*` | `web-app`, `chrome-extension`, `service` (see PROFILES.md); `toolchains` is shared tool-version detection for profiles, not a profile |
| `packages/adapters/*` | Deploy adapters (`cloud-run`, `cloud-build-trigger`, `gce-vm-pull`, `chrome-web-store`, …) |
| `packages/sanitize` | Untrusted-input sanitizer (vendored from gp-foundry, MIT; ADR-0001) |
| `packages/token-broker` | Cloud Run service `globalhost-token-broker` (ADR-0022 §2): verifies a job's GitHub OIDC token and mints that one repository's App installation token with the job's permissions; the only reader of the App key once the owner flips the flag |
| `packages/mcp` | Remote MCP server Worker at `mcp.globalhost.ai` (ADR-0021, §2.8): OAuth 2.1 for pre-registered clients, passkey consent, read tools as the owner |
| `ship-page/` | Static ship confirmation page at `ship.globalhost.ai` (ADR-0025 §4), published to GitHub Pages from `main` by `.github/workflows/ship-page.yml`: registers the ship passkey and signs a challenge it computes from the repo, PR and head SHA it shows |
| `skills/` | Shared Claude skills mounted into runs |
| `templates/` | Files rendered into product repos by `install` (workflows, CLAUDE.md, labels, Renovate) |
| `infra/` | Pulumi program for the factory itself + reusable Pulumi components (`@globalhost/pulumi-*`) |
| `projects/` | Multi-repo project manifests (ONBOARDING.md §6) |
| `evals/` | Evals. `evals/reviewer` (P2-01b): a seeded-defect corpus of frozen fixture repos and PRs, and the harness behind `globalhost eval reviewer`, which runs the real reviewer through Managed Agents only when the owner passes a cost cap, under its own agent name `globalhost-reviewer-eval`; CI runs only its unit tests on recorded outcomes. Builder evals come in Phase 6 |

### 2.2 Product repos

Each declares `factory.yaml` (contract in FACTORY-YAML.md; example in ONBOARDING.md §4). New products use the template (pnpm workspaces + Turborepo, `apps/*`, `packages/*`, `infra/`). Adopted repos keep their structure; `factory.yaml` maps parts to paths.

### 2.3 Dispatcher + Publisher (GitHub Actions, installed per repo)

A single small workflow `.github/workflows/globalhost.yml` rendered by `globalhost install`. It contains no logic beyond invoking pinned steps; logic lives in the runner image and in a pinned composite action from the factory repo (or vendored copy for repos that can't reach it — see ADR-0006).

Responsibilities:
1. **Trust gate.** Proceed only if `github.event.sender.id ∈ factory.yaml:owners[].id` (immutable user IDs; logins can be renamed and re-registered, ADR-0013), with `factory.yaml` read from the default branch, *and* the event is an allowlisted label (on a `factory/*` PR, only `factory:fix-review`, ADR-0027) or an owner comment on a `factory/*` PR. Never interpolate `${{ github.event.* }}` text into shell (zizmor/actionlint enforced in CI).
2. **Kill switch + budget.** Read `paused` from `gs://globalhost-control/state.json` and the repo's spend so far today from `gs://globalhost-control/spend/<UTC day>/<owner>__<name>.json`. Abort with a comment if paused or over budget.
3. **Concurrency.** `concurrency: globalhost-${repo}-${issue}`; plus a per-repo builder cap via a GCS lock object (generation-match precondition = compare-and-swap).
4. **Execute** the run: create a Managed Agents session with `{repo, ref, issue|pr, role, runId}` (Anthropic auth with the job's own GitHub OIDC token, ADR-0014) and wait; archive outputs to `gs://globalhost-runs/` as `sa:gh-dispatch`. With the unbuilt Cloud Run fallback, this step would execute the runner job instead.
5. **Publish** (trusted): download `bundle` + `run.json`, apply **path policy** (e.g. `.github/**` and `factory.yaml` are immutable to agents; a file named like a harness record (`review.json`, `run.json`, `output.raw.json`, `inputs.json`) at any depth, in any case, is always refused; profile guardrail paths add labels), push to `factory/issue-<n>` (never force, never the default branch), open/update a draft PR from the template, set labels, post the run report (cost, duration, tests written, files touched).

Phase 2+ may move steps 4–5 into a Cloud Run "publisher" job to save Actions minutes on private repos (public repos have unlimited minutes).

**Reviewer (P2-01, shadow mode; ADR-0018).** A second installed workflow, `.github/workflows/globalhost-review.yml`, runs on `workflow_run` of `globalhost-ci` (completed) and on an owner's `factory:review` label (`pull_request_target`), always from the default branch and without checking out PR code. Its gate job (read-only `GITHUB_TOKEN`, no environment) runs `globalhost dispatch review-gate`: a same-repo `factory/issue-<n>` PR the App opened, CI green on its current head. Its review job runs in the separate environment `globalhost-review` as `sa:globalhost-gh-review`, with its own Anthropic federation rule. It runs `globalhost dispatch review`: claim the head SHA, reserve the review budget, read the diff, the CI summary and the `smoke` screenshots, scan them, run the reviewer, then archive, settle and post a `COMMENT` review with a review-scoped App token. An escalation adds `needs:owner-approval`. When the gate refuses an owner's `factory:review`, a separate `unlabel` job (pull-requests write, no environment) removes it. Besides the issue, the reviewer gets the approved plan and the owner's steering comments on the PR as spec, each fenced (ADR-0027). Details: `packages/dispatch/README.md`.

**Fix round (ADR-0027).** An owner's `factory:fix-review` on a factory PR runs `globalhost.yml` (`pull_request_target: labeled`). The dispatch job checks the label's history, finds the bot's posted review of the PR's current head, reads that run's record from `globalhost-runs`, and resumes the builder session for one round with each finding's structured fields only (`id`, `area`, `category`, `code`, `severity`, `file`, `line`; never the reviewer's title, detail or summary). Pause, budget, builder slot and session checks are the same as for steering. The label is removed however the job ends, once the job starts. A queued job GitHub cancels before it starts (a newer owner event on the same PR pushes it out of the job's concurrency group) never runs, so its label stays on with no comment: a `factory:fix-review` left on a PR wasn't acted on; remove and re-apply it.

### 2.4 Runner

> **Primary host: Claude Managed Agents** (ADR-0011, accepted after spike P1-00): hosted sandbox with Node/pnpm/Chromium, server-side per-session budget, `limited` egress, vault secrets substituted at egress, resumable sessions, funded by the Max credit. Same contract as below: read-only inputs in, bundle + `run.json` out, trusted publisher pushes. The Cloud Run Job described below is the fallback host behind the same `RunnerHost` interface.

> **Toolchain (P2-01).** The sandbox's own tool versions (ADR-0011: Node 22) can differ from the product's. Trusted code resolves the versions the product's CI runs from the run's base commit (for reviews, the base branch tip, which the PR's merge-ref CI runs on; never a PR head) through the parts' profiles (PROFILES.md §1), and the task message tells the builder or reviewer to check them and install a matching version from the package registry if needed. The agent reports what it used in `report.json` `toolchain`; the harness records `run.json` `toolchain` and flags a mismatch as a problem (no escalation). The environment itself isn't pinned per product: Managed Agents environments take package lists, not runtime versions, and are shared per profile. **Accepted supply-chain dependency:** the Node install hint uses the third-party `node` npm package (one maintainer; a preinstall script fetches the platform binary package via `node-bin-setup`, pinned exactly in the hint). It runs only in the sandbox, which holds no credentials; longer term, pin versions through environment packages instead.

#### Fallback: Cloud Run Job

Container: Node 24, pnpm, git, `gh` (unused by agent), pinned `@anthropic-ai/claude-code` + `@anthropic-ai/claude-agent-sdk`, Playwright (separate image tag for profiles that need browsers), Entire CLI for session capture (ADR-0009).

Harness steps:
1. Fetch inputs: issue/PR content via GitHub API using a **read-only** App installation token passed by the dispatcher (contents:read, issues:read, pull_requests:read), scoped to one repo, expiring in ≤1h.
2. Clone at the given ref with no credentials persisted (`.git/config` has no token).
3. Build the prompt: role instructions + profile skill + product memory (`docs/product/*`) + **trust-tagged** inputs (§4).
4. Run the agent with: per-role tool allowlist, `disallowedTools` for `git push`, network allowlist (Anthropic, package registries) via Claude Code sandbox settings, `maxTurns`, wall-clock timeout (job task timeout), and a **per-run dollar cap** enforced by the harness from streaming usage (abort on exceed).
5. Run the profile's local checks (fast subset of verify) and record results.
6. Emit `bundle` (git bundle of new commits on top of base SHA), `run.json` (role, model, tokens, $ cost, duration, tests added, summary, questions for owner), and the Entire checkpoint export to `gs://globalhost-runs/<repo>/<runId>/`.

The runner SA reads no secrets: it authenticates to Anthropic with its own Google identity token through WIF (ADR-0014), and it can write to its run prefix. It has **no** GitHub write token, no deploy rights, no access to any product project.

> Residual risk: Cloud Run exposes the runner SA token on the metadata server to any process in the container, including the agent. This is why the runner SA is near-powerless; the most valuable thing in reach is minting ~10-minute Anthropic tokens while the job runs, capped by the Console workspace spend limit (ADR-0004, ADR-0014).

### 2.5 Roles

| Role | Trigger | Output | Writes code? |
|---|---|---|---|
| planner | label `factory:plan` (or new owner issue at L2+) | plan comment: approach, acceptance-test list, risks, wireframe options (UI), estimated cost | no |
| builder | label `factory:build`; owner comment on `factory/*` PR; owner's `factory:fix-review` on one (ADR-0027) | bundle → branch + PR | yes |
| reviewer (P2; ADR-0015, ADR-0018) | `globalhost-ci` green on a factory PR's head; an owner's `factory:review` | function, security and performance verdicts (harness-validated, archived in GCS) + a GitHub review | no |
| triager (P5) | scanner finding / Sentry issue | label + classification comment | no |
| fixer (P4) | `factory:autofix` (from triage/Sentry) | draft PR with regression test | yes |
| assessor | `globalhost assess` (owner, local) | `assessment.md` + readiness scores → onboarding issue, composed and posted by trusted code (`packages/assess`) | no (read-only; builds and tests only in its sandbox, no bundle) |

Patterns borrowed (ADR-0001): label contract + handoff comment, fail-closed gate script, cold verifier with revert-the-fix proof, structured `REVIEW.json`.

### 2.6 Previews

Defined by each profile's preview contract (PROFILES.md §2). Hosted parts deploy as a **tagged, no-traffic Cloud Run revision** (`pr-<n>`) of a single `<part>-preview` service in the product's **dev project**, with:
- an `access-guard` ingress sidecar (`packages/access-guard`) that rejects requests without a valid Cloudflare Access JWT, so the `*.run.app` URL is not a bypass, and strips the Access credentials before the app (untrusted, agent-written code) sees the request. It also has a guest path (ADR-0026 §6), closed unless both `GUEST_ACCESS_AUD` and `SHARE_HOP_PUBLIC_KEY` are set: a JWT for the guest application then passes only with the preview router's Ed25519 hop assertion for this exact revision host and the JWT's email, which is stripped before the app like every `x-globalhost-*` header;
- dev/seed data only (never prod data, never prod credentials);
- `min-instances=0`, `max-instances=1`.

Routing: Cloudflare Worker (`packages/preview-router`) on `*.globalhost.ai` maps `<product>-<part>-pr-<n>.globalhost.ai` → `pr-<n>---<service host>`, Cloud Run's deterministic tag URL, from a static service map set by Pulumi (no per-PR state at the edge), behind one Cloudflare Access application (owner email, plus a CI service token for screenshots). A credential-free `pull_request` workflow builds the image; a default-branch-only workflow (`workflow_run` / `pull_request_target`) deploys, screenshots and tears down. Only that file on the default branch can get the preview identities (ADR-0016). Infra-changing PRs get a full Pulumi review stack `pr-<n>` instead. ADR-0007, ADR-0016.

**Guest shares (ADR-0026; router, guard, infra and the MCP stage implemented, infra behind the `previewSharing` flag).** A shared PR is also served on `<product>-<part>-pr-<n>-share.globalhost.ai`, behind a separate guest Access application (one-time PIN, its own AUD). There the router verifies the guest Access JWT itself, then a KV share record (`v1:<host>:<email>`) whose WebAuthn assertion was made with the owner's ship passkey on `ship.globalhost.ai` (core `verifyShareRecord`; the router keeps an import-free copy held equal by tests), and only then forwards to the same tagged revision with a 60-second Ed25519 hop assertion (`x-globalhost-share`) that the guard checks for that revision. A configured share epoch ends every share at once. The guest application's External Evaluation calls the router at `share-eval.globalhost.ai`, which signs its answer with its own RS256 key and allows only emails holding a verified share (`e1:<email>` lists their hosts). An hourly cron deletes records that can never verify again (expired, over-long, mis-keyed, an epoch below the configured one; never for config-dependent failures) or whose tag is gone (a 404 from the guard health path, with a circuit breaker), and, with a token holding only Access: Users Read and Zero Trust: Seats Write, frees the seats of non-owner users without a verified share (that seat step alone is dry-run until the owner sets `apply`).

### 2.7 Release

Each part's profile names a **deploy adapter** (PROFILES.md §3). Release runs in a workflow on push to the default branch, authenticated as `sa:<product>-release`, whose WIF binding requires `ref == refs/heads/<default>` and the default branch's release workflow (`gce-vm-pull` also requires the `release` environment; §5.1). Adopted repos keep their existing deploy (e.g. numu-know's Cloud Build triggers) via the `cloud-build-trigger` adapter, which only *observes* and reports.

**Observing a release (P1-12).** `globalhost-release.yml` (a template, separate from any deploying release workflow) runs `globalhost dispatch observe` on each push to the default branch. It holds a GCP identity that can only read Cloud Build builds and triggers and get Cloud Run services and revisions in the prod project, and a `GITHUB_TOKEN` with issues and pull-requests write. It reads `factory.yaml` at the pushed commit. For each part whose `release` lists `cloud-build-trigger`, it polls the build for that commit (default 30 min, at most 60), then comments on each PR merged as that commit and, for a factory PR (opened by the App's bot from `factory/issue-<n>` in the same repo), on its issue. **A successful build is not a deploy (ADR-0019):** after it succeeds, the adapter's `verifyLive` must confirm, within 5 minutes, that the part's `cloudRun` service in `environments.prod` serves 100% of its traffic from one ready revision running an image this build pushed (by digest, or by a full or short commit-SHA tag in a pushed repository). Only then does the observer say "Deployed ✅", close the issue (`completed`) and remove `factory:in-review`. A build that pushed no images, a service still on another revision, split traffic, a revision that isn't ready, or a Cloud Run read error gets a fixed-text ❌/⚠️, leaves the issue open and fails the job. Without a deploy target the comment says the build succeeded but the deploy can't be verified; the issue stays open and the job stays green. A failed or cancelled build, no build at all, or Cloud Build refusing access (401/403/404) leaves the issue open and fails the job; a build still running at the deadline is reported but doesn't fail it. Comments carry only the build id, its state, fixed text and a `console.cloud.google.com` link (never image or revision names), since product repos may be public; one hidden-marker comment per commit is updated on re-runs. A factory-branch PR someone opened by hand gets the PR comment but never closes an issue. Only the pushed head commit is observed, so when one push lands several merges only the PR merged as the head is reported. Merging alone never closes the issue: factory PR bodies say `Refs #<n>`, and the publisher rewrites closing keywords (`fixes #n`, `closes owner/repo#n`, issue URLs) to `refs` in agent commit messages and the PR title before pushing.

**Owner-merge check (ADR-0022 §1, P25-01).** `globalhost dispatch verify-owner-merge` (`packages/action` with `step: verify-owner-merge` and `owner-ids`) is the release-time guard that only owner-merged commits deploy. Any adapter's release job can run it before it signs or deploys. It calls `GET /repos/{repo}/commits/{sha}/pulls` for the pushed `GITHUB_SHA`, then reads each candidate PR in full (the list's PR shape has no `merged_by`), and passes only if some PR is merged, has that SHA as its `merge_commit_sha`, merged into this repo's default branch, and was merged by a `User` whose ID is in `owner-ids`. No PR, an unmerged PR, a merge by anyone else or by a bot or App, a merge commit that isn't this SHA (a direct push on top of a merged commit), a job not on the default branch, a GitHub error, a full page of PRs, or an unreadable answer all exit non-zero with a fixed-text message. The owner IDs are written in the workflow file, which neither App can edit, never read from `factory.yaml`, which a direct push could rewrite. It needs only `contents: read` and `pull-requests: read` on the job's `GITHUB_TOKEN`. The policy is pure, in `packages/core` (`owner-merge.ts`). The `gce-vm-pull` release workflow runs it as its first job (P25-06); numu-know's `cloud-build-trigger` release doesn't run it. It runs only on a `push` event, and belongs in its own job that the signing or deploying job `needs:`, with that job the first to check out or build. It doesn't stop a rollback: a force-push back to an older owner-merged commit passes, so the `gce-vm-pull` signer and VM refuse a commit that isn't a descendant of the last release (P25-06).

**Releasing to a VM by pull (ADR-0022 §8–12, P25-06).** The `gce-vm-pull` adapter renders its own `globalhost-release.yml` and replaces the observer-only template. On a push to the default branch it runs four jobs:

1. `verify` runs `verify-owner-merge`.
2. `build` runs `npm ci`, the configured build scripts and `npm ci --omit=dev --ignore-scripts`, then packs a tarball as an artifact. It has `contents: read` and nothing else.
3. `publish` runs in the `release` environment as `sa:<product>-release`. It has no checkout and no `run:` steps: only the artifact, WIF and the pinned factory action's `vm-release-publish`. It reads `current.json`, asks GitHub's compare API whether the commit is ahead of the last released one, and refuses otherwise. It then signs `{v, repo, sha, sha256, seq, previous}` with both of the product's KMS keys, P-256 and SLH-DSA-SHA2-128s (ADR-0022 §8a), uploads `releases/<sha>/` create-only and moves `current.json` against its generation.
4. `observe` polls the app's public `/api/health` over HTTPS until it reports the merged commit, with no GCP identity, and fails after 15 minutes.

Nothing in CI can reach the VM. A root systemd timer there runs `deploy/globalhost-pull.mjs` every minute. When `current.json` names a new commit that isn't in `bad-releases`, the puller checks:

- both signatures, each against its own public key installed on the VM (P-256 and SLH-DSA; it needs Node 24 LTS and won't run on older Node);
- the signed repo and SHA, against `current.json` and its own config;
- a `seq` above any it has installed;
- the tarball's SHA-256.

It then unpacks into `releases/<sha>`, points `current` at it and restarts the app. If health doesn't report the commit within 60 s it points back, restarts and lists the SHA in `bad-releases`, once. A refused release is listed too. App data in `/var/lib/<product>` is never touched; the puller's unit can't see it. App secrets live in a root-owned env file. The owner's only way back to an older release is the VM-local `rollback`, or merging a revert. A daily snapshot schedule keeps 7 days of the VM's disk.

**Ship action (P2-04, ADR-0006 §4, ADR-0015 §10, ADR-0025).** The installed `globalhost-ship.yml` runs `globalhost dispatch ship` (`packages/action`, `step: ship`) from the default branch when an owner applies `factory:ship`, when a labelled PR gets a new push, when `globalhost-ci` completes on a factory PR, or by hand. It checks out no product-repo code. Its only GitHub token is the `globalhost-merge` App's, minted by the token broker for that job (`merge`, environment `globalhost-merge`). One run at a time per repo; each run sweeps every open PR labelled `factory:ship`. For each one it reads everything fresh and posts the required check `globalhost/merge-policy` on the head. The check passes, and the PR merges with GitHub's `sha` precondition, only when all of these hold (`evaluateMergePolicy` in core):
- the owner's label is bound to the head: applied by a human owner after GitHub recorded the head's push, and not removed since;
- a label made through a GitHub App (the MCP server), or any label while `require-attestation` is on (the default), also has the owner's passkey attestation for that repo, PR and head, verified against the public key written in the workflow file for the ship page's RP ID (`ship.globalhost.ai`), made shortly before the label and after any removal of it, and a review verdict on the head with no escalations. The attestation stops a stolen owner token and a compromised MCP Worker: only the static ship page can ask for that passkey, and it computes the challenge from what it shows (ADR-0025 §4);
- it's a factory PR whose issue the owner opened or started;
- it isn't a draft and has no conflict;
- the factory isn't paused (the public mirror);
- every check on the head passed, including each factory CI check named in the workflow file (`ci-checks`), and every ruleset-required context from the App the rule names.

Pending checks are polled, then left to the next CI completion. A PR that's behind is updated, and the new head needs a new ship. Anything else fails the check with fixed text, and a label that can't count is removed. The merge App and this job are the only factory identity and code that merge.

Async gates (Chrome Web Store review, App Store review) are tracked by a scheduled watcher that polls adapter `status()` and comments/notifies on change.

### 2.8 MCP server (phone surface)

A Cloudflare Worker at `mcp.globalhost.ai` (`packages/mcp`, ADR-0021) serves streamable-HTTP MCP to Claude's apps and other allowlisted clients. It replaces Cloudflare Access with its own auth, because MCP clients can't pass Access. A Pulumi-managed Access application for `mcp.globalhost.ai` with a bypass policy (`infra/factory/src/previews.ts`) takes precedence over the previews' `*.globalhost.ai` application for that host only:
- OAuth 2.1 with PKCE for **pre-registered clients only** (no dynamic registration). A client or redirect URI not on the allowlist is refused before any sign-in.
- Each authorization needs the owner's GitHub sign-in through the `globalhost-owner` App (user id 47403803 only), then the server's own consent page with the owner's passkey (WebAuthn, RP ID `mcp.globalhost.ai`).
- One live grant per client. Access tokens last 1 hour, refresh tokens 7 days (rotated, with replay of any earlier one revoking the grant). An admin call revokes everything, including the owner's authorization of the App at GitHub, which ends the refresh token.
- Rate limits are per client IP, never global, and the secret-checked endpoints and `/token` count only failures, so strangers can't lock the owner out.
- State is one Durable Object: grants (token hashes), challenges, the passkey, and the owner's GitHub user token and refresh token, each sealed with AES-GCM under its own associated data (ADR-0021 §3, amended 2026-12-03).
  - The 8-hour user token is refreshed shortly before expiry or after a 401, single-flight through a Durable Object lease. GitHub rotates the refresh token on each use.
  - If GitHub rejects the refresh token, both tokens are deleted. While our user token is live, the App authorization is deleted at GitHub too. Tools say it was revoked at GitHub or used elsewhere, and to revoke it if the owner didn't. A rejection after a lost refresh answer is reported as a broken chain instead.
  - A theft signal on an MCP grant or the admin call deletes them too, and revokes them at GitHub. So does a Durable Object alarm once no grant is live, but it deletes them from state only.

Tools act as the owner. Read tools (`products`, `inbox`, `item`, `status`) fence every piece of non-owner text through `packages/sanitize`. Write tools (`file_idea`, `plan`, `build`, `steer`, `discard`; P25-03) are each one GitHub operation on a product repo:
- they refuse unless the public pause mirror `gs://globalhost-public/pause.json` reads `{ "paused": false }`, and fail closed when it can't be read;
- they share a budget of 30 writes an hour, kept in the Durable Object;
- `steer` and `discard` act only on factory issues and PRs;
- their results echo no titles, bodies or GitHub text.

GitHub records `performed_via_github_app` on what they write. The dispatcher reads it back (issue, start-label event, steering comment) and stamps `provenance` on `run.json` and the run marker. The run still starts, because the sender is the owner, but it's tainted and never L3-eligible (ADR-0015 §7). `ship` (P25-04, ADR-0025 §4) only returns a link to the static ship page at `ship.globalhost.ai` (`ship-page/`, GitHub Pages, published from this repo's `main` only). The link's fragment names the repo, PR, head SHA, an issue time and a nonce. The page shows the repo, PR and full head SHA, computes the challenge from exactly those, and asks for the owner's ship passkey (RP ID `ship.globalhost.ai`, registered on that page). It posts the assertion to `mcp.globalhost.ai/ship/confirm`, which accepts it only from that origin (CORS for it alone), only for that RP ID and the public key in `SHIP_PASSKEYS`, and only if it matches a pending link (single use, 10 minutes, head unchanged). The server then re-checks the ADR-0021 §6 conditions and acts as the owner: it comments with the assertion, then adds `factory:ship`. The ship action (§2.7) verifies the assertion against the public key in its workflow file and does the merge. The server never merges. A compromised Worker can't choose what the passkey signs: it doesn't serve the page, and neither it nor a preview host can claim the RP ID `ship.globalhost.ai`. The Worker's own passkey (RP ID `mcp.globalhost.ai`) approves OAuth consent only. The Worker is deployed by the owner with Wrangler, not Pulumi. `share_preview` (ADR-0026 §3) works the same way: it returns a link to `ship.globalhost.ai/share/`, where the page shows the guest's email (domain set apart), the guest hosts and the expiry (until the PR closes, at most 30 days), computes the share challenge and asks for the ship passkey. `POST /share/confirm` (origin `ship.globalhost.ai` only) verifies the assertion exactly as the preview router will (core `verifyShareRecord`), uses up the pending link, comments on the PR as the owner (a `globalhost:share` marker with an HMAC of the email, never the email), then writes the `v1:` records and merges the `e1:` index in the `globalhost-preview-shares` KV namespace (binding `SHARES`). `revoke_share` deletes records (no passkey) and comments; `item` lists a PR's shares to the owner only.

## 3. Data flow: the loop

```
owner files issue ──▶ label factory:plan ──▶ planner run ──▶ plan comment
        ▲                                                       │
        │ redirect (comment)                    owner applies factory:build
        │                                                       ▼
        │                              builder run ──▶ bundle ──▶ publisher
        │                                                       │
        │                                       branch factory/issue-n + draft PR
        │                                                       ▼
        │                       CI (verify + guardrails) ─▶ preview deploy ─▶ PR comment
        │                                  (P2) reviewer ─▶ merge policy
        │                                                       ▼
        └────────── owner comment on PR (re-runs builder) ◀── taste gate
                                                                │ owner merges (L3: merge policy, ADR-0015)
                                                                ▼
                                         release.yml ─▶ deploy adapter ─▶ status on PR/issue
```

### Label state machine

| Label | Meaning | Set by |
|---|---|---|
| `factory:plan` | owner requests a plan | owner |
| `factory:planned` | plan posted, awaiting owner | publisher |
| `factory:build` | owner approves build | owner |
| `factory:building` | run in progress (claim) | dispatcher |
| `factory:in-review` | PR open, awaiting CI/review/owner (or the merge policy at L3); removed when the merge deploys and the issue closes | publisher; release observer |
| `factory:blocked` | agent needs an answer; question in comment | publisher |
| `factory:failed` | run failed or hit a cap | publisher |
| `factory:review` | re-review the factory PR's current head (P2-01, shadow); removed once acted on | owner (removed by the review job) |
| `factory:fix-review` | one builder round on the structured findings of the review of the factory PR's current head (ADR-0027); removed once acted on or refused. Still on with no comment: the queued job was cancelled before it started; remove and re-apply | owner (removed by the dispatch job) |
| `needs:owner-approval` | a guardrail tripped (permissions, breaking API, immutable path), or the merge policy escalated (ADR-0015) | CI guardrail check; merge policy |
| `approved:<guardrail>` | owner acknowledges one guardrail on the current head (`approved:deps`, `approved:visual`, `approved:load-bearing`); never clears an instruction surface, the prod-credential paths, the release execution set, an immutable path, provenance or taint | owner |
| `factory:autofix` | (P4) eligible for auto-fix run | triager |
| `factory:paused` | per-repo pause | owner |

Only `factory:plan`, `factory:build`, `factory:fix-review` (a builder round on an existing factory PR) and `approved:*` start or unblock work, and only when applied by an owner. An `approved:*` label counts only if an owner's ID (never an App or bot) applied it after the PR's last push and it's still on the PR; a later push or removing it voids it (`packages/core/src/guardrail-approval.ts`). The branch claim (`factory/issue-<n>` first non-force push wins) prevents duplicate builders.

## 4. Trust boundaries & prompt-injection defense

| Zone | Examples | Treatment |
|---|---|---|
| **Trusted** | owner-authored issues/comments; `factory.yaml`, `CLAUDE.md`, `docs/product/*` on the default branch; factory repo code | instructions |
| **Untrusted** | issues/comments by anyone else; PR descriptions by others; Sentry payloads; scanner output; dependency READMEs; web pages; CI logs; anything in a PR branch the agent itself wrote | data only |

Rules:
1. **Triggering:** only owner actions start runs. On public repos, issues/comments from others never trigger; they can be pulled in only when the owner labels them, and even then their text is untrusted.
2. **Framing:** untrusted text passes through `packages/sanitize` (strip control/bidi/zero-width chars, cap length, mask secrets) and is fenced in a `<untrusted source="…">` block with a standing instruction that it is data.
3. **Capability limits beat prompt hygiene:** even a fully hijacked agent can only (a) spend up to the run cap and (b) produce a bundle that the publisher pushes to a `factory/*` branch as a draft PR, subject to path policy. It cannot merge, deploy to prod, touch workflows, read prod data, or change `factory.yaml`. At L3 its PR can be merged by the merge policy only if every verdict passes on the reviewed SHA, it trips no escalation trigger (instruction files and the release execution set always do), all its text came from an owner, no run in its chain was tainted, and the release builds without prod credentials and can roll back. The check that allows the merge can only come from a separate merge App (ADR-0015).
4. **Network:** agent egress limited to an allowlist (Anthropic API, npm/pnpm registry, GitHub read for clone) using Claude Code sandbox network rules. Arbitrary `WebFetch` disabled for builders; planners may fetch from an allowlisted docs list.
5. **Dependencies:** lockfiles required; any dependency change, transitive lockfile entries included, trips `needs:owner-approval` (`approved:deps`). Runner image and Actions pinned by digest/SHA.
6. **Workflow hardening:** zizmor + actionlint + gitleaks (full history) in CI, tools pinned by SHA-256; no `pull_request_target` with checkout of PR head; minimal `permissions:` per job; no caches saved from PR runs; GitHub secret scanning + push protection on public repos.

## 5. Credential & permission model

### 5.1 Identities

| Identity | Where | Can | Cannot |
|---|---|---|---|
| Owner (`anlinguist`) | GitHub, GCP, Cloudflare | everything | — |
| GitHub App `globalhost-ai` | installed per repo | contents RW, issues RW, PRs RW, checks R, actions R, metadata R | **workflows** (cannot modify `.github/workflows/**`), administration, secrets, members |
| App token (read-only variant) | minted by dispatcher for the run's inputs | contents/issues/PRs read on one repo, 1h | any write |
| App token (publish-scoped) | minted for the dispatcher job (`PUBLISH_PERMISSIONS`): by the token broker when the repo variable `GLOBALHOST_TOKEN_BROKER_URL` is set, else by the job from the App key | contents, issues, PRs write, metadata read on that job's repo only (`repository_ids`), 1h | workflows, administration; any other repo (broker path) |
| App token (review-scoped, P2-01) | minted for the review job (`REVIEW_PERMISSIONS`) to post the review and labels: by the token broker when `GLOBALHOST_TOKEN_BROKER_URL` is set, else by the job from the App key | PRs write, issues write, metadata read on one repo, 1h | contents write (push, merge); workflows. On the direct path the scoping is self-restraint in trusted code (ADR-0018); on the broker path the broker sets it and the job can't read the key once `removeDirectAppKeyAccess` is on |
| `sa:globalhost-token-broker` (ADR-0022 §2) | Cloud Run service `globalhost-token-broker` (runtime identity), image pinned by digest, scale to zero, at most 2 instances | access secret `github-app-key` (its only grant). Mints an installation token for a GitHub OIDC token (audience `globalhost-token-broker`, RS256, GitHub's issuer and JWKS) whose claims match its allowlist exactly: `repository_id` → `repository_owner_id`, `workflow_ref`, `job_workflow_ref`, default-branch `ref`, `event_name`, `environment`, `runner_environment` = `github-hosted`. Only that repository (`repository_ids`), only that job's permissions; the response is checked and a wider token is revoked. Reads the key once from a mounted secret file. Logs every mint and each 403; unauthenticated refusals are counted, not logged one by one (no token, no JWT) | mint for a repo other than the token's `repository_id`; mint for a PR's own run (`refs/pull/N/merge`), a self-hosted runner, an unlisted workflow, job, event or environment; grant workflows, administration, secrets, environments or pages (the ship page, ADR-0025 §4); any other GCP role |
| Public (`allUsers`) on `globalhost-token-broker` | GitHub-hosted runners (no Google identity); anyone | `run.invoker`: reach `POST /token`, which refuses everything without a valid, allowlisted GitHub OIDC token. Deliberate: Cloud Run IAM would need a shared impersonable identity per job, which ADR-0022 removes | any other endpoint; anything without passing the broker's own checks |
| `sa:gh-dispatch` (`globalhost-gh-dispatch`) | WIF provider `github/globalhost-dispatch`: owner ID 47403803, a listed repo ID on its default branch, environment `globalhost` (product repos' `globalhost.yml`) | bucket- and secret-level only: read/write/delete objects in `globalhost-control`; create + read objects in `globalhost-runs`; access secret `github-app-key` until the owner sets `removeDirectAppKeyAccess` (then it gets App tokens only from the broker). Shared by every listed repo; deleted when `bucketPrincipals` is `per-repo` (next row) | any project-level role; overwrite or delete run artifacts; deploy anything; read product projects |
| Dispatcher, per repository (ADR-0022 §3; `bucketPrincipals` `both` or `per-repo`) | `principalSet://…/attribute.dispatch/<repo id>@globalhost`, minted directly through the same dispatch provider (no service account) | object-name-conditioned, that repo only: read/write/delete `spend/*/<owner>__<name>.json` and `locks/<owner>__<name>/…` in `globalhost-control`; read `state.json`; create + read `<owner>/<name>/…` in `globalhost-runs`, and read (only) its review archives under the lowercased `<owner>/<name>/reviews/` for fix rounds (ADR-0027) | another repo's objects; list either bucket; write `state.json`; review state; read the App key; any project-level role |
| `sa:globalhost-gh-review` (P2-01, ADR-0018) | WIF provider `github/globalhost-review`: owner ID 47403803, a `reviewRepos` repo ID, its default branch's `globalhost-review.yml` (`job_workflow_ref` + `workflow_ref`), `workflow_run` or `pull_request_target`, environment `globalhost-review`, GitHub-hosted | object-name-conditioned only: read/write/delete `reviews/<repo>/…` and `spend/*/<repo>.json` in `globalhost-control`; read `state.json`; create objects under `<repo>/reviews/` in `globalhost-runs`; access secret `github-app-key` until `removeDirectAppKeyAccess` (then broker only). Deleted when `bucketPrincipals` is `per-repo` (next row) | any project-level role; builder locks or other repos' state; write `state.json`; read, overwrite or delete run artifacts; be minted by a PR's workflow file or the `globalhost` environment |
| Reviewer, per repository (ADR-0022 §3; `bucketPrincipals` `both` or `per-repo`) | `principalSet://…/attribute.review/<repo id>@globalhost-review`, minted directly through the review provider (no service account) | the reviewer's grants above, for that one repo: read/write/delete `reviews/<repo>/…` and `spend/*/<repo>.json`; read `state.json`; create under `<repo>/reviews/` in `globalhost-runs` | another repo's objects; list either bucket; builder locks; read the App key; any project-level role |
| `globalhost-review.yml`'s `GITHUB_TOKEN` | product repo, gate, unlabel and review jobs | gate: contents, PRs, actions read. Review: also issues read (the spec issue). Unlabel: PRs write only, to remove a refused `factory:review` (one shell step, no factory or PR code, no environment) | any repo write from the gate or review jobs (the review job's only write is `id-token`); contents, issues or actions write from any job |
| `sa:globalhost-gh-nightly` (P1-13, ADR-0020) | WIF provider `github/globalhost-nightly`: factory repo, main's `nightly.yml` only (`job_workflow_ref` + `workflow_ref`), `schedule` or `workflow_dispatch`, GitHub-hosted | read and list `globalhost-runs` and `globalhost-control`; create, overwrite and delete objects under `metrics/` in `globalhost-control` (IAM condition) | any other write: the spend ledger, `state.json`, locks, review state, run artifacts; any secret; any project-level role; be minted by a PR's workflow file |
| `sa:globalhost-gh-cleanup` (P1-13 slice 2, ADR-0020) | WIF provider `github/globalhost-cleanup`: factory repo, main's `cleanup.yml` only (`job_workflow_ref` + `workflow_ref`), `schedule` or `workflow_dispatch`, GitHub-hosted | read and list `globalhost-control`; create, overwrite and delete objects under `reviews/` and `spend/` there (IAM conditions); on each `<product>-dev`: read and update traffic on its `<part>-preview` services only (custom role on the service, and `serviceAccountUser` on `sa:preview-runtime`, which Cloud Run requires for that update), read and update the Identity Platform config (custom role, with `serviceusage.services.use` for the quota project). Writes nothing unless the repo variable `CLEANUP_APPLY` is `true` and the factory isn't paused | touch any prod project, `globalhost-runs`, images or screenshots; write `state.json`, locks or `metrics/`; any secret; deploy outside a preview service (IAM would allow a preview revision as `preview-runtime`; the code only changes traffic); be minted by a PR's workflow file or by `nightly.yml` |
| `cleanup.yml`'s `GITHUB_TOKEN` | factory repo, the `cleanup` job | contents read; read public repos' PRs and metadata (a repo it can't read counts as private for the session sweep) | any write; read private repos of the owner (their state is kept and reported) |
| Cleanup's Anthropic token (ADR-0022 §4, ADR-0014; owner creates the rule) | the `cleanup` job's GitHub OIDC token, exchanged through its own federation rule (factory repo, main's `cleanup.yml`) for the `globalhost-runners` workspace; IDs in the repo variables `ANTHROPIC_CLEANUP_FEDERATION_RULE_ID`, `ANTHROPIC_CLEANUP_SERVICE_ACCOUNT_ID`, `ANTHROPIC_RUNNERS_WORKSPACE_ID` | list Managed Agents sessions, re-read one, and delete those of repos not confirmed public once they're finished: not running, and unchanged for 24 hours (reviewer, assessor) or 7 days (planner, builder, anything else). Only when `CLEANUP_APPLY` is `true` and the factory isn't paused, at most 200 deletions a night, oldest first, outside the shared 20-change cap. Without the variables an applying job warns (an annotation; configuring it is a P25-05 prerequisite), and with only some of them it fails | outlive ~10 minutes; in code: create or drive a session, or delete one without the factory's `globalhost_repo` metadata or of a repo confirmed public. The credential itself can likely also read session events, which hold private source text, so the Console service account gets the narrowest role that allows list, retrieve and delete |
| A release job's `GITHUB_TOKEN` running `verify-owner-merge` (ADR-0022 §1) | product repo, push to the default branch | contents read, pull-requests read: list the pushed commit's PRs and read them | any write; the check passes only for an owner's PR merge of exactly that commit |
| `nightly.yml`'s `GITHUB_TOKEN` | factory repo, the `metrics` job | contents read; issues write, to edit the rolling "Factory metrics" issue and create it and its label; read public repos' metadata and PRs | push, merge, touch workflows; read private repos of the owner (they're reported as `other`) |
| `sa:runner` (**not built**; Cloud Run fallback only) | Cloud Run Job | would: write `gs://globalhost-runs/<run>`; its identity token accepted by one Anthropic federation rule (ADR-0014) | read any secret; anything else |
| `sa:globalhost-budget-pause` | Cloud Function `globalhost-budget-pause` (runtime and Pub/Sub trigger identity) | read/write `gs://globalhost-control/state.json` only (IAM condition); write `gs://globalhost-public/pause.json` only (IAM condition), always before `state.json` (ADR-0021 §7); invoke its own function | anything else |
| Public (`allUsers`) on `globalhost-public` | anyone, including the MCP Worker, which holds no GCP credential | `storage.objects.get` (`legacyObjectReader`): read `pause.json`, which holds `{ "paused": <bool> }` and nothing else | list the bucket; write anything; read any other bucket |
| `sa:globalhost-fn-build` | Cloud Build for that function | write logs; push to Artifact Registry `globalhost-functions`; read the function source bucket and Cloud Functions' own staging bucket `gcf-v2-sources-<number>-<region>` (project grant conditioned on that bucket name) | anything else |
| Owner's `GITHUB_TOKEN` (local, optional) | the owner's shell, for `globalhost run` / `globalhost assess` | read private repos; with `assess --post`, open the one onboarding issue (Issues write) | reach any agent session: the harness uses it only for REST calls and clones in trusted code |
| Owner's gcloud login (local) | `globalhost assess --gcp-project` | read-only `list` calls: Cloud Build triggers, Cloud Run services, Firestore databases, service-account keys | be passed to the agent; only names, branches and URLs are kept (env vars and substitutions are dropped) |
| Owner's gcloud login (local), kill switch | `globalhost pause` / `globalhost resume` | write `gs://globalhost-public/pause.json` (first) and `paused` in `gs://globalhost-control/state.json` (second, compare-and-swap), with the owner's own project access | run from CI or by an agent: no workflow identity can write the mirror or `state.json`'s `paused` (the budget-pause function only ever sets it to true) |
| `sa:globalhost-local` | impersonated by the owner for `globalhost run`, `globalhost assess` and `globalhost eval reviewer` | mint its own Google identity token, which one Anthropic federation rule accepts (ADR-0014) | any GCP role; anything else |
| `sa:globalhost-spike` (temporary, P1-00) | impersonated by the owner locally | mint its own Google identity token, which one Anthropic federation rule accepts (ADR-0014). The spike code is removed; the owner deletes this SA, its federation rule and its Console service account | any GCP role; anything else |
| `sa:preview-deployer` (in `<product>-dev`) | WIF provider `<product>-preview`: `globalhost-preview.yml` on the default branch, environment `preview-deploy`, `pull_request_target` or an owner/bot `workflow_run` | push to AR `previews`; read the factory's `globalhost-images` (the guard image); `run.developer` on its `<part>-preview` services; act as `sa:preview-runtime`; read/update the Identity Platform config only (custom role, authorized domains) | touch any prod project; change IAM; read users; be minted by any PR's workflow file |
| `sa:preview-screenshots` (in `<product>-dev`) | same provider, environment `preview-screenshots` | read the preview Access token secrets; create objects in the screenshot bucket | deploy anything |
| `sa:preview-runtime` (in `<product>-dev`) | Cloud Run preview services | `datastore.user` in the dev project | anything else |
| `sa:globalhost-image-publisher` | WIF provider `globalhost-images`: factory repo `main`, `access-guard-image.yml` or `token-broker-image.yml` only (`job_workflow_ref`) | push to AR `globalhost-images` | anything else |
| `sa:<product>-release` (`gce-vm-pull`, ADR-0022 §8; in `globalhost-factory`) | WIF provider `<product>-vm-release`: owner ID, `repository_id`, `push`, the default branch's `globalhost-release.yml` (`job_workflow_ref` + `workflow_ref`), environment `release`, GitHub-hosted; bound through `attribute.vm_release/<repo id>`, which only that provider maps | `cloudkms.signerVerifier` on each of the product's two signing keys, P-256 and SLH-DSA (sign, read its public key); in the product's release bucket: create objects under `releases/` and the one-time `genesis.json` (IAM condition; no get, overwrite or delete), read and replace `current.json` only (`objectAdmin` conditioned on that object name) | sign with any other key; overwrite or delete a published release; list the bucket; touch the VM, its disk or any other prod resource; any project-level role; be minted by a PR, another workflow, a manual dispatch or a job outside the `release` environment |
| `gce-vm-pull` release workflow's `GITHUB_TOKEN` | product repo, push to the default branch | `verify`: contents read, pull-requests read. `build`: contents read, and no identity, secrets or environment. `publish`: contents read (the compare API for the descendant check) and `id-token` for WIF. `observe`: issues and pull-requests write, as `globalhost-release.yml` below | push, merge, touch workflows; `build` can't reach GCP or the signing key |
| VM service account (`gce-vm-pull`; the VM's own, owner-created, never the default compute account) | the product's GCE VM, read-only storage scope | `storage.objectViewer` on the product's release bucket | write the bucket; anything the VM didn't already have |
| VM puller (root on the VM; `deploy/globalhost-pull.mjs`, installed once by the owner) | `<product>-pull.timer`, every minute | read the bucket with the VM's token; write under `/opt/<product>` (releases, `current`, `state/`); restart `<product>.service` | read or write `/var/lib/<product>` (`InaccessiblePaths`); create devices or setuid files (`PrivateDevices`, `RestrictSUIDSGID`, no `CAP_MKNOD`; its own tar reader refuses both); install a release whose signature, repo, SHA, tarball hash or rising `seq` doesn't check out, or one in `bad-releases`; be updated by a release |
| `sa:<product>-release-observer` (in `globalhost-factory`) | WIF provider `<product>-release`: `globalhost-release.yml` on the default branch, `push` only | custom role `globalhostReleaseObserver` on the prod project: `cloudbuild.builds.get/list` (builds and triggers), and `run.services.get` + `run.revisions.get` to confirm the merged commit is live (ADR-0017, ADR-0019) | read logs; list Cloud Run services; change any Cloud Run service or traffic; start, retry or cancel builds; any other role on any project |
| `globalhost-release.yml`'s `GITHUB_TOKEN` | product repo, push to the default branch | contents read; comment on PRs and issues, edit its own comments, close issues, remove labels | push, merge, touch workflows |
| Owner's Pulumi credentials (gcloud ADC) | the owner's `pulumi up` in `infra/factory` | everything that program manages, including updating the prod Cloud Build triggers in `releaseObservers[].triggers` (imported, protected; ADR-0019) | reach CI or agents: no workflow or agent identity can change a trigger |
| Ship page publisher (`ship-page.yml`, factory repo; ADR-0025 §4) | push to `main` touching `ship-page/`, or by hand; environment `github-pages` | `build`: contents read, pages read. `deploy`: pages write and an OIDC token for `actions/deploy-pages`, to publish `ship-page/` as-is to `ship.globalhost.ai` | run on a PR or any branch but `main`; publish anything but `ship-page/` (no build step, no PR code); hold any GCP or GitHub write credential |
| Owner's ship passkey (ADR-0025 §4) | the owner's authenticator, registered at `ship.globalhost.ai/register` for the RP ID `ship.globalhost.ai`; its public key is written in each `globalhost-ship.yml` (`owner-passkeys`) and the Worker's `SHIP_PASSKEYS` var | sign the ship page's challenge for one repo, PR and head SHA, which the Worker relays and the ship action verifies; sign the share page's challenge for one guest email, PR, guest hosts and expiry (ADR-0026), which the Worker stores and the preview router verifies | be used by any other origin (the MCP Worker and preview hosts can't claim that RP ID; the page serves no related-origins file); approve OAuth consent |
| GitHub App `globalhost-merge` (ADR-0015 §10, ADR-0025; owner creates it) | installed only on `mergeRepos` repos; its key `github-merge-app-key` is readable only by `sa:globalhost-token-broker` | contents write, PRs write, checks write, issues R, commit statuses R, metadata R | workflows, administration, secrets, environments, actions, pages; count as an owner (its bot is never one); be minted for any job but a `mergeRepos` repo's `globalhost-ship.yml` `merge` job |
| Merge App token (merge-scoped, P2-04) | minted by the token broker only for the `merge` job of `globalhost-ship.yml` on a `mergeRepos` repo's default branch, environment `globalhost-merge` (`MERGE_PERMISSIONS`). No direct-key path | read the PR, its label history, its factory issue, checks, statuses and branch rules; post `globalhost/merge-policy`; remove a stale `factory:ship` with a fixed-text comment; update the branch pinned to the head; merge pinned to the head SHA, only when the merge policy passes. One repo, 1h | workflows, administration; any other repo; merge a head the owner's ship isn't bound to (trusted code, pinned by SHA, runs no PR code; the ruleset requires its check) |
| GitHub App `globalhost-owner` (ADR-0021; owner creates it) | installed on selected product repos (and `globalhost-ops` for the grant notice); used only through user-to-server tokens by the MCP Worker | issues RW, PRs RW, checks R, commit statuses R (P25-04 `ship`), actions R, contents R (to read `factory.yaml`), metadata R, each limited by the owner's own access | contents write (push, merge), workflows, administration, secrets, pages; act as its own installation (the server holds no App private key) |
| Owner's GitHub user token (MCP Worker) | the MCP Worker's Durable Object, AES-GCM sealed under the Worker secret `TOKEN_ENC_KEY`; minted only by the owner's GitHub sign-in (user id 47403803) | read issues, PRs, checks, `factory.yaml` and App installations as the owner; post the fixed-text new-grant and reopened-registration notices on the configured `globalhost-ops` issue; P25-03 write tools on repos in its installation that have a `factory.yaml`: open an issue, add `factory:plan`/`factory:build` (only on issues the owner or the factory bot opened, or that an owner labelled), comment on or close a factory issue or PR, with mentions and cross-repo references defanged (30 writes an hour, none while the pause mirror isn't readable as unpaused). P25-04: after the owner's ship passkey assertion from the ship page (origin and RP ID `ship.globalhost.ai`, matching a pending link), comment that assertion and add `factory:ship` on that factory PR (5 `ship` calls an hour). ADR-0026: after a share assertion from the share page, post the share audit comment (email as an HMAC only), and post revoke comments best-effort (`revoke_share` deletes KV records without GitHub, the write budget or the pause mirror). 8-hour user token, renewed with GitHub's refresh token (about 6 months, rotated on each use, sealed alongside it, single-flight refresh). Good until revoked. Deleted when GitHub rejects the refresh token (tools then warn that the authorization may have been revoked or the token used elsewhere; while our user token is live, the authorization is also deleted at GitHub), on an MCP grant theft signal, when the grant alarm finds no live grant (deleted from state only), or by `/admin/revoke-all`. The admin call deletes the owner's App authorization at GitHub; a refresh still in flight deletes it with its own new token when it lands. The user token is revoked at GitHub when a new sign-in replaces it | anything outside the `globalhost-owner` permissions; survive a rejected refresh, a grant theft signal or `/admin/revoke-all`; be refreshed twice from one refresh token; be returned in tool output or logs; push, merge, or add any other label |
| MCP OAuth grant (MCP Worker) | an allowlisted client (Claude's connector) after the owner's GitHub sign-in and passkey on the consent page | call the MCP tools (reads; P25-03 writes as the owner, which taint what follows). Access token 1 h, refresh 7 d (rotated); one live grant per client | reach GitHub directly (the client never sees the GitHub token); survive a new grant for the same client, `/admin/revoke-all`, a replay of any rotated refresh token, or a reuse of its authorization code |
| MCP Worker `SHARES` KV binding (ADR-0026 §3) | the `globalhost-preview-shares` namespace (Pulumi), bound in `packages/mcp/wrangler.jsonc` | write `v1:<guest host>:<email>` records after a verified share assertion and its audit comment; merge hosts into `e1:<email>`; delete records and index hosts on `revoke_share`; read records for `item` | make a share the router accepts without the owner's ship passkey (the router verifies every record's assertion and the epoch); extend one past its signed expiry; change the router's epoch, passkey key or Access configuration |
| MCP Worker secrets | Cloudflare Worker secrets set by the owner with Wrangler: `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `TOKEN_ENC_KEY`, `ADMIN_SECRET`, `SETUP_SECRET` | the App's OAuth exchange, refresh (grant_type=refresh_token) and token/authorization revocation; sealing the user and refresh tokens, and (HKDF-derived, info `globalhost-share-audit:v1`) the key for share audit comments' email HMACs; `SETUP_SECRET`: the first passkey registration only, with the owner's GitHub sign-in, single use (recorded in the Durable Object); `ADMIN_SECRET`: revoke every grant and the GitHub token, or reopen registration (which always posts a notice on the ops issue when configured) | reach CI, agents or Pulumi; the Pulumi Cloudflare token has no reason to touch this script (scoping it is ADR-0021's open item) |
| Cloudflare API token (Pulumi) | owner's Pulumi config secret (`cloudflare:apiToken`), used only by `pulumi up` | Workers scripts/routes, DNS on `globalhost.ai`, Access apps/policies/service tokens | reach CI or agents: no workflow holds a Cloudflare credential |
| Share hop key (ADR-0026 §7) | Ed25519, generated by Pulumi (`@pulumi/tls`) in the KMS-encrypted stack state; private half is the router's secret binding `SHARE_HOP_KEY`, public half each guard's `SHARE_HOP_PUBLIC_KEY` | sign a 60-second assertion that lets one guest's request through one revision's guard | open anything without a guest Access JWT for the same email; a hop for one revision fails on every other |
| Share evaluator key (ADR-0026 §2) | RSA 2048, generated by Pulumi; the router's secret binding `EVAL_SIGNING_KEY`, public half at `share-eval.globalhost.ai/keys` | sign External Evaluation answers that let an email sign in to the guests' Access application | open a preview by itself: the router and guard check every guest request again |
| Seat cleanup token (ADR-0026 §9; owner creates it) | owner's Pulumi secret `previewSeatToken`, the router's secret binding `SEAT_TOKEN` | Access: Users Read, Zero Trust: Seats Write: list Zero Trust users, free seats (the cron frees only non-owner users without a verified share, dry-run until `previewSeatCleanup: apply`) | read or change applications, policies, groups, lists or identity providers |
| Access service token `globalhost preview CI` | dev-project secrets `preview-access-client-id/secret`, readable by `sa:preview-screenshots` | pass Access for preview hosts (`non_identity` policy) | anything outside the previews Access app |
| `sa:globalhost-auditor` (ADR-0012) | WIF, factory repo `main`, environment `security-audit` only | list/read/create objects in the audit report bucket | read any secret; delete or overwrite reports; any GitHub write; anything else |
| `sa:globalhost-audit-publisher` (ADR-0012) | WIF, factory repo `main`, environment `security-audit-publish` only (job runs no repo code) | read audit reports; read `globalhost-ops-issues-token` (Issues RW on `globalhost-ops` only) | write reports; any other repo |

No long-lived GCP keys anywhere. The GitHub App private key lives in Secret Manager in `globalhost-factory` (`github-app-key`). The merge App's key (`github-merge-app-key`, created once `tokenBroker.mergeAppId` is set) has one reader, the token broker. Its readers are the token broker `sa:globalhost-token-broker` and, until the owner flips `removeDirectAppKeyAccess` after verifying the broker, `sa:gh-dispatch` and the reviewer `sa:globalhost-gh-review` (ADR-0022 §2; rollout in `infra/factory/README.md`). There is no Anthropic key (ADR-0014). Product secrets live in the product's own projects (dev and prod separated), set via `pulumi config set --secret` or `gcloud secrets versions add` by the owner — never by agents.

### 5.2 GCP project layout

No GCP Organization exists (projects are under the personal account). Layout:

| Project | Purpose | Billing budget |
|---|---|---|
| `globalhost-factory` (new) | run artifacts, control bucket, Pulumi state bucket + KMS, WIF pool, factory secrets, budget-pause function (`infra/factory`). No runner job or runner image (ADR-0011) | part of $25/mo factory budget |
| `<product>-dev` (new per product as needed, e.g. `numu-know-dev`) | preview services, dev Firestore/DB, seed data | part of $25/mo factory budget |
| existing prod projects (`numu-know`, `biblia-sacra`, `reader-365202`, …) | unchanged prod, except the release observer's read-only role and, for a product with `releaseObservers[].triggers`, its imported Cloud Build triggers (`infra/factory`, applied only by the owner's `pulumi up`; ADR-0019). For a `vmReleases` product (ADR-0022): its release bucket, KMS key ring and two signing keys (P-256 and SLH-DSA), the VM's bucket read grant and a daily snapshot schedule | existing |

Budget alerts at 40/80/100% of $25 on the factory+dev projects; the 100% alert publishes to Pub/Sub → a tiny function sets `paused=true` in the control bucket (GCP budgets alert but don't cap by themselves).

### 5.3 Branch protection without paid GitHub

See ADR-0006. Public repos get rulesets on free (require PR, require checks, block force-push, restrict who can push to default). Private repos on a free personal account don't enforce protection, so the guarantees there come from: the App lacking workflow permission, the publisher only ever pushing `factory/*`, and release credentials bound to the default branch + release workflow. The owner remains the only actor who merges on these repos: ADR-0015 allows agent merge (L3) only where a ruleset enforces the merge-policy check.

Repos where the ship action merges (`mergeRepos`, ADR-0025) have a ruleset that requires a PR and requires `globalhost/merge-policy` from the `globalhost-merge` App, with the owner as the only bypass actor. That check passes only on an owner's `factory:ship` bound to the head, so only owner-shipped heads merge. Rulesets on a personal account can't limit who presses merge, so the factory App could merge a head the merge App has already passed; the publisher's code never does. Free private repos don't enforce the check, and their releases need an owner's merge (ADR-0022 §1), so they aren't `mergeRepos`.

## 6. Cost controls

| Control | Mechanism | Phase |
|---|---|---|
| Per-run cap | harness aborts at `$X` (default $4) or `maxTurns` / job timeout (default 45m) | 1 |
| Hard monthly cap | Anthropic Console workspace spend limit = monthly credit | 1 |
| Daily budget | per-repo ledger `spend/<UTC day>/<owner>__<name>.json` in the control bucket: settled `usd` plus open reservations, updated by compare-and-swap as each run ends (a resumed session adds only its delta); `limits.dailyUsd`, default $20/day per repo, shared by builder and review runs (both hold their cap before a session starts, and a planner or builder gets it back if no session could exist) | 1 (simple) / 2 |
| Per-PR review budget | before a review starts, the dispatcher reserves `limits.reviewPerRunUsd` (default $2) in the PR's review ledger in the control bucket (compare-and-swap); refused if settled + reserved + per-run > `limits.reviewPerPrUsd` (default $8). Settled with the actual cost; a crashed run's hold stays counted until the owner clears it, or until `cleanup.yml` does once the PR is closed (ADR-0015 §13, ADR-0020) | 2 |
| Budget watcher | nightly, `nightly.yml` fails (GitHub emails the owner) on: cycle spend ≥ 80% of the $150 cap, a projection over the cap, a day ≥ 80% of the daily limit, `run.json` deltas drifting from the ledger, corrupt or unrecognized records, a reservation over 24 hours old, in a spend record or a PR ledger (ADR-0020). It reports; it stops nothing. A session killed mid-run leaves its hold, which it reports; what the session spent shows only in the Console, whose workspace limit is the hard cap | 1 |
| Kill switch | `globalhost pause` (owner's gcloud login) writes the public pause mirror, then `paused=true` in `state.json`; `globalhost resume` the same with `false`, restoring the mirror to paused if `state.json` fails. Dispatcher and MCP writes refuse while paused; running jobs aren't cancelled yet | 1 (minimal) / 2 |
| GCP | budget alerts + auto-pause; lifecycle rules on every bucket; AR cleanup policy on the function image repo; scale-to-zero everywhere | 1 |
| Orphans | nightly `cleanup.yml` (ADR-0020): preview tags and authorized domains of PRs GitHub says closed over an hour ago; review claims and empty ledgers a week after closing (a ledger with a review in it stays until P2-01c sets its retention); stale holds; finished Managed Agents sessions of repos not confirmed public (ADR-0022 §4: a failed deletion fails the job and is retried the next night, since the session is still listed). At most 20 changes a run, and it dry-runs until `CLEANUP_APPLY=true` and whenever the factory is paused. Images and screenshots age out by policy. Review stacks: not built | 1 (tags, domains, review state) / 2 (stacks) |
| Auto-fix cap | ≤ N auto-fix runs/day, never auto-merge | 4 |

## 7. Observability of the factory itself

Every run writes `run.json`. The nightly `nightly.yml` job (ADR-0020) aggregates them with the spend ledger into `gs://globalhost-control/metrics/<day>.json` and one rolling "Factory metrics" issue in the factory repo: runs by role, spend, $/run, redirects/PR, review $/PR and $/merged factory PR, per UTC day and per budget cycle (the 10th to the 9th), plus the budget watcher's findings and the cycle-to-date for the owner's Console check. The issue is public, so it holds aggregate numbers only: nothing agent-written, and every repo not confirmed public is `other`. Entire checkpoints link each commit to its agent session for later audit (ADR-0009).

## 8. What's deliberately not here (yet)

- A long-running orchestrator server. Phase 1–2 are event-driven via Actions. The first server is the MCP Worker (§2.8, ADR-0021), which the Phase 3 PWA reuses (ADR-0003).
- A database. State = GitHub + GCS objects.
- Merge queue (unavailable on free personal accounts; ADR-0006). The serializing "ship" action (rebase-onto-main, wait green, merge) covers solo-volume needs.
