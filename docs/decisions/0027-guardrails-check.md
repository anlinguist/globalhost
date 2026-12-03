# ADR-0027: Running the guardrails engine as a check

- Status: proposed
- Date: 2026-12-03
- Builds: ADR-0015 §8–10 (triggers, `approved:*` semantics), PLAN P2-03 slice 1 (the pure engine)

## Context

P2-03's first slice put the guardrails engine in core (`evaluateGuardrails`, `evaluateApproval`) with nothing running it. Slice 2 runs it on every factory PR head and posts `globalhost/guardrails`, in shadow mode. Four things needed deciding: where it runs, which identity posts the check, how a hostile lockfile is kept from stalling or crashing the run, and which owner list a label is judged against.

## Decision

1. **Its own workflow, `globalhost-guardrails.yml`.** Not a job in `globalhost-review.yml` or `globalhost-ship.yml`: it needs other triggers (every new head and every `approved:*` label change, not CI completion or `factory:ship`), it has no environment, budget or claim, and its concurrency is per PR, newest wins. It runs from the default branch on `pull_request_target` (plus `workflow_dispatch`), checks out nothing, and fetches the default branch and the PR head into a bare repo as git objects (runner `createReviewBundle`, hooks off). Files are read with `git cat-file` by the blob IDs `git diff --raw -z --no-renames` lists, so modes are exact and a symlink is never followed.

2. **The job's `GITHUB_TOKEN` posts the check, for now.** Permissions: contents, pull requests and issues read; checks write. The factory App has only `checks: read`, and the merge App's key is reserved for the ship job (ADR-0025), so either App would need an owner change and a broker job for a check nothing requires yet. The consequence is that the check comes from GitHub Actions, so any workflow in the repo whose token holds `checks: write` could post one with the same name. **Before any ruleset requires `globalhost/guardrails`,** either the check moves to an App identity the ruleset pins, or (preferred, P2-01c) the merge policy runs the engine itself in the ship job and doesn't trust a posted check at all.

3. **The engine runs in a child process.** `globalhost dispatch guardrails-eval` is started by the step with `--max-old-space-size=1024`, a 5-minute SIGKILL and an environment of only `PATH` and `HOME` (no token). It reads factory.yaml from the default branch's tip, lists the diff and runs the engine; JSON in, JSON out. A non-zero exit, a signal, the timeout, more than 4 MB of output, or an answer that isn't a valid report (strings limited to the engine's fixed text and safePath/safeText charsets) is a failed check with fixed text. The parent recomputes the verdict and ignores an approval on any class outside `CLEARABLE_CLASSES`.

4. **Owners are the intersection.** A label counts only from an ID written in the workflow file (`owner-ids`, which no App can edit) that factory.yaml on the default branch also lists. Neither source alone can add an owner.

5. **Binding labels to the head.** GitHub's issue events don't record the head. The step dates the head's push from the repository activity API (`headPushTime`, as the ship action does) and binds a label event to the head only if it came strictly after that push. The PR is re-read after the events are; if the head moved, this run fails its check and the new head's run decides. Without a push record, or with a label history longer than five pages, nothing clears.

6. **A label made through an App never approves.** An `approved:*` event whose `performed_via_github_app` is set, or missing, has no actor for the engine, so it can't be an owner's. The MCP server isn't allowed to add `approved:*` labels (ARCHITECTURE permission table); this makes a compromised Worker unable to clear a guardrail too.

## Consequences

- Product repos get a fourth installed workflow. No new identity, secret, broker job or paid resource.
- Shadow mode: nothing reads the check. P2-01c decides whether the merge policy re-runs the engine or trusts an App-posted check (decision 2).
- The base branch moving doesn't re-run the check; the merge base it used is the one at the last head or label event.
- Each run clones the default branch and the PR head with full history, as the reviewer does; fine at numu-know's size, revisit with a shallower fetch for a large repo.
