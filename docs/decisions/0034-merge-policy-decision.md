# ADR-0034: The merge policy's own decision (shadow at L2, acting at L3)

- Status: proposed
- Date: 2026-12-03
- Builds: PLAN P2-01c, ADR-0015 §6–10 and §12
- Amends: ADR-0015 §6 (decisions are recorded on GitHub, not as a GCS run record), ADR-0020 (sets the retention of per-PR review ledgers), ADR-0025 (the ship job also records, and at L3 acts on, the policy's own decision), ADR-0028 §2 (the policy re-runs the guardrails engine itself; no new App)
- Relates to: ADR-0022 §2 (the token broker), ADR-0027 (review rounds), CLAUDE.md #3 and #6
- Numbering: written in parallel with other tracks; renumber on merge if 0034 is taken.

## Context

ADR-0015 lets a repo at autonomy L3 merge a factory PR without the owner, but only through trusted code that binds every input to one head SHA and fails closed. Until now the only merge path was P2-04's ship action: an owner's `factory:ship`, bound to the head, makes `globalhost/merge-policy` pass. Promotion to L3 needs evidence: 20 shadow decisions that agreed with what the owner then did (ADR-0015 §12). So the policy has to run, and be recorded, long before it may act.

Three inputs were not yet trustworthy enough for a merge decision:
- **Review verdicts.** A posted PR review is text anyone with write access can imitate. The review ledger in GCS (ADR-0015 §3, ADR-0020) is written only by the reviewer identity.
- **The guardrails result.** `globalhost/guardrails` is posted with a job `GITHUB_TOKEN`, which any workflow in the repo can also use. ADR-0028 §2 left two ways out: a new App, or the policy running the engine itself.
- **Provenance.** The planner/builder chain records whether a run read untrusted text, but the marker on the PR didn't say "clean" explicitly, so a missing field was indistinguishable from a clean run.

## Decision

1. **Shadow by default, everywhere.** The ship job (`globalhost-ship.yml`, job `merge`, the merge App's broker token) gains a `merge-policy` input: `off`, `shadow` (the template's value and the action's default) or `acting`. In shadow it computes the decision for every open same-repo factory PR (at most 10 a run, at most 3 final diffs, and a 4-minute budget that also kills a clone or guardrails child still running when it ends; that PR records nothing and is decided on a later run) and records it; it never merges, updates a branch or changes labels. It runs after the owner's ship sweep, so it never blocks or delays an owner's ship, and its errors are recorded on the PR as an escalation and logged, never failing the job.

2. **The decision is recorded on GitHub, as a neutral check `globalhost/merge-decision` from the merge App.** The summary is fixed text per reason. The machine record is the check's `external_id`: `v1:<merge|wait|escalate>:<acted|shadow>:<sha>:<fingerprint of the reasons>`. A record identical to the latest one on that head isn't posted again. This replaces ADR-0015 §6's "run record in GCS": GitHub keeps check runs with the commit, the merge App is the only identity that can post under its name, and the promotion count can be rebuilt from GitHub alone (CLAUDE.md #2). `summarizeChecks` ignores this check, as it does the merge App's own `merge-policy` check.

3. **One decision function in core, bound to one SHA and failing closed** (`decideAutonomousMerge`, `packages/core/src/merge-policy.ts`). Merge only when every input is known and clean:
   - a same-repo factory PR, open, not a draft, mergeable, CI and every other check passed on the head, factory not paused;
   - origin "owner" (the issue's text and every steering comment came from an owner; labels made directly by others don't count);
   - the factory-bot run markers on the PR form a complete chain and every run says `clean: true` (a run with no flag counts as unproven). `clean` means ADR-0015 §7's whole definition: no owner action through an App, no untrusted input seen, and no web, package or GitHub egress beyond the allowed set. Today the harness proves only the first (`runProvenance`); it records neither what untrusted text a session read nor what its egress reached. So the publisher writes `tainted` or nothing, never `clean`, and **every decision escalates until the runner records those two facts.** The promotion count can't start before then, because only a `merge` decision counts and none can be made;
   - the ledger's latest review run for this head has verdict "pass". A review of another head binds only if its recorded diff identity equals the one the policy computes itself for this head. The identity is exact: SHA-1 of `git diff-tree -r -z --raw --full-index --no-renames` from the merge base, so every touched path with its old and new mode and blob ID (`readDiff`, shared with the reviewer). Whitespace, binary and mode changes all change it, and so does a base that moved under a touched file; only a rebase that changed nothing carries. (`git patch-id --stable` ignores whitespace and mode changes, so it isn't used; ledger entries written with it never match.) A missing, corrupt or unreadable ledger, or a verdict other than pass, never merges. A review still running on the head, or on the head a carried review came from (an open ledger reservation), waits (`review-in-flight`);
   - fix rounds used are within `MAX_FIX_ROUNDS` and review spend within `budgets.reviewPerPr`;
   - no escalation trigger fires on the final diff, and no reviewer-addressed text appears in the added lines, commit messages, PR title or body;
   - the head didn't move while deciding (it's re-read last; a move records `head-moved` and waits).
   Any error records `escalate` with reason `error`. Every reason has an effect (`wait` or `escalate`) and fixed text; `escalate` beats `wait` beats `merge`.

4. **The policy re-runs the guardrails engine itself, so no new App** (ADR-0028 §2's second option). With the merge token it fetches the default branch and head into a bare repo (nothing checked out, no PR code run), computes the diff identity, added lines and commit messages, and runs the guardrails engine in the same child process `globalhost/guardrails` uses (heap limit, hard kill, no token). The parent recomputes `approved:*` approvals from its own evidence. The child also returns the policy facts from factory.yaml on the default branch: autonomy level, review budget, and whether every prod adapter declares itself release-safe. The final diff is computed only when it could change the outcome (nothing escalates yet, and the only waits are a review a patch ID might carry, or a branch that's behind).

5. **The escalation trigger constant** (`ESCALATION_TRIGGERS`) lists ADR-0015 §8's triggers with which component decides each one. A test checks it against the ADR's text, so adding a trigger to the ADR without the code fails the build.

6. **Acting needs all of these** (`actingBlocks`); otherwise the decision is recorded as shadow with the blocks listed:
   - the workflow file says `acting`;
   - factory.yaml on the default branch says `autonomy: L3`;
   - no open issue labelled `factory:demoted`, and the demotion state was read completely;
   - not the factory repo (`anlinguist/globalhost` never goes above L2);
   - every prod release adapter declares a build/deploy split, a staged rollout and automatic rollback through the new optional `DeployAdapter.releaseSafety()`. No adapter declares it yet, so no repo can act until P2-01d does;
   - no owner `factory:ship` on the PR (the owner's path wins).
   The factory repo is matched by name and by GitHub's repository ID, and an unknown ID counts as the factory repo.
   When acting it posts an intent record (`v1:merge:intent:<sha>`, same check name) and `globalhost/merge-policy` success on that head, merges with GitHub's `sha` precondition, and only then posts the `acted` record. The owner's ship posts its own `v1:ship:<sha>` record before it merges; no record, no merge, on either path. A failed merge turns the check to failure; if that update fails, a newer failing run of the same check is posted. An error escalation isn't cached: the next run decides the head again. A PR that's only behind is updated with `expected_head_sha`, and the new head needs a new decision.

7. **Demotion.** The release observer (`globalhost-release.yml`, now with `checks: read`) opens one `factory:demoted` issue when the release of a PR the policy merged by itself isn't confirmed live (failed, or still pending or unverified when the observer gave up), or when GitHub's revert branch (`revert-<n>-…`) reverts one. "Merged by itself" needs the merge App's bot as the merger and, from the merge App on the merged head, either the `acted` record (posted only after a successful policy merge) or the intent record with no ship record. An owner's ship always has its ship record, so it's never counted, even after an earlier policy attempt on the same head failed. If that can't be read, nothing is attributed and the observer logs it: an unreadable record must not turn an owner's ship into a demotion. Further incidents comment on the open issue. The issue counts while it's open whether or not it still has the label: the policy also reads every issue the observer opened (both lists paginated, up to 1,000 each), and one whose history shows the label, or that has the observer's title, is a demotion issue. The state is unknown (no acting) only if a list or history can't be read, or more than 100 untitled observer issues would need their history read. A closed one restores the level only if the last close was by an owner, directly (`performed_via_github_app` null); closing through the MCP server or by anyone else doesn't count.

8. **Promotion is counted from GitHub** (`promotionTally`): a shadow `merge` decision whose PR the owner then merged at that SHA is an agreement. Every miss needs one of the closed `miss:*` labels, and any `miss:security` blocks promotion. 20 agreements and labelled misses make a repo eligible; the owner still raises `autonomy` by a reviewed PR.

9. **Ledger retention.** A ledger that records reviews is deleted by `cleanup.yml` 30 days after its PR closed (`REVIEW_LEDGER_RETENTION_DAYS`), at most 5 a night so a backlog can't trip the change cap. The policy reads ledgers only for open PRs, the promotion count reads GitHub, and the archived review records a ledger indexes age out of the runs bucket in 30 days anyway. A ledger with an open reservation, or a corrupt one, is still never deleted.

10. **Reading the ledger needs a GCP identity in the ship job.** An optional `google-github-actions/auth` step runs only when the repo variable `GLOBALHOST_MERGE_POLICY_WIF_PROVIDER` is set. Without it there are no verdicts and every decision escalates, which is safe. The identity must be read-only on that repo's `reviews/<repo>/` objects in `globalhost-control`. It isn't created by this change.

## Consequences

- Nothing changes in any repo until the owner updates its installed ship workflow; even then it only records. No repo can act until P2-01d declares release safety, a repo is at L3 by a reviewed factory.yaml change, and its workflow says `acting`.
- CLAUDE.md #3 and #6 now name the second writer to the default branch: the merge workflow, merging only a head the policy or the owner approved, pinned to that SHA.
- The ship job does more work per run: one bare fetch and one guardrails child per undecided factory PR, at most 3 a run and no new PR after 4 minutes, after the owner's ships. No new paid resource; the ledger read is a few GCS reads.
- Without the ledger identity, shadow decisions all escalate, so the promotion count can't start until the owner creates it.
- Until the runner records untrusted input and egress per run, the policy escalates every PR: shadow records show what else it would check, but no `merge` decision, so no promotion. That's the next piece of work before any L3.
- A policy merge is attributed by its intent record even if the `acted` record couldn't be posted afterwards. An owner's ship carries a ship record, so it's never read as a policy merge.
