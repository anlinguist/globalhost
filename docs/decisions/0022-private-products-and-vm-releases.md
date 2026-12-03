# ADR-0022: Private products, a token broker, and releasing to a VM by pull

- Status: proposed
- Date: 2026-12-01
- Amends: ADR-0006 (the trigger for Pro), ADR-0014 and ADR-0018 (who reads the App key)
- Relates to: ADR-0015 §9–10, ADR-0016 (preview identities), ADR-0017 and ADR-0019 (release observer), ADR-0020 (metrics privacy)

## Context

The second product is a private family tree site, `anlinguist/related`: a Hono API and React site on SQLite. It already runs in prod on a small GCE VM behind Caddy, with real family data on the VM's disk. Everything so far assumed public repos on Cloud Run. Three assumptions break with a private repo:

- **Cross-repo reads are no longer harmless.** One dispatcher identity serves every product repo, with bucket-wide reads. It and the reviewer can read the bot App's private key, which mints a token for any installed repo. With only public repos that leaked nothing.
- **Nothing enforces the main branch.** Rulesets aren't enforced on free private repos, so anything holding `contents: write` can push to `main`. A push to `main` starts the release.
- **The build artifact needs provenance.** A VM that pulls releases has to know a build came from `main`'s workflow.

## Decision

### Before any private repo runs

1. **Only owner-merged commits deploy. GitHub Pro waits until something merges without the owner.**
   - The first guard is the harness: agents hold no write credentials, and only the publisher pushes, only to `factory/*` (CLAUDE.md #3).
   - The release itself is the second guard. Before signing, the publish job checks that GitHub reports the commit as a PR merge by the owner (`GET /repos/{repo}/commits/{sha}/pulls` returns a merged PR with `merged_by` = 47403803). Otherwise it fails and nothing is signed.
     - As built (P25-01): that list returns GitHub's short PR shape, which has no `merged_by`, so each candidate (merged, `merge_commit_sha` = the SHA, base = the default branch) is read in full with `GET /repos/{repo}/pulls/{n}`, and `merged_by` must be a `User` whose ID is in the workflow's `owner-ids`. Those IDs live in the workflow file, never `factory.yaml`, which a direct push could rewrite. It's `globalhost dispatch verify-owner-merge`, usable by any adapter's release (ARCHITECTURE §2.7). It runs only on a `push` to the default branch.
     - It doesn't stop a rollback: a force-push of `main` back to an older owner-merged commit passes it, since that commit really is an owner's merge. The signer and the VM refuse a release whose commit isn't a descendant of the last released one (P25-06).
   - So a push that skipped review can land on `main` but never reach prod. That push could come from a bug in factory code, a compromised factory dependency, or a leaked token, since a `contents: write` token can't be limited to `factory/*`. Neither App can edit workflows, so the check can't be removed from outside a reviewed PR.
   - **Accepted without Pro:** GitHub doesn't stop a force-push or deletion of `main` on a free private repo. History is recoverable from the owner's clone and the signed release tarballs.
   - **Trigger for GitHub Pro ($4/month):** before any private repo moves above L1, that is, before anything merges there without the owner. Pro enforces the same ruleset public products have. This replaces ADR-0006's "upgrade when needed".
   - **Auto-merge stays off on private repos** until then. With auto-merge, `merged_by` is whoever enabled it, so an owner enabling it early would vouch for commits pushed to the branch afterwards. Turning it on needs the check to also compare the PR's reviewed head SHA.
2. **A token broker replaces direct key access.**
   - A Cloud Run service, `globalhost-token-broker` (scale to zero), is the only identity that can read `github-app-key`.
   - A workflow calls it with its GitHub OIDC token (audience `globalhost-token-broker`).
   - The broker verifies the JWT itself: RS256 only, issuer `https://token.actions.githubusercontent.com`, `aud`, `exp`/`nbf`/`iat`, and the key from GitHub's JWKS. It then matches every one of these claims against a per-job allowlist, keyed by `repository_id`:
     - `repository_owner_id`;
     - `workflow_ref` and `job_workflow_ref`;
     - `ref` (the default branch);
     - `event_name`;
     - `environment`;
     - `runner_environment` (`github-hosted`).

     Anything else is refused. A PR's own token carries `refs/pull/N/merge` and fails the `ref` check. Jobs on `pull_request_target` or `workflow_run`, which run the default branch's file over PR data, are listed explicitly or refused.
   - It mints an installation token for that one repository, with the permissions mapped to that job. Any step in a job can use the job's token, so jobs are the unit.
   - The JWT and claim checks get adversarial tests: alg confusion, a wrong audience or issuer, expired tokens, another repo's ID, a PR ref, a reusable-workflow caller.
   - The dispatcher and reviewer lose `secretAccessor` on the key. A workflow in one repo can't get a token for another.
   - **As built (P25-01b):**
     - **Invoker is `allUsers`.** The callers are GitHub-hosted runners with no Google identity. Cloud Run IAM in front would need each job to impersonate a service account just to mint an ID token for the broker, which is the shared-identity shape this ADR removes. The broker is its own gate and has one endpoint.
     - **Replay within a token's life is accepted.** There is no `jti` check, so one OIDC token can mint repeatedly until it expires (minutes; the broker refuses a claimed lifetime over an hour). That gives nothing extra: any step in the job can ask GitHub for a fresh OIDC token anyway, and a leaked one is bound to its job's repo and permissions.
     - **Cost exposure (CLAUDE.md #7).** Idle cost is $0 (scale to zero). Because the endpoint is public, a flood is billable: CPU time is bounded by 2 instances × 16 requests and a 2 s body deadline, but Cloud Run's per-request charge isn't, at roughly $0.40 per million requests beyond the free tier. 4xx request logs and per-request refusal lines are excluded from log ingestion. The budget-pause flag doesn't stop this service; the owner cuts it off by setting its ingress to internal or removing the `allUsers` binding (infra/factory README, "Token broker"). Accepted: the exposure is small next to the budget alerts that would show it, and the alternative needs shared identities.
     - Rollout is gated so nothing changes live until the owner deploys: product repos opt in with `GLOBALHOST_TOKEN_BROKER_URL`, and the dispatcher's and reviewer's key access goes only when the owner sets `removeDirectAppKeyAccess`.
3. **Bucket reads are per repository.** Run, claim, ledger and review objects are keyed by repo. The dispatcher's and reviewer's bucket grants become one WIF principal set per repository, mapped from the immutable `repository_id` claim (`attribute.repository_id`), each conditioned on that repo's object prefix. They replace the single shared service account.
   - The nightly metrics job and cleanup still read everything. They run only factory code, on the factory repo's default branch.
   - **As built (P25-01b):** the principal sets are `attribute.dispatch/<repository_id>@<environment>` and `attribute.review/<repository_id>@<environment>`, not `attribute.repository_id`. Both still key on the immutable repository ID, but only the dispatch and review providers map them. `attribute.repository_id` is pool-wide: the preview provider maps it too, for workflows triggered by PRs, so a bucket grant on it would reach those jobs. The object layout was already per repository, so nothing moved. The switch is the owner's, in steps (`bucketPrincipals`: `service-account`, `both`, `per-repo`), and `per-repo` deletes the shared accounts.
4. **Managed Agents sessions for private repos are deleted when the run's records are archived.** That removes source text from the shared workspace.
   - As built (P25-01): the nightly `cleanup.yml` lists the workspace's sessions and deletes those of repos GitHub doesn't confirm as public (unknown counts as private) once they're finished: not running, and unchanged for 24 hours for reviews and assessments, which are never resumed, or 7 days for planner and builder sessions, which an owner can resume. A failed deletion fails the job and is retried the next night. It signs in through its own federation rule (ADR-0014). A session whose job crashed before archiving is swept the same way.

### Keeping private things private

5. **Nothing private reaches the public factory repo.**
   - `nightly.yml` reports private repos only as `other` (ADR-0020).
   - Issues and PRs about a private product live in its own repo. The MCP server (ADR-0021) files ideas there.
6. **Real data stays out of the factory.**
   - The repo ignores `data/` and `.env`.
   - Agents, CI and previews use the made-up sample family (`sample/family.json`).
   - Real-looking personal data in a fixture is a review finding.
7. **Previews** run on Cloud Run in a per-product dev project, `related-dev` (the owner creates it).
   - They use the ADR-0016 pipeline. The app runs on the sample family with emailed sign-in off, and each preview's SQLite file lives in the container.
   - The product gets its own Access application and CI token, as ADR-0016 requires for a second product.
   - Screenshots go to a non-public bucket. The preview comment links to the Access-protected preview and attaches screenshots as workflow artifacts instead of embedding public URLs.

### Releases: the `gce-vm-pull` adapter

8. **Build without credentials, then sign.** On push to the default branch the release workflow has two jobs:
   - **Build** (no `id-token`, no secrets): runs `npm ci` and the build, compiles the server to JavaScript, and runs `npm ci --omit=dev --ignore-scripts` for runtime dependencies. It packs a tarball and uploads it as an artifact. The VM never runs `tsx` or npm.
   - **Publish** (`environment: release`): runs no product code. Its identity, `<product>-release`, is WIF-bound to that workflow on the default branch and does three things:
     - signs `{repo, sha, sha256}` with an asymmetric Cloud KMS key, using `signerVerifier` on that key only;
     - uploads the tarball and signature to `releases/<sha>/`, create-only;
     - rewrites `current.json`, using `objectAdmin` conditioned on that one object name, with a generation precondition.
   - **As built (P25-06):**
     - The signed manifest is `{v, repo, sha, sha256, seq, previous}`. `seq` is one more than the last release's. The signer refuses a commit that GitHub's compare API doesn't report as ahead of the last released one. The VM refuses a `seq` that isn't above any it has installed, since it can't check ancestry without git. `previous` records what the signer checked against.
     - The publish job runs the factory's pinned action, `globalhost dispatch vm-release-publish`, with no checkout or `run:` steps. A test on the rendered workflow checks this.
     - The `<product>-release` identity has its own provider, `<product>-vm-release`, which also requires `environment == 'release'`. Its binding is through an attribute only that provider maps, keyed on `repository_id`.
     - The first release creates `genesis.json` create-only, which the signer can't delete. The signer refuses to publish while `current.json` is missing but `genesis.json` exists. Deleting `current.json` therefore can't restart the history at `seq` 1, which a VM rebuilt from nothing would accept. Starting over is the owner deleting `genesis.json`.
     - A publish that stopped after uploading some objects refuses to overwrite them (`release-exists`). The owner deletes `releases/<sha>/` and re-runs it. That keeps the signer to create-only rights under `releases/`.

8a. **Amendment (2026-12-03): every release is also signed post-quantum, and the VM requires both signatures.** Made before anything was deployed.
   - **Why:** In December 2026 NSA, CISA and ONCD advised speeding up post-quantum migration ([The Record](https://therecord.media/cisa-oncd-nsa-cryptography-warnings-quantum-resistance-guidance)). Anthropic's research of 1 December ([CNBC](https://www.cnbc.com/2026/12/02/nsa-post-quantum-cryptography-ai-risk.html)) lowered long-term confidence in structured lattices, which is what ML-DSA rests on. A VM trusts its installed keys for years, so we add SLH-DSA (FIPS 205), whose security rests only on SHA-2. Requiring both signatures means neither a classical break nor a lattice/PQ break alone can forge a release.
   - **Key:** a second asymmetric key, `release-signing-slhdsa` (`PQ_SIGN_SLH_DSA_SHA2_128S`, the pure variant, software like the first). It sits in the same key ring, and `<product>-release` is its only `signerVerifier`, on that key only. Cost: one more software key version, cents a month (assumed priced like the P-256 one; not checked against [the price list](https://cloud.google.com/kms/pricing)).
   - **Signer:** signs the same manifest bytes with both keys. P-256 gets a digest, as before. Pure SLH-DSA gets the bytes themselves (`asymmetricSign` `data`). Each key's algorithm and name are checked first, with fixed refusals `wrong-key` and `wrong-pq-key`, and each signature is checked against its key's public half before upload (`signature-invalid` / `pq-signature-invalid`). The SLH-DSA public half comes from `getPublicKey?publicKeyFormat=NIST_PQC` as the raw 32-byte FIPS 205 key; Cloud KMS has no PEM for it. The signer wraps it in an RFC 9909 SPKI. It uploads `releases/<sha>/manifest.sig.slhdsa` create-only next to `manifest.sig`.
   - **VM:** the puller requires both, each against its own installed key: `/etc/<product>/release-signing.pem` and `/etc/<product>/release-signing-slhdsa.pem`. Its refusals are `unsigned`, `bad-signature`, `unsigned-pq` and `bad-pq-signature`. It needs a Node with SLH-DSA in `node:crypto` (Node 24 LTS linked to OpenSSL 3.5 or later; the install checks by generating a key, not by version). Every command, `rollback` included, refuses without it. On older Node it stops at startup (`runtime_unsupported`) and installs nothing, so the VM, which ran Node 22, must move to Node 24 before the puller is installed. Interop with Cloud KMS's SLH-DSA signatures is proven only at the first publish (the tests sign with Node); a mismatch fails closed.
   - SLH-DSA-SHA2-128s signatures are 7,856 bytes and slow to make (KMS makes them, once per release) but quick to verify. That trade suits a release signed once a merge and checked by one VM.
9. **On the VM,** a systemd timer reads `current.json` every minute. When the SHA is new and isn't on the local `bad-releases` list, it:
   - verifies the signature against the public key installed on the VM;
   - checks that the signed repo and SHA equal `current.json`'s and the tarball's hash equals the signed one;
   - unpacks it into `releases/<sha>`;
   - points `current` at it and restarts the service.

   If health fails within 60 seconds, it points back to the previous release and adds the SHA to `bad-releases`, so it doesn't loop. The VM's existing read-only storage scope is enough.
   - **As built (P25-06):**
     - The puller is one dependency-free Node file (`deploy/globalhost-pull.mjs`). Node is already on the VM, and it gives strict JSON, streaming SHA-256 and signature checks in-process without jq or openssl. The owner installs it outside the release root, so releases never update it.
     - It also refuses a release whose `seq` isn't above the highest installed (the monotonic rule above). Any refused release goes to `bad-releases` too, so nothing is retried every minute. Network errors are retried on the next tick.
     - The owner's way back is `rollback`, which goes to the newest earlier release on disk and marks the running one bad. It keeps the last five releases on disk.
     - It unpacks with its own tar reader. Only regular files, directories and symlinks that resolve inside the release are accepted, written 0755/0644, under a size and entry cap. Devices, hardlinks, FIFOs, escaping paths or symlinks, and the puller's own file names refuse the release. Its unit adds `PrivateDevices` and `RestrictSUIDSGID`. A `state/pending` marker makes the next run finish an install that was killed between unpacking and the health check.
     - The app gets its commit from `GLOBALHOST_RELEASE_COMMIT`, which the puller writes into each release and the unit loads at start. Health then reports the process that actually started.
10. **The observer checks the running commit, not the build** (ADR-0019).
    - The app serves `GET /api/health` with `{ "commit": "<sha>" }` and nothing else. A commit ID of a private repo reveals no content.
    - The release observer polls it over HTTPS until it reports the merged SHA, then closes the issue. If that doesn't happen within 15 minutes, it reports failure.
11. **Data and secrets stay on the VM.**
    - The database and photos live under `/var/lib/<product>` and are never packed.
    - App secrets live in a root-owned env file set by the owner.
12. **Backups:** a daily snapshot schedule on the VM's disk, kept for 7 days, about $0.05/month. Restoring is a documented owner action in `globalhost-ops`.

## Consequences

- **New components:** the token broker, the `gce-vm-pull` adapter (bucket layout, signing, health contract, VM script) and a KMS key (two since §8a: P-256 and SLH-DSA). The VM script lives in the product repo under `deploy/` and belongs to the adapter's release execution set (ADR-0015 §10), with the release workflow.
- **The broker becomes a high-value service.** It runs only factory code, from the factory repo's default branch, under its own identity, and logs every mint. Public products move to it too, so there's one path.
- **New cost:** a few cents a month for the KMS key, the release bucket (lifecycle: keep 10 releases), snapshots and a scale-to-zero preview service. The broker scales to zero.
  - As built (P25-06): GCS lifecycle rules can't count releases or spare the one `current.json` names, so objects under `releases/` are deleted 365 days after upload. The running release leaves the bucket only after a year with no release, and the VM keeps running it from disk and snapshots. The estimate is in the adapter README: well under $0.50 a month, plus about 5–10 Actions minutes per merge on a private repo (about 25 for a failed release).
- **New owner actions:**
  - create `related-dev`;
  - apply the Pulumi changes;
  - install the VM script once over IAP SSH;
  - set the snapshot schedule.
- **ARCHITECTURE §5.1** changes for the dispatcher, reviewer, broker and release identities, in the PRs that build them.
- **The VM's own setup** (Caddy, systemd) is hand-made today. Capturing it in `deploy/` is part of onboarding, so the VM can be rebuilt.
