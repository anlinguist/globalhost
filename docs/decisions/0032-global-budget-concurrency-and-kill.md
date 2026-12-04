# ADR-0032: A global daily budget, per-repo concurrency, and a kill switch that stops running sessions

- Status: proposed
- Date: 2026-12-03
- Builds: PLAN P2-05 (full cost controls)
- Amends: ADR-0022 §3 (per-repository principals now share one object prefix, the global ledger), ADR-0020 ("a session holds its cap before it starts": the hold is now also the admission check), ADR-0021 §7 (pausing now also stops running sessions)
- Relates to: ADR-0004 (budget), ADR-0014 (keyless Anthropic auth), ADR-0015 §13 (per-PR review budget)
- Numbering: other tracks may add ADRs in parallel; renumber on merge if 0032 is taken.

## Context

What existed before P2-05: a per-repo daily budget (`limits.dailyUsd`, numu-know raised to $30), a per-PR review budget (`limits.reviewPerPrUsd`, ADR-0015 §13), a per-repo builder cap (`maxConcurrentBuilders`, lock objects), cost ledgers in `gs://globalhost-control`, the nightly budget watcher (ADR-0020), and a kill switch (`globalhost pause`, ADR-0021 §7) that refused new runs and MCP writes. Gaps:

- **No limit across repos.** Each repo could spend its full daily budget on the same day; only the Console workspace limit capped the total.
- **The per-repo check raced.** The dispatcher read today's spend, then later added its hold: two jobs starting together could both pass on the last dollars.
- **Planners had no concurrency limit.** Only builders took a slot.
- **Pausing didn't stop anything already running.** A session ran on to its own budget or timeout.
- **No way to see spend against limits** short of reading bucket objects or waiting for the nightly issue.

The dispatcher and reviewer of each repo run as their own principal, which can read only that repo's objects (ADR-0022 §3). So no job can add up other repos' spend records, and a global check needs a shared object.

## Decision

1. **Admission is one compare-and-swap per ledger, made just before a session starts.**
   - *Per repo:* `admitDispatchRun` replaces the old unconditional hold. In one write on today's `spend/<day>/<repo>.json` it refuses if `limits.maxConcurrentRuns` live planner/builder holds are already there, or if settled + open holds + `perRunUsd` would pass `dailyUsd`, and otherwise adds the hold. Exactly at the limit is allowed. Arithmetic is in micro-dollars. A corrupt record refuses (it throws). The early read-only check stays, for a quick refusal before the GitHub reads.
   - *Global:* `budget/days/<day>.json` lists every session admitted that UTC day, from every repo: its hold (`heldUsd`) until it settles, then its cost (`settledUsd`). `admitGlobal` refuses if settled + open + the new hold would pass the global daily budget, or if the day already has 1000 entries. Planner and builder runs admit on it after their repo record; reviews after their PR ledger and repo record (`reserveReview`). A refusal at any step gives back what earlier steps took. A run settles on the global ledger when it settles on its repo record, on the day it was admitted, and gives its hold back when no session could exist.
   - Generation preconditions serialize concurrent starts: two jobs can't both take the last place or the last dollar.

2. **The global budget is the owner's, in the control bucket.** `budget/limits.json` (`{ version: 1, dailyUsd }`, $0.01–$1000), written only with the owner's own gcloud login: `globalhost budget set-global <usd>`. Jobs only read it. With no object, the default is **$60/day**, above any one repo's limit today (numu-know's $30 plus another repo at the $20 default still fit), so nothing that works today is refused by default. Corrupt limits, or any read error other than 403, refuse every run (fail closed). How a read failure is treated depends on `GLOBALHOST_GLOBAL_BUDGET`, set in the job's env:
   - **`required`** (the templates' value; set after `pulumi up`): a 403, a missing object or any other read error refuses the run. The owner must have run `pulumi up` (the grants) and `globalhost budget set-global` (the object) before installing templates with it, and a grant removed later stops runs instead of turning the check off. A value other than unset or `required` is an error, so a typo can't disable it.
   - **unset** (workflows installed before this ADR): a 403 means the job hasn't been granted the object yet, and the global check is skipped with a log line; with no object the $60 default applies. This keeps old installs running until they're re-rendered.

3. **Per-repo concurrency: `limits.maxConcurrentRuns`.** Planner and builder sessions running at once in a repo, counted as `kind: "dispatch"` holds on its spend record younger than `perRunMinutes` + 30 (the same staleness as builder slots; an older hold belongs to a job that died, and still counts against the budget). Default 4 and never below `maxConcurrentBuilders`; the validator refuses a value below it. In the first `perRunMinutes` + 30 of a UTC day, yesterday's live holds are read too (not swapped, so a start in the same instant across midnight can overshoot by one). Builder slots stay as they are. Reviews aren't counted: each head SHA has one claim (ADR-0018), the per-PR budget caps them, and a refusal would escalate the PR as over budget.

4. **The kill switch stops running sessions, through credentials the jobs already hold.** While a planner, builder or review session runs, its job reads `state.json` every 30 s (the read it already has). When it says paused, the job sends `user.interrupt` to its own session, waits for it to land, records the cost and archives the run, as for a timeout (`stopReason: "killed"`, status `failed`). A planner or builder then comments that nothing was published and publishes nothing; it also reads `state.json` once more just before publishing, so a pause after the session ended still publishes nothing (its cost is recorded, its outputs archived). A review settles and records as failed, is archived, and isn't posted to the PR (its claim stays open). A review refused by a budget names which one (the PR's, the repo's day, or the factory's day). Three failed reads in a row count as paused, so a switch that can't be read fails closed, while a single blip doesn't kill a session. **No new identity or permission:** each job can already drive its own session and read `state.json`.

   `globalhost kill` pauses exactly like `globalhost pause`, then interrupts every session in the workspace that carries the factory's `globalhost_repo` metadata and is running. That reaches a session whose job died. It uses the owner's existing local-run identity (`sa:globalhost-local` through the local federation rule, ADR-0014, the same as `globalhost run`), which can already drive sessions in the runners workspace. It sends interrupts and never deletes. Without `GLOBALHOST_LOCAL_SA` and the `ANTHROPIC_*` variables, it pauses and says it didn't interrupt anything. Nothing new is granted to any workflow identity.

5. **New grants (owner's `pulumi up`):** every per-repo dispatcher and reviewer principal, and the shared review service account, get `objectViewer` on `budget/limits.json` (exact name) and `objectUser` on the `budget/days/` prefix. The shared dispatch service account already has the whole bucket. A lifecycle rule deletes `budget/days/` objects after 400 days, like `spend/`.

6. **`globalhost budget`** (owner's gcloud login, which can list the bucket): for a UTC day (default today), the global committed amount against its limit and source (owner, default, or not readable), then each repo's settled spend, open holds, limit (from its `factory.yaml` on the default branch; `?` when it can't be read, never guessed) and live planner/builder sessions against `maxConcurrentRuns`. `--json` for scripts. It exits 1 on any corrupt record, since that repo's runs, or every repo's, are being refused.

## Consequences

- **The global ledger is shared on purpose, so any repo's job can rewrite it.** A subverted dispatcher or reviewer could inflate it and refuse every repo's runs for the rest of the day, or empty it and let repos spend past the global limit. Each repo's own daily budget, the per-PR budget, the Console workspace limit and the budget-pause function still hold. Bucket versioning keeps the history for 30 days. This is the cost of a global check without a central admission service, and it's a narrower hole than the Console limit alone.
- **A hold whose settle fails stays counted** until its day ends: the global ledger only overcounts. A settle on the global ledger never blocks settling the repo record or the PR ledger.
- **Run cost crossing midnight lands on two days.** A run admitted before midnight settles on that day's global ledger; its repo record takes the cost on the day it finishes (as before). Neither undercounts its own day.
- **A killed run still costs what it spent before the interrupt landed** (up to about 30 s of polling plus the interrupt). Its outputs are archived and not published, so a killed builder's partial work is in `globalhost-runs` only.
- **Planners are limited for the first time** (4 at once per repo by default). A repo that needs more sets `limits.maxConcurrentRuns`.
- **The nightly watcher doesn't read the global ledger yet.** A corrupt `budget/days/` object refuses every run and shows in `globalhost budget` (exit 1), not in the metrics issue.
- **Cost:** two small objects a day in an existing bucket, a few more GCS reads per run (one `state.json` read every 30 s while a session runs). No new paid resource.
- **Owner steps:** `pulumi up` on the factory stack (the grants and the lifecycle rule);  for `globalhost kill` to reach orphaned sessions, the local-run variables as for `globalhost run`. Then `globalhost budget set-global <usd>` (required before installing the updated templates, which set `GLOBALHOST_GLOBAL_BUDGET: required`), then re-render installed workflows. In workflows without the variable, until `pulumi up`, the global check is skipped (logged) and everything else in this ADR already applies: per-repo atomic admission and concurrency, and the in-job kill. (Prod runs `bucketPrincipals: per-repo`. Under `service-account`, the shared dispatch account already reaches the whole bucket, so its runs get the $60 default at once.)
