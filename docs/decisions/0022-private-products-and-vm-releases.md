# ADR-0022: Private products, and releasing to a VM by pull

- Status: proposed
- Date: 2026-12-01
- Relates to: ADR-0006 (free GitHub), ADR-0016 (preview identities), ADR-0017 and ADR-0019 (release observer), ADR-0020 (metrics privacy)

## Context

The second product is a private family tree site in the private repo `anlinguist/related`: a Hono API and React site on SQLite. It already runs in prod on a small GCE VM behind Caddy, with its real data on the VM's disk. Everything so far assumed a public repo on Cloud Run with a Cloud Build trigger. Two things are new: a private repo whose data must never reach the factory, and a host that isn't Cloud Run.

## Decision

### Private repos

1. **No ruleset, same guarantee.** Rulesets aren't enforced on private repos on the free plan (ADR-0006). The guarantee rests on credentials, as ADR-0006 §3 already lists:
   - the publisher only pushes `factory/*` branches;
   - the bot App can't edit workflows;
   - prod credentials are bound to the default branch's release workflow.

   Private repos stay at L1 or below, and the owner merges. Before any private repo goes to L3, the account moves to GitHub Pro ($4/month) so required checks are enforced.
2. **Runs are scoped per repository before the first private run.** The factory identities that read run archives, spend and claims get access only to their own repository's object prefix, through an IAM condition on the object name plus a principal set per repository, so one product's workflow can't read another's source bundles. Identities that read every repo are listed in ARCHITECTURE §5, and none of them run product code: the nightly metrics job and cleanup.
3. **Nothing private reaches the public factory repo.** `nightly.yml` already reports private repos only as `other` (ADR-0020). Factory issues and PRs about a private product live in that product's repo. The MCP server (ADR-0021) files ideas there, not in `globalhost`.
4. **Real data stays out of the factory.** The repo ignores `data/` and `.env`. Agents, CI and previews use the made-up sample family (`sample/family.json`). Adding real-looking personal data to a fixture is a review finding.

### Previews

5. **Previews run on Cloud Run in a per-product dev project (`related-dev`, created by the owner).** They use the existing pipeline (ADR-0016) with a profile `previewEnv` that starts the app on the sample family with emailed sign-in off (links are shown on the page, as in local dev). Each preview's SQLite file lives in the container and is thrown away. Following ADR-0016, this second product gets its own Access application and CI token.

### Releases: the `gce-vm-pull` adapter

6. **CI builds; the VM pulls.** No CI job can reach the VM.
   - On push to the default branch, the product's release workflow builds a tarball of the built site and the server, and uploads it to the product's release bucket as `releases/<sha>.tar.gz`, with its SHA-256.
   - It then updates `current.json` using a generation precondition.
   - The workflow's identity, `<product>-release`, is WIF-bound to that workflow file on the default branch (as in ADR-0016). It can only create objects in that bucket.
7. **On the VM,** a systemd timer reads `current.json` every minute. When the SHA is new, it:
   - downloads the tarball and checks its SHA-256;
   - unpacks it into `releases/<sha>`;
   - points `current` at it and restarts the service.

   If the health check fails within 60 seconds, it points back to the previous release. The VM's existing read-only storage scope is enough; nothing on the VM can write to the bucket.
8. **The observer checks the running commit, not the build** (ADR-0019). The app serves `GET /api/health` with `{ "commit": "<sha>" }` and no data. The release observer polls it over HTTPS until it reports the merged SHA, then closes the issue. If that doesn't happen within 15 minutes, the observer reports failure.
9. **Data and secrets stay on the VM.** The SQLite database and photos live under `/var/lib/<product>` and are never packed into releases. App secrets (the email key) live in a root-owned env file on the VM, set by the owner.
10. **Backups:** a daily snapshot schedule on the VM's disk, kept for 7 days, about $0.05/month. Restoring is a documented owner action in `globalhost-ops`.

## Consequences

- A new adapter, `gce-vm-pull` (`packages/adapters`), owns the bucket layout, the health contract and the VM script. The VM script lives in the product repo under `deploy/` and is load-bearing. The adapter's release execution set (ADR-0015 §10) covers the release workflow and `deploy/**`.
- New cost: one GCS bucket with lifecycle rules (keep 10 releases), snapshots, and a scale-to-zero preview service. A few cents a month.
- New owner actions:
  - create `related-dev`;
  - set up the release bucket and identity (Pulumi);
  - install the VM script once over IAP SSH;
  - set the snapshot schedule.
- The VM's own setup (Caddy, the systemd units) is currently hand-made. Capturing it as a script in `deploy/` is part of onboarding, so the VM can be rebuilt.
