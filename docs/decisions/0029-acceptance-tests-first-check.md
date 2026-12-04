# ADR-0029: Trusted code checks acceptance-tests-first, in a credential-free CI job

- Status: proposed
- Date: 2026-12-03
- Builds: ADR-0015 (verdicts from the harness, not the agent's word), ADR-0011 (bundles in, bundles out)

## Context

PLAN P2-02: the builder's first commit must contain only tests that fail on the base. The builder prompt already asks for this, but the agent's word isn't evidence (ADR-0015 §3). Trusted code has to check it.

The plan text said the publisher would run the tests on the base. It can't: the publisher holds the publish-scoped App token, and the tests are agent-written code (CLAUDE.md #3). Running them in the dispatcher job, even in a subprocess, puts untrusted code next to a write credential and the job's OIDC token.

## Decision

1. **Where it runs.** A separate installed workflow, `globalhost-tests-first.yml`, on `pull_request` for same-repo `factory/issue-<n>` PRs into the default branch. Its one job is named `globalhost/tests-first`, so its conclusion is the check. No secrets, no environment, no OIDC, no repo variables; `contents: read` for checkout only, with `persist-credentials: false`. This is the same posture as the product's own CI, which already runs the PR's code. The factory step comes from the action pinned by SHA. The workflow file comes from the PR's merge ref, but `.github/**` is in the immutable baseline, so the builder can't change it.

2. **What is trusted.** `factory.yaml` and each part's detection are read at the PR's base commit (`pull_request.base.sha`, the default branch). The history is read with git before any PR code runs. The verdict comes from exit codes the factory process sees.

3. **What it checks** (`globalhost dispatch tests-first`; pure logic in core `tests-first.ts`, commands from the profile):
   - The **first commit** is the oldest commit on the head's first-parent chain that the PR base can't reach. A later merge from the default branch doesn't change it; a merge as the first commit is refused.
   - Each changed path belongs to the **most specific part** that contains it (a nested part beats a root part listed first). Every file the first commit changes (no rename detection) must match its part's **test globs**, in every lexical form of its path, and at least one test file must be added or changed. Test globs come from the profile's optional `testsFirst(part)` hook, which also gives the install and test commands. Files of a part whose profile has no hook are out of scope; a first commit touching only such parts is `not-applicable`. Core names no runner or language (CLAUDE.md #1).
   - The **base** is `git merge-base <PR base> <head>`, what the PR actually merges into, not the first commit's own parent. Otherwise a builder could start the first commit from an old commit that predates behaviour already on the default branch, merge the default branch afterwards, and get a pass for tests that drove no change.
   - Before any PR code runs, every test file the first commit added or changed must still exist at the head (`tests-removed-at-head` otherwise).
   - Then, for each part whose tests changed, install and test run on the merge base with only the first commit's test changes applied (`git checkout <first> -- <tests>`, its deleted tests removed; must **fail**), on the plain merge base (must **pass**: if the base already fails, a failure proves nothing) and on the PR head (must pass). Each phase runs only when the one before it gave the expected result. An install failure or a timeout is reported as itself, never as a test result.
   - The test command is **resolved at the base**: web-app runs the base `package.json`'s `test` script text (with `node_modules/.bin` of the part and its ancestors first on PATH), not `<pm> run test`, which would read the head's `package.json` in the head phase. What that text runs — the runner's config, include globs, other scripts it calls, the test files' imports — is still the tree under test, and so agent-controlled at the head. The check doesn't try to close that: the head-presence check stops dropped tests, and the reviewer's revert-the-fix check (P2-01) covers a weakened runner or weakened tests.
   - *Amended 2026-12-03: the runner is pinned.* Each spec also lists `runnerFiles`, repo-relative globs for every non-test file that decides what install and test run and how they report (web-app: every `package.json`, lockfile and package-manager config or hook directory, the usual runners' config files including `vite.config.*`, and each file the base's test script names). Before any PR code runs, the step compares those files' git mode and object id at the merge base and the head; any added, removed or changed one fails the check closed as `runner-changed`, with the paths. So the head phase runs the merge base's runner on the head's tests and implementation. A wildcard match inside a part's test files (a fixture's `package.json`) is the tests' own; a file named outright is always compared. A factory PR that changes dependencies or runner config now reads `runner-changed`: such changes already need the owner (the dependency guardrail), and belong in a PR of their own. What stays open is what the tests import: the implementation runs inside the runner and could still tamper with it, which the reviewer's revert-the-fix check covers.
   - Commands run with `bash -c` in their own process group (killed at the per-command limit, 15 minutes by default) and an environment holding only `PATH` (the product's toolchain, captured before the factory action adds its own Node), `HOME`, locale, `CI=true` and the profile's non-secret env. The whole check has its own deadline (`total-minutes`, 80 by default) below the job's `timeout-minutes` (90), so a slow suite is reported as `timeout` instead of a cancelled job with no summary.

4. **How a violation is reported.** One code from a closed list (`TESTS_FIRST_CODES`), fixed text per code, and for `first-commit-not-tests`, `tests-removed-at-head` and `runner-changed` the offending paths through `safePath` in code spans (at most 20). Written to the job summary and as one workflow-command annotation. Nothing agent-written reaches either except those encoded paths.

5. **It doesn't block merging yet.** No ruleset requires `globalhost/tests-first`, and the ship action's `ci-checks` shouldn't list it. The merge policy (P2-01c) can read it later as one input; making it required is a later decision.

6. **No test command, no check.** A part whose profile returns no spec (web-app: no `test` script) is left out. With no part left the check passes as `not-applicable`. numu-know has no `test` script today, so it's `not-applicable` there until one is added.

## Consequences

- The check is evidence, not a security boundary. The builder writes both the tests and the code, so it can always write a test that fails on the base for a shallow reason. What the check stops is the common failure: tests written after the code, tests that never fail, or implementation in the "tests" commit. The reviewer's revert-the-fix rule (P2-01) is the deeper check.
- PR code runs in the same job as the factory step. It can't read a credential (there's none to read). It could tamper with the checkout or the later phases, or print workflow commands (fake annotations, `stop-commands`) like any CI code can. Since the builder already controls both the tests and the code, that buys it nothing a shallow test wouldn't. The job's conclusion, not the annotation, is the result.
- CI cost: up to three installs and three test runs per push to a factory PR. Free on public repos; on private repos it counts against Actions minutes (P2-11).
- Acceptance tests that only the Playwright smoke step runs read as `tests-pass-on-base` for web-app, because the check runs the `test` script only. Builders put acceptance tests under the test command, or the owner reads that result as expected.
- `globalhost install` (when it exists) renders the template; the owner edits its toolchain steps to match the product's CI.
- Profiles that want the check implement `testsFirst`. Core's `classifyFirstCommit` and `judgeTestsFirst` are shared.
