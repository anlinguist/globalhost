# ADR-0027: The reviewer reads the owner's steering, and the owner can send its findings to the builder

- Status: accepted
- Date: 2026-12-03
- Builds: ADR-0015 (§2 what the reviewer reads, §6 fix rounds, §7 structured fields only), ADR-0018 (the shadow reviewer)

## Context

Two gaps keep the review → builder loop from closing (PLAN P2-01).

**The reviewer judges against an incomplete spec.** It gets the issue's title and body and nothing else. The owner often changes scope after filing the issue, by commenting on the factory PR, and the builder follows those comments. The reviewer then reports the change the owner asked for as a mismatch. In numu-know #58 the owner steered the change app-wide, and the review escalated "scope beyond home page". The approved plan wasn't passed either, though ADR-0015 §2 lists "the spec and plan".

**Findings go nowhere.** A review with fixable findings ends at the posted review. The owner has to restate the findings as a steering comment, and copying the reviewer's words into a comment passes reviewer text, which may quote injected diff text, to the builder as if the owner wrote it. ADR-0015 §7 forbids exactly that: findings reach agents as structured fields only.

## Decision

1. **Steering is spec.** The reviewer's task gets the owner's steering comments on the PR, oldest first, next to the issue and the approved plan:
   - **What counts.** The comments the trust gate would act on: an owner ID, actor type `User`, not starting with `>`, no `[no-factory]` (core `isSteeringText`, `ownerSteeringComments`). Never the factory bot's comments, another App's, or a non-owner's. Comments the owner made through the `globalhost-owner` App count, and taint the review (`steering-via-owner-app`).
   - **How it's shown.** Each comment is fenced like the issue (`source="owner-steering"`). It's the owner's text, but for a review it's data to compare with, not direction. The task says, outside the fences, that a change the owner asked for in steering isn't a `spec-mismatch` or scope creep, and that a later comment overrides the issue and the plan. The prompt builder checks the author again and drops anything that isn't an owner's.
   - **Edits.** GitHub lets a write collaborator edit anyone's comment, and REST shows only the author. A comment whose `updated_at` differs from its `created_at` is checked over GraphQL (`lastEditedAt`, `editor`), and kept only if it wasn't edited or an owner (`User`, by ID) edited it last. One that can't be checked is left out. The same holds for the plan.
   - **Bounds.** The harness reads the PR's newest 300 comments (from the last page back), since a later comment overrides an earlier one. When the PR has more, `inputs.json` records it and the task says older steering may be missing. Of what's read, at most 50 comments and 20 000 characters go in; the oldest are dropped first.
   - **Not scanned.** The reviewer-text scan doesn't cover owner text.
2. **The approved plan is spec too.** It's the plan the build followed: the factory bot's latest planner comment on the issue made before the PR was opened, with the run marker removed. The issue keeps `factory:planned` after the PR opens, so an owner's later reply on it resumes the planner and posts a plan nobody approved; that one is never used. Builds and planner runs on an issue share its concurrency group, so no plan can land between the build's start and the PR. It's planner-written, so it's fenced and scanned like the PR body. `inputs.json` records the comment IDs the reviewer got with the sha256 of the text it got (a comment can change later), and the IDs left out as edited.
3. **An owner-triggered fix round: `factory:fix-review`.** An owner applies the label to a factory PR. The dispatcher resumes the builder session for one normal round on the findings of the review of the PR's current head, then removes the label (also when it refuses, so it can be applied again). The installed `globalhost.yml` triggers on `pull_request_target: labeled`. The trust gate passes the label only from an owner (`User`, by ID) on a same-repo `factory/issue-<n>` PR. The dispatch job then checks, with its own reads:
   - the PR is open, opened by the App, into the default branch, for that issue;
   - the label is on the PR now, and the newest event that applied it was an owner's;
   - the factory bot posted a review for the current head. Its marker only locates the record: findings come from the record archived in GCS at that run's path, which must name the same run and head (ADR-0015 §3);
   - the review completed, didn't trip the reviewer-text scan, didn't report `reviewer-manipulation`, and has a finding outside `meta`;
   - the pause switch, today's budget, a builder slot and a resumable builder session, as for steering.

   Any failure gets a fixed-text comment and nothing runs. The label is removed however the job ends, once it starts. A queued job GitHub cancels before it starts never runs: when a newer owner event on the same PR (a steering comment, another label) queues behind a running round, the job concurrency group keeps only the newest pending job. Then the label stays on with no comment, which means it wasn't acted on; the owner removes and re-applies it. The dispatcher doesn't clear such a label from another job, since that job can't tell it from one whose own job is still queued.
4. **Structured fields only.** The builder gets, per finding: `id` (`R<n>`, the number the posted review shows), `area`, `category`, `code`, `severity`, `file`, `line`. Each one is revalidated against a strict schema (`FixFindingSchema`) where it's built and again where the message is written. They go in as JSON lines, unfenced, so the round isn't tainted (ADR-0015 §7). The reviewer's `title`, `detail` and `summary` are never passed. `title` is free text the reviewer writes, and can quote the diff, so passing it would break §7. `code` is the reviewer's short identifier, and it's dropped if it trips the reviewer-text scan. The round is archived as `fix-review.json` next to the turn it drove. A label applied through the owner App taints the round (provenance `label`).
5. **Identities.** The dispatch job now also runs for `pull_request_target`:
   - the token broker's dispatch allowlist adds that event;
   - the dispatcher's Anthropic federation rule needs `pull_request_target` in its `event_name` CEL (owner, in Console);
   - each repo's dispatch principal can read its own review archives. For a lowercase repo name that's already covered by its run prefix. For a name with capitals, a read-only grant on the lowercased `reviews/` prefix is added, with no create.
6. **Planned later: automatic fix rounds.** Once reviewer evals (P2-01b) show the reviewer's findings are accurate enough, trusted code will start a fix round itself after a `changes` review: at most one per head, with the same gate and payload, inside ADR-0015 §6's limit of two fix rounds per PR. Until then a fix round needs the owner's label: a wrong finding sent automatically costs a builder round and can push the change the wrong way.

## Consequences

- The reviewer stops escalating scope the owner asked for. A steering comment newer than the head may name work the head doesn't have yet. The reviewer reports that like any other gap.
- An owner who disagrees with a finding steers by comment, as before. A fix round fixes every non-meta finding that passes the checks, and the builder is told to explain in its report why it skipped any finding it thinks is wrong.
- **Owner steps per repo:**
  - create the `factory:fix-review` label;
  - commit the updated `globalhost.yml`;
  - add `pull_request_target` to the dispatcher federation rule's `event_name` CEL;
  - `pulumi up` for the broker allowlist (and the read grant, for repo names with capitals).
- The dispatch job's concurrency group moves from the workflow to the job. Runs for other PR labels or comments, which the gate drops, no longer queue in the group or push out a run that's waiting there.
- **Cost:** a fix round is one builder turn under `limits.perRunUsd`, counted against `dailyUsd` like steering. No new paid resource.
