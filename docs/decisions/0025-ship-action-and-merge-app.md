# ADR-0025: The ship action, the merge App, and passkey-bound ships

- Status: proposed
- Date: 2026-12-02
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
   - every check run and commit status on the head passed, and every context the branch rules require is present, from the App the rule names if it names one (`integration_id`). The merge App's own check is excluded; a check of the same name from any other App counts like any other;
   - every factory CI check named in the workflow file (`ci-checks`) is a check run that completed with `success` on the head. A missing one counts as pending, so a fast check that's already green can't merge a head whose CI hasn't been queued;
   - `factory:ship` is still on the PR at a last read just before the check passes and the merge call.

   Owner and factory-App identities come from the workflow file (`owner-ids`, `factory-app-slug`), never from `factory.yaml` or repo variables: neither App can edit a workflow. P2-01c extends this check so it can also pass on the policy's own L3 decision.

4. **Passkey-bound ships.** When the owner confirms on the MCP server's page, the WebAuthn challenge is the SHA-256 of `globalhost-ship:v1`, the repo, the PR number, the head SHA, the issue time and a nonce. The server verifies the assertion and then, as the owner, posts it in a comment (a `<!-- globalhost:ship … -->` marker), and only after that adds `factory:ship`. The ship action re-verifies the assertion itself:
   - the signature, against the owner's passkey **public key written in `globalhost-ship.yml`** (`owner-passkeys`);
   - the relying party hash, the origin, and the user-presence and user-verification flags;
   - the challenge, recomputed from the marker's fields, which must name this repo, PR and head.

   The public key is read from the workflow file, never from the server. **What this stops:** a stolen owner token (or a compromised factory bot) can write the label and the comment, but can't sign. Replaying an attestation on another PR or head fails the challenge; replaying it on the same head re-approves only what the owner approved, and only within 15 minutes.

   **What it doesn't stop: a compromised MCP Worker.** The Worker serves the confirmation page and its script, and it chooses the challenge, including the issue time. So any passkey ceremony the owner performs on `mcp.globalhost.ai` (a ship confirmation, or the consent page) can be made to sign a challenge for a different open, green, reviewed factory head. The Worker can then post that attestation and the label within the 15-minute windows. The attestation binds a ship to *a* passkey ceremony, not to what the owner saw.

   **Open option (owner to decide):** run the ship ceremony on a separate relying party ID, served from an immutable static page (for example, a content-addressed page outside the Worker, with its passkey registered for that RP ID only). The page computes the challenge from exactly what it displays (repo, PR, head SHA, time), so the Worker never chooses what's signed. The ship action would then pin that RP ID and origin. Until then, the protection against a compromised Worker is the ADR-0021 §6 checks, the 15-minute windows, the verdict requirement, and GitHub's notifications of the comment and label.

   With `owner-passkeys` empty, ships through the MCP server never count, and with `require-attestation` on (the default) neither does anything else. The MCP `status` tool prints the public key to copy. The owner copies it right after registering the passkey at `/setup`, and checks that its credential ID matches the one the authenticator lists (trust on first use).

5. **The merge App and its token.** `globalhost-merge` is a second GitHub App the owner creates. Repository permissions:
   - **Contents: write** (merge and update-branch need it);
   - **Pull requests: write** (merge, remove a label, comment);
   - **Checks: write** (its check);
   - **Issues: read**, **Commit statuses: read**, **Metadata: read**.

   No workflows, administration, secrets, environments or actions. It is installed only on repos in `mergeRepos`. Its key is the Secret Manager secret `github-merge-app-key`, readable only by the token broker. The broker mints a token for it only for a job listed with `app: merge`: the `merge` job of each `mergeRepos` entry (`globalhost-ship.yml` on the default branch, environment `globalhost-merge`, `MERGE_PERMISSIONS`). Nothing reads the key directly, and there's no merge service account. ADR-0015 §10's WIF-bound account is replaced by this broker entry, which pins the same things: repo, workflow, ref, event, environment and runner.

6. **The ruleset** on each `mergeRepos` repo requires `globalhost/merge-policy` from the `globalhost-merge` App, keeps the owner as the only bypass actor, and requires a PR. The required check is what makes only owner-shipped heads mergeable. Rulesets on a personal account can't restrict who presses merge. So the factory App, which has contents write for the publisher, could merge a head the merge App has already passed. That head is still one the owner shipped, and the publisher's code never calls merge. The merge App is the only factory identity that merges.

7. **Public repos only, for now.** A free private repo doesn't enforce the required check. Its releases also require `merged_by` to be an owner (ADR-0022 §1), and the merge App isn't one. So `mergeRepos` should list only repos with enforced rulesets, until the owner-merge check learns to accept a merge-App merge of a passkey-bound ship (a separate decision).

## Consequences

- **Direct labels approve whatever the head is at label time.** With `require-attestation: "false"`, an owner's `factory:ship` applied on GitHub's UI binds to the head pushed before it, not to the commit the owner looked at: a push that lands between the owner's last look and the label is approved too. The default (`"true"`) removes this by requiring the passkey for every ship. Opt out only where `globalhost-owner` isn't installed, or after the live `performed_via_github_app` check, and accept this residual risk.
- **Known limitation: re-triggering.** The ship workflow re-runs on `globalhost-ci` completing (`workflow_run`), a push to a labelled PR, a new label, or by hand. A check from another App (or a commit status) that finishes after the last of those doesn't re-trigger it, because `check_run`/`check_suite` events from Actions don't start workflows. Re-apply `factory:ship` or run the workflow by hand.
- The MCP server's `ship` tool only returns a confirmation URL (P25-04). A prompt-injected model can produce a URL, but it can't complete a ship. To check commit statuses before offering a ship, the `globalhost-owner` App also needs **Commit statuses: read**, a read-only addition to ADR-0021 §3.
- Merging this changes nothing live. Without `tokenBroker.mergeAppId` there's no merge secret or broker entry. Without `GLOBALHOST_TOKEN_BROKER_URL` the step exits. Without the workflow file nothing runs.
- Cost: one more Secret Manager secret (about $0.06 a month per active version), created only once `mergeAppId` is set. Broker requests are in Cloud Run's free tier. Ship jobs use Actions minutes: free on public repos, and each run takes a minute or two plus any polling (up to 20 minutes).
- Not verified live:
  - that label events made with the `globalhost-owner` user token carry `performed_via_github_app` (PLAN P25-03). A missing field counts as made through an App. But if GitHub returns `null` for such events, a stolen owner token's label would read as direct. That's why `require-attestation` defaults to `"true"`: every ship then needs the passkey, including labels applied on GitHub, and no start label counts as proof that an owner started a stranger's issue;
  - the repository activity API's shape for `push` and `force_push` entries;
  - that `PUT …/merge` with the merge App's token succeeds under the ruleset.
- Owner setup: `infra/factory/README.md` ("Merge App") and `packages/mcp/README.md`.
