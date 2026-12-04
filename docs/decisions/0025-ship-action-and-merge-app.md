# ADR-0025: The ship action, the merge App, and passkey-bound ships

- Status: proposed
- Date: 2026-12-02 (§4 amended the same day: the owner chose to run the ship ceremony on its own RP ID, the option §4 left open)
- Amends: ADR-0021 §6 (`approved:ship` becomes `factory:ship`; how a ship made through the MCP server is bound to the passkey) and §3 (`globalhost-owner` gains Commit statuses: read)
- Builds: ADR-0006 §4 (ship replaces merge queue), ADR-0015 §10 (the separate merge identity)
- Relates to: ADR-0022 §1–2 (owner-merge check, token broker)

## Context

P2-04 builds the ship action, and P25-04 lets the owner ship from the phone. Three things were still open:
- ADR-0015 §10 and ADR-0006 call the owner's ship `factory:ship`; ADR-0021 §6 calls it `approved:ship`.
- ADR-0015 §10 gives the merge App's key to a merge service account bound by WIF. ADR-0022 then moved App keys behind the token broker.
- ADR-0021's consequences say a forged ship label must not work, "because the ship action accepts only labels bound to a confirmed passkey challenge". It doesn't say how the action can tell. The label and any comment come from the same owner token, so a stolen token, or a compromised MCP Worker, could write both.

## Decision

1. **The label is `factory:ship`.** `factory:*` labels are owner commands (`factory:plan`, `factory:build`, `factory:review`). `approved:*` labels each clear one guardrail on one head, and ADR-0015 §10 forbids them from clearing instruction-surface, release-set, provenance or taint triggers. Only the owner's ship can do that, so it shouldn't look like one of them. ADR-0021 §6 reads `factory:ship` from now on.

2. **The ship action** is `globalhost dispatch ship` in the installed `globalhost-ship.yml`. It runs from the default branch on `pull_request_target` (`labeled`, `synchronize`), `workflow_run` (`globalhost-ci` completed) and `workflow_dispatch`, in the `globalhost-merge` environment. It checks out and runs no product-repo code. One run at a time per repo (a concurrency group, never cancelled); each run sweeps every open PR labelled `factory:ship`, so a run GitHub drops from the queue is covered by the next. For each PR it posts `globalhost/merge-policy` on the head:
   - **success, then merge**, with GitHub's `sha` precondition, only when every condition below holds;
   - **in progress** while checks run or mergeability is computing, polling up to 20 minutes, then **failure** (never left in progress; the next CI completion runs it again);
   - **update-branch** when the PR is behind its base. The new head needs a new ship, so the label is removed. The ADR-0015 §6 `patch-id` carry-over is left to P2-01c;
   - **failure** with fixed text otherwise. A label that can't count for this head (stale, not an owner's, an App's without a valid attestation) is removed with a fixed-text comment, so the owner re-applies it deliberately.

3. **Merge policy at this stage** (`evaluateMergePolicy`, core `ship.ts`). It passes only when all of these hold:
   - the PR is open, into the default branch, from a same-repo `factory/issue-<n>` branch, opened by the factory App's bot, and not a draft;
   - its issue was opened by the owner or the factory bot, or (only with `require-attestation: "false"`) an owner applied a start label to it directly;
   - the newest `factory:ship` event was by a human owner (type `User`, an owner ID, never either App's bot), more than a second after the head was pushed, and not removed since. The push time is GitHub's own record (the repository activity API), never a commit date. If that record can't place the head, nothing passes;
   - a valid passkey attestation for this repo, PR and head (decision 4) whenever GitHub records the label as made through a GitHub App, the field is missing, or the repo requires it for every ship (`require-attestation`, **on by default**). Any one verified attestation counts if it was made at most 15 minutes before the label, after the head's push, after the newest removal of the label (so removing it cancels a pending phone ship), and at most 15 minutes before the merge. Such a ship also needs a factory review verdict on the head with no escalations (ADR-0021 §6);
   - the public pause mirror reads `{ "paused": false }`;
   - no conflict;
   - every check run and commit status on the head passed, and every context the branch rules require is present, from the App the rule names if it names one (`integration_id`). The merge App's own check is excluded; a check of the same name from any other App counts like any other. The report-only checks in core's `SHIP_IGNORED_CHECKS` (`globalhost/guardrails` in shadow mode, ADR-0028 §6, and `globalhost/tests-first`, ADR-0029 as amended 2026-12-04) are ignored, whoever posted them, unless a branch rule requires them, and then only from the App the rule pins;
   - every factory CI check named in the workflow file (`ci-checks`) is a check run that completed with `success` on the head. A missing one counts as pending, so a fast check that's already green can't merge a head whose CI hasn't been queued;
   - `factory:ship` is still on the PR at a last read just before the check passes and the merge call.

   Owner and factory-App identities come from the workflow file (`owner-ids`, `factory-app-slug`), never from `factory.yaml` or repo variables: neither App can edit a workflow. P2-01c extends this check so it can also pass on the policy's own L3 decision.

4. **Passkey-bound ships, on their own relying party.** The owner confirms a ship on a static page at `https://ship.globalhost.ai` (`ship-page/` in this repo: two HTML files, a stylesheet and two small script files, no build step). `.github/workflows/ship-page.yml` publishes it to GitHub Pages from `main` only. The MCP Worker never serves it. `ship` returns a link whose fragment carries the repo, PR number, head SHA, an issue time and a nonce. The page:
   - shows the repo, the PR number and the full head SHA. Only the repo and PR number identify what's approved, plus a SHA the owner can't really read. For a public repo the page also checks GitHub's public API: the PR's current head (it blocks the button if it differs), the PR title (labelled as editable by anyone with write access, including the MCP server), and the head commit's time and first message line, with a warning when that commit is less than 15 minutes old. All of it is shown as text only. A private repo gets no cross-check: the page says so visibly and asks the owner to compare the PR number. The button stays disabled until the check settles or 4 seconds pass;
   - computes the WebAuthn challenge itself from those values: the SHA-256 of `globalhost-ship:v1`, the repo, PR, head SHA, issue time and nonce. Core's `shipChallengeMessage` is the definition, and a test holds the page's copy equal to it;
   - asks for the owner's **ship passkey**, with user verification required. The owner registers it on the same page (`/register`) for the RP ID `ship.globalhost.ai`;
   - refuses a link that's more than 10 minutes old or from the future, or that has an unknown or repeated field. It runs only on its own origin and never inside a frame;
   - posts the assertion only to `https://mcp.globalhost.ai/ship/confirm`, an endpoint written into the page. A link can't name another.

   The Worker takes that POST only from the origin `https://ship.globalhost.ai`, and answers CORS for that origin alone. It verifies the assertion for that RP ID and origin against the ship public key in its `SHIP_PASSKEYS` var. The assertion's fields must equal a pending link the Worker issued (single use, 10 minutes, head unchanged). Then it re-checks ADR-0021 §6, posts the assertion in a comment (a `<!-- globalhost:ship … -->` marker), and only after that adds `factory:ship`. The Worker's own `/setup` passkey (RP ID `mcp.globalhost.ai`) approves OAuth consent only. The ship action re-verifies the assertion itself:
   - the signature, against the owner's ship passkey **public key written in `globalhost-ship.yml`** (`owner-passkeys`);
   - the relying party hash and origin, and that the ceremony wasn't in a cross-origin frame (`crossOrigin`, `topOrigin`). Attestations count only for the RP ID `ship.globalhost.ai`: a workflow naming another `passkey-rp-id` counts none (direct-label ships with `require-attestation: "false"` still work);
   - the user-presence and user-verification flags;
   - the challenge, recomputed from the marker's fields, which must name this repo, PR and head.

   The public key is read from the workflow file, never from the server.

   **Why a compromised Worker can't redirect the passkey.** A browser lets a page use an RP ID only if it's the page's host or a registrable-domain suffix of it. `mcp.globalhost.ai` and every preview host (`*.globalhost.ai`) can claim `globalhost.ai`, but none of them can claim `ship.globalhost.ai`. A related-origins file (`/.well-known/webauthn`) that let another origin use this RP ID would have to be served by `ship.globalhost.ai` itself, and the page publishes none. So only the page can ask for the ship passkey, and it signs exactly what it shows. A compromised Worker can still send the owner a link for another open, green, reviewed factory head. The page then shows that head, and the owner can see it isn't the one they asked for. An assertion made in one of the Worker's own passkey ceremonies is for the wrong RP ID, so it never counts as a ship.

   **What this stops:** a stolen owner token, a compromised factory bot or a compromised Worker can write the comment and the label. None of them can get the ship passkey's signature over a head the page didn't show the owner. Replaying an attestation on another PR or head fails the challenge. Replaying it on the same head re-approves only what the owner approved, and only within 15 minutes.

   **Residual risks:**
   - whoever can publish the page: GitHub Pages itself, a merged change to `ship-page/` on this repo's `main`, the `github-pages` environment, and the owner's GitHub account;
   - DNS for `globalhost.ai`: whoever can repoint `ship` and get a certificate for it can serve a different page on that origin. Verifying the domain for GitHub Pages blocks a takeover through another GitHub account, but not a compromised DNS account;
   - the owner has to read the page. The passkey prompt says nothing about the challenge. The page shows the repo, PR and full head SHA it signs; the only other signed values are the issue time (shown) and a random nonce (not shown, and meaningless to the owner). A 40-character SHA is something the owner approves without really reading it: the repo and PR number are what they can check;
   - a compromised Worker holding the owner token can `steer` the factory into pushing a new head on the same PR, wait for it to be reviewed and green, and send a link for that head. The page then shows the right repo and PR. The new-commit warning (public repos) and GitHub's notifications of the steering comment are the defences; on a private repo only the notifications;
   - **taking over `ship.globalhost.ai`.** Never remove the Pages custom domain while the `ship` CNAME exists: delete the DNS record first when retiring the page, or another GitHub user's Pages site could claim the name. Verify `globalhost.ai` for Pages in the owner's account. Never create other records under `ship.`. No factory App may hold the `pages` permission (the token broker and the App manifest both refuse it). If globalhost is ever onboarded to itself, add `ship-page/**` to its immutable paths.

   With `owner-passkeys` empty, ships through the MCP server never count, and with `require-attestation` on (the default) neither does anything else. The owner copies the ship passkey's `{ id, jwk }` from `/register` right after creating it (the page sends nothing anywhere). They check its credential ID against the one the authenticator lists for `ship.globalhost.ai`, then paste the same value into `owner-passkeys` and the Worker's `SHIP_PASSKEYS`. Attestations made on the Worker's earlier confirmation page (RP ID `mcp.globalhost.ai`) never count.

5. **The merge App and its token.** `globalhost-merge` is a second GitHub App the owner creates. Repository permissions:
   - **Contents: write** (merge and update-branch need it);
   - **Pull requests: write** (merge, remove a label, comment);
   - **Checks: write** (its check);
   - **Issues: read**, **Commit statuses: read**, **Metadata: read**.

   No workflows, administration, secrets, environments or actions. It is installed only on repos in `mergeRepos`. Its key is the Secret Manager secret `github-merge-app-key`, readable only by the token broker. The broker mints a token for it only for a job listed with `app: merge`: the `merge` job of each `mergeRepos` entry (`globalhost-ship.yml` on the default branch, environment `globalhost-merge`, `MERGE_PERMISSIONS`). Nothing reads the key directly, and there's no merge service account. ADR-0015 §10's WIF-bound account is replaced by this broker entry, which pins the same things: repo, workflow, ref, event, environment and runner.

6. **The ruleset** on each `mergeRepos` repo requires `globalhost/merge-policy` from the `globalhost-merge` App, keeps the owner as the only bypass actor, and requires a PR. The required check is what makes only owner-shipped heads mergeable. Rulesets on a personal account can't restrict who presses merge. So the factory App, which has contents write for the publisher, could merge a head the merge App has already passed. That head is still one the owner shipped, and the publisher's code never calls merge. The merge App is the only factory identity that merges.

   *Amended 2026-12-04: an owner's ship un-drafts a factory PR, in the ship action.* The publisher opens every factory PR as a draft, and the ship conditions here and in ADR-0021 §6 refused drafts. So nothing on the phone could ship one: numu-know #58 sat with a passing review, a "the PR is a draft" refusal and no Ship button. Now:
   - The MCP `ship` tool and the ship page's confirmation accept a draft factory PR, with every other safeguard unchanged (same-repo `factory/issue-<n>` branch, opened by the factory bot, owner-originated issue, checks passed, a review on the head with no escalation). The tool still makes no GitHub write; the confirmation writes only the attestation comment and `factory:ship`. Anyone else's draft is refused as before.
   - `evaluateMergePolicy` no longer refuses a draft outright. It evaluates the owner's ship first: a draft without a ship that counts reads as `no-ship-label` (and the like), so the step skips it instead of posting a "Refused" check on every CI run. With an owner's ship bound to the head, every remaining condition is judged as for any PR (pause, verdict, conflict, mergeability, checks). Only then does the decision say `markReady`.
   - The ship step (merge App, `globalhost-ship.yml`) then marks the PR ready for review with GraphQL `markPullRequestReadyForReview`. That runs after the last label re-read and immediately before the merge record and the SHA-pinned merge. The merge App's existing **Pull requests: write** covers it, so no permission change is needed. If GitHub won't mark it ready, or the head it returns isn't the shipped head, the check fails ("Merge failed") and nothing merges.
   - Checks are judged before un-drafting. A check that re-runs on `ready_for_review` (the old numu-know `globalhost-tests-first.yml`) can't hold the merge up, and the ruleset requires only `globalhost/merge-policy`. Marking ready changes no commit, so the head, the review on it and the passkey's SHA binding stay valid.
   - **Un-drafting is never done by an agent, the MCP server or the merge policy's own decision.** Only an owner's passkey-verified, SHA-bound ship un-drafts, inside trusted merge-App code. The L3 policy (ADR-0034, `merge-policy.ts`) keeps waiting on a draft. An injected `ship` call can at most produce a link.
   - What reacts to `ready_for_review` in an installed repo, checked on numu-know: `globalhost-ci` (default `pull_request` types), `globalhost-review` (CI's `workflow_run`, or `factory:review`), `globalhost-ship` (`labeled`/`synchronize`, `workflow_run`), `globalhost-guardrails` and `globalhost-preview-build` don't. Only `globalhost-tests-first.yml` listed it; the template drops it (ADR-0029 amendment). numu-know needs its workflow and action pin updated, which is an owner change to that repo.
   - The app shows Ship as the primary action for a factory draft whose review passed. `item` reports an old policy refusal of a draft nobody shipped as waiting, not as a refused ship.

7. **Public repos only, for now.** A free private repo doesn't enforce the required check. Its releases also require `merged_by` to be an owner (ADR-0022 §1), and the merge App isn't one. So `mergeRepos` should list only repos with enforced rulesets, until the owner-merge check learns to accept a merge-App merge of a passkey-bound ship (a separate decision).

## Consequences

- **Direct labels approve whatever the head is at label time.** With `require-attestation: "false"`, an owner's `factory:ship` applied on GitHub's UI binds to the head pushed before it, not to the commit the owner looked at: a push that lands between the owner's last look and the label is approved too. The default (`"true"`) removes this by requiring the passkey for every ship. Opt out only where `globalhost-owner` isn't installed, or after the live `performed_via_github_app` check, and accept this residual risk.
- **Known limitation: re-triggering.** The ship workflow re-runs on `globalhost-ci` completing (`workflow_run`), a push to a labelled PR, a new label, or by hand. A check from another App (or a commit status) that finishes after the last of those doesn't re-trigger it, because `check_run`/`check_suite` events from Actions don't start workflows. Re-apply `factory:ship` or run the workflow by hand.
- The MCP server's `ship` tool only returns a confirmation URL (P25-04). A prompt-injected model can produce a URL, but it can't complete a ship. To check commit statuses before offering a ship, the `globalhost-owner` App also needs **Commit statuses: read**, a read-only addition to ADR-0021 §3.
- Merging this changes nothing live. Without `tokenBroker.mergeAppId` there's no merge secret or broker entry. Without `GLOBALHOST_TOKEN_BROKER_URL` the step exits. Without the workflow file nothing runs.
- Cost: one more Secret Manager secret (about $0.06 a month per active version), created only once `mergeAppId` is set. Broker requests are in Cloud Run's free tier. Ship jobs use Actions minutes: free on public repos, and each run takes a minute or two plus any polling (up to 20 minutes). The ship page is on GitHub Pages, free for a public repo, plus one DNS record.
- ADR-0024 §5's related-origins file on `mcp.globalhost.ai` covers the consent passkey only. The PWA ships by opening the ship page, never by asking for the ship passkey itself.
- The ship page changes only through a reviewed PR to `ship-page/`. Such a PR deserves the same care as a change to the ship action: it decides what the owner's passkey signs.
- Not verified live:
  - the ship page on real devices: registering and confirming with a synced passkey on iOS and Android, the CSP (including Trusted Types) in Safari and Chrome, and the cross-origin POST to the Worker;
  - GitHub Pages serving `ship.globalhost.ai` with HTTPS enforced (owner setup in `packages/mcp/README.md`, "Ship page");
  - that label events made with the `globalhost-owner` user token carry `performed_via_github_app` (PLAN P25-03). A missing field counts as made through an App. But if GitHub returns `null` for such events, a stolen owner token's label would read as direct. That's why `require-attestation` defaults to `"true"`: every ship then needs the passkey, including labels applied on GitHub, and no start label counts as proof that an owner started a stranger's issue;
  - the repository activity API's shape for `push` and `force_push` entries;
  - that `PUT …/merge` with the merge App's token succeeds under the ruleset.
- Owner setup: `infra/factory/README.md` ("Merge App") and `packages/mcp/README.md`.
