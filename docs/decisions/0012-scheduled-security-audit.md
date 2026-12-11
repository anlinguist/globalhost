# ADR-0012: LLM security audit (Actions now, runner later)

- Status: accepted; amended 2026-10-28 to run on demand only, after the first real run was much slower and costlier than expected; amended 2026-12-11 for the unit-review version of the skill (see the end).
- Date: 2026-10-28

## Context

Audit run-1 (2026-10-28, Cloudflare's `security-audit` skill, quick profile) found no confirmed vulnerabilities. It produced hardening notes and, while it ran, caught live-product details in the public docs. The owner wants the audit to be part of CI and of the factory process.

Constraints:
- **This repo is public.** Actions logs and artifacts are world-readable, so audit output must never reach either. Findings go only to private `globalhost-ops` (ONBOARDING §8).
- **Secrets live in GCP Secret Manager** (CLAUDE.md #5), and fewer secrets is better.
- **Agents hold no write credentials** (CLAUDE.md #3).
- **Auth and billing (ADR-0004).** Unattended runs bill to the linked Console org, which the monthly credit covers (since ADR-0014, always through WIF, never an API key). `anthropics/claude-code-action` usage isn't covered, so it is not used.
- **No runner yet.** The factory runner (ADR-0011, Cloud Run Job or Managed Agents) doesn't exist until P1-05.

## Decision

1. **Vendor the skill** at `skills/security-audit/`.
   - It is unmodified, MIT notice kept.
   - Its provenance is in `SOURCE.txt`.
   - Updates are a reviewed copy of a pinned upstream commit.
   - It is excluded from ESLint so it stays byte-for-byte.
2. **Interim host: GitHub Actions.**
   - Workflow `.github/workflows/security-audit.yml` runs only on `workflow_dispatch`, only on `main`. There is no schedule. The owner runs it before releases, after large or security-relevant changes, or when it seems worth it.
   - It runs the `claude -p` CLI. The binary comes from the npm registry tarball, pinned by SHA-256 and at least 14 days old.
   - Run settings: quick profile, model `claude-opus-5-5`, `--max-budget-usd 15`, 60-minute job timeout.
   - **Containment is enforced by the CLI and the filesystem, not by the prompt.** The first real run showed that `--allowedTools` alone denies nothing that's missing from the list. So the agent runs with:
     - `--restricted`: settings files are ignored, file tools are confined to the working directories, and writes to git and settings files are blocked;
     - `--tools Bash,Read,Write,Edit,Glob,Grep,Agent`: no web or other tools;
     - `--permission-mode dontAsk`: any Bash command not on the allowlist is refused, including chained ones;
     - the allowlist itself: the skill's two validators, `mkdir` and `ls`.
   - **No git command.** Allowlist rules match command prefixes, and several options of "read-only" git subcommands write files or run programs (`--output`, `grep -O`, `--ext-diff`). Trusted code exports the history as text before the agent starts (commit log with changed files, full patch log capped at 20 MB, file list), and the agent reads that instead.
   - The checkout, the skill copy, the git export and the prior run are `chmod -R a-w` before the agent starts. The output directory is the only writable path.
   - The agent reads `SKILL.md` directly, because `--restricted` doesn't load user skills.
   - These behaviors were verified locally before adoption: an unlisted command, a chained command, a write outside the allowed directories, a write into the read-only checkout or skill, and an edit to `.git/config` were all refused.
   - The prompt also tells it to execute no target code. The runner can't provide the skill's OS-sandbox limits, so runs are source-only.
3. **Two jobs, two identities**, both via keyless Workload Identity Federation (pool `github`, provider pinned to owner ID, repo ID, `anlinguist/globalhost` and `refs/heads/main`). Each service account trusts only tokens whose `environment` claim is its own GitHub environment.

   | Job | Environment | SA | Can |
   |---|---|---|---|
   | `audit` (runs the agent) | `security-audit` | `globalhost-auditor` | read the report bucket; create objects only under `globalhost/runs/` (no delete or overwrite); no secrets |
   | `publish` (no checkout, runs no repo code) | `security-audit-publish` | `globalhost-audit-publisher` | read the report bucket; read `globalhost-ops-issues-token` (fine-grained PAT: Issues RW on `globalhost-ops` only) |

4. **Anthropic auth is Workload Identity Federation, not an API key.**
   - A Console service account (`security-audit`) is a member of the `globalhost-runners` workspace only.
   - Its federation rule (`globalhost-security-audit`) matches:
     - issuer `https://token.actions.githubusercontent.com`;
     - audience `https://api.anthropic.com`;
     - the exact subject `repo:anlinguist@47403803/globalhost@1437394155:environment:security-audit`. GitHub uses immutable, ID-qualified subjects for this repo.
     - claims `repository_owner_id=47403803`, `repository=anlinguist/globalhost` and `ref=refs/heads/main`;
     - a CEL condition limiting it to `schedule` and `workflow_dispatch` runs of `.github/workflows/security-audit.yml`.
   - Scope `workspace:developer`, token lifetime 600 s.
   - The CLI exchanges the job's GitHub OIDC token itself. A background loop rewrites the token file every 4 minutes, because GitHub tokens last about 5 minutes and each can be exchanged once.
   - Org, rule, service-account and workspace IDs are repo variables. They are identifiers, not credentials.

   Blast radius: the agent can mint tokens of about 10 minutes for that workspace while the job runs (capped by its spend limit), and it can use the auditor SA, which can only add reports. It can't reach the publisher identity, because its job's `environment` claim is `security-audit`. The run leaves no long-lived credential to steal.
5. **Output.**
   - Agent output goes to files, never to the log.
   - Files upload to a private bucket, `gs://globalhost-factory-audit-reports/globalhost/runs/<UTC timestamp>-<sha>-<nonce>/audit/`. The random nonce is chosen before the agent starts and never given to it, so a run can't pre-create objects under a later run's name (the auditor SA can create anywhere under `runs/`). It has public-access prevention and a 180-day delete rule.
   - The publisher files `REPORT.md` as an issue in `globalhost-ops`, or a "FAILED" issue if no report was produced.
   - Each run gets the previous run's files for the skill's prior-run comparison. The previous run is named by `globalhost/published/latest`, a pointer only the publisher can write (an IAM condition scoped to that one object). The publisher updates it only after filing a run that produced a report. The audit job checks the pointer against a strict format and treats a missing or malformed pointer, or a failed fetch, as "no prior run". A run can't choose what later runs treat as prior by planting objects.
   - `publish` also runs when the audit job fails, so failures still file an issue. It files `REPORT.md` and advances the pointer only when the audit job, including its upload, succeeded; otherwise it files a "FAILED" issue and leaves the pointer alone.
6. **Cost.** Each run is capped at $15 (raised from $10 after two quick runs hit it and one skipped candidate validation). Runs are on demand, so spend is whatever the owner chooses, within the $150 `globalhost-runners` workspace. The run cap is above ADR-0004's $4 per-run default, on purpose: an audit is one large reviewer-class run. The bucket costs cents. No other paid resources.
7. **Later.**
   - Once the runner exists (P1-05+), the audit becomes a factory role run by the runner, and this workflow is retired.
   - The assessor (P1-08) runs a full audit when onboarding a product. Product findings go to that product's own private destination, never to a public repo.
   - Infra moves from `infra/bootstrap/security-audit.sh` to Pulumi in P1-04.

## Consequences

- **Owner setup, once:**
  - run `infra/bootstrap/security-audit.sh`;
  - set the repo variables it prints;
  - create the GitHub environments `security-audit` and `security-audit-publish`, both limited to `main`;
  - connect the Anthropic workload (decision 4) and set its four repo variables;
  - add the `globalhost-ops` token value.

  Until then the workflow fails at authentication and does nothing else.
- **Manual pin bumps.** The Claude Code and CI tool pins (`env:` in the workflows) aren't Renovate-managed. Bump them by hand: new URL, plus the SHA-256 checked against the publisher's checksum or the registry integrity.
- **Not continuous.** An on-demand audit only sees the commit it runs on. Per-PR gates stay deterministic: zizmor, actionlint, gitleaks, ESLint boundary.
- **Billing.** Federated tokens bill to the workspace like an API key, so usage should draw on the linked credit the same way (ADR-0004). Check this on the Console usage page after the first run.
- **Prompt injection.** The agent reads repo content that only the owner can merge to `main`. Even so, a hijacked run can only spend up to its cap and add a report. It can't edit the repo, publish, or reach the ops token.

## Amendment 2026-12-11: unit review

Upstream rebuilt the skill (commit `b76cf16`, 2026-12-09). Its default full audit is now **unit review**: a script splits the repo into units of about 12 files, one read-only reviewer reads each unit, and scripts merge the results, write the second-check and cross-unit prompts, and join everything into `FINAL-REPORT.md`. The six-phase audit this ADR ran is now for reproduced findings only, which a source-only run can't give. So:

- **Vendored** `b76cf16`'s `skills/security-audit/` byte-for-byte, with LICENSE. Upstream's `bench/` isn't vendored. Every file was read first. Nothing is obfuscated, and there is no `eval` and no dependency beyond Node builtins. The scripts that matter:
  - `plan-units`, `merge-units`, `cross-unit` and `final-report` (unit review) and `advise` (the plan) start only `git` (fixed subcommands, no shell, on `--repo`). They make no network calls and read no tokens. But **they write wherever `--out`, `--sarif` or `--check-packets` points** (`merge-units` also deletes `check-NNN.md` there), they copy files named by `--instructions`, `--threat-model` or `--org-context` into prompts, and the repo config on `--repo` can make git run programs (`core.fsmonitor`, textconv).
  - `delegate/run-agents.cjs` starts agent processes, or any command line with `--harness command`. `deps/scan-deps.cjs` uses the network (OSV, registries) and unpacks archives. `diff-review/build-packet.cjs` and `gate.cjs` (diff review) write and delete at any path. `delegate/omp-source.py` is an Oh My Pi tool. The agent can run none of these.
- **The run**:
  - It runs unit review, the second check of every finding, cross-unit round 1 with its second check, and the final report. The other passes are skipped: the dependency check and dependency parsers use the network; round 2, lifecycle, entry-point, history, variant, chain and the second unit pass add cost. `FINAL-REPORT.md` names them as not run.
  - Reviewers are `general-purpose` subagents (Agent tool) under the same CLI permissions.
  - Trusted code copies `FINAL-REPORT.md` to `REPORT.md` for the publisher.
  - The vendored skill is left out (`--exclude skills/security-audit`). Its `THREAT-MODEL.md` is upstream's guide, not this repo's threat model, and `plan-units` would otherwise pick it: trusted code picks the threat model with the skill's own rule, the vendored copy left out, and passes `--threat-model <path>`, or `--no-threat-model` when there is none.
  - The next run's prior is the last run's `report/baseline.json` (`--baseline`, every unit reviewed again, finding ids kept).
- **Cost and time.** `advise` counts 54 units: about 65 agents and 1-2 hours. Hence `--max-budget-usd 100`, `--effort medium` (upstream recommends `high` for depth; `medium` cuts the cost) and a 180-minute job timeout, up from $15 and 60 minutes. The cap is a guess: check the Console after the first run, and lower it, or use `--scope`, if that run was much cheaper.
- **GCP credentials are gone while the agent runs.** The auditor SA is authenticated only to fetch the prior run. Its credentials file (which `google-github-actions/auth` writes into the checkout) and gcloud's token cache are deleted before the agent starts, and the agent's environment has no `GOOGLE_*`/`CLOUDSDK_*` variables. The upload authenticates again after the agent ends. The agent keeps only the GitHub OIDC request token that Anthropic WIF needs (decision 4).
- **Containment is otherwise unchanged.** Still `--restricted`, the same `--tools`, `dontAsk`, no git command, a read-only checkout and skill, and the output directory as the only writable path. The allowlist loses the two six-phase validators and gains exactly one entry:
  - `Bash(node <checkout>/.github/scripts/audit-skill.mjs:*)`. This is a wrapper in the read-only checkout and the agent's only way to run a skill script. It refuses:
    - any step other than `advise`, `plan-units`, `merge-units`, `cross-unit` and `final-report`;
    - any argument that, read as a path (symlinks resolved), falls outside the checkout, the output directory, the git export, the prior run or the skill copy;
    - any `--out`, `--sarif` or `--check-packets` outside the output directory;
    - any `--repo` other than the checkout;
    - a run from any working directory but the checkout. The scripts resolve some paths against `--repo` and others against the working directory, so both must be the checkout. `advise` and `plan-units` get `--repo <checkout>` added when it's missing.
  - It then starts the script with a fixed environment. That means no inherited token (the job's `ACTIONS_*` variables), no global or system git config, `core.fsmonitor=false`, `safe.bareRepository=explicit`, and `GIT_CEILING_DIRECTORIES`. So git reads only the checkout's own config, which `actions/checkout` wrote and the workflow made read-only.
  - The wrapper takes its roots from `security-audit-paths.json`, beside the checkout. The workflow writes that file before the agent starts and makes it read-only. The wrapper never reads the roots from its arguments or its environment.
  - `infra/factory/test/audit-skill.test.ts` tests each refusal.
  - Residual notes from review are tracked in globalhost-ops.
- **Verified locally** against this repo, without a model: `advise` and `plan-units` ran through the wrapper. The wrapper refused an agent-written `--repo`, a `--sarif` outside the output directory, `scan-deps`, `..` and a symlink out of the checkout, and the script's environment no longer held the job's `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. The CLI checks (an unlisted command, a chained command, `node <skill>/…` called directly, a write outside the output directory) need a model call. Check them on the first run (below).
- **First run.** Read `claude-result.json` and `claude-stderr.log` in the bucket. Every `audit-skill: refused` line and every denied tool call should come from a step the prompt didn't allow. `tmp/` and the step outputs should be the only new paths under the output directory. Nothing should appear outside it.

