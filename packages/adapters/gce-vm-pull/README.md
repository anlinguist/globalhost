# `gce-vm-pull` deploy adapter

Releases an app that runs on a small GCE VM (ADR-0022 §8–12). CI builds and signs; the VM pulls, verifies and runs. Nothing in CI can reach the VM.

```
push to main ─► verify (owner merge) ─► build (no identity) ─► publish (signs, uploads) ─► observe (health)
                                                                     │
                                                         gs://<bucket>/releases/<sha>/ + current.json
                                                                     │
                                         VM: <product>-pull.timer (every minute) ─► verify ─► switch ─► health ─► keep / roll back
```

## Pieces

| Where | What |
|---|---|
| `src/config.ts` | `parts.<name>.release[].config` schema |
| `src/render.ts` | renders `.github/workflows/globalhost-release.yml` and `deploy/` into the product repo |
| `src/publish.ts` | the signer, run by `globalhost dispatch vm-release-publish` in the publish job |
| `src/health.ts`, `src/index.ts` | the health contract and the observer's view (`status`, `verifyLive`) |
| `templates/gce-vm-pull/deploy/globalhost-pull.mjs` | the VM puller: one dependency-free Node file |
| `templates/gce-vm-pull/` | the files rendered for a sample product; a test keeps them identical to `render.ts`, and CI lints the workflow |
| `infra/factory/src/vm-releases.ts` | bucket, KMS key, `<product>-release` identity, VM read access, snapshot schedule |

The release execution set (ADR-0015 §10) is the release workflow and `deploy/**`. Any change to them escalates to the owner.

## Config

```yaml
release:
  - adapter: gce-vm-pull
    config:
      healthUrl: https://app.example.com/api/health   # public; the observer polls it
      bucket: example-prod-example-releases           # infra/factory output
      signingKey: projects/<prod>/locations/<region>/keyRings/<product>-release/cryptoKeys/release-signing/cryptoKeyVersions/1
      build:
        nodeVersion: "24"
        scripts: [build, "build:server"]   # run after `npm ci`; the server must come out as JavaScript
        pack: [dist]                       # package.json and runtime node_modules are always packed
      entrypoint: dist/server/index.js
      port: 3000                           # loopback; the puller checks health here
```

The build runs `npm ci --omit=dev --ignore-scripts` for runtime dependencies, so a dependency that needs an install script (a native addon) won't work. The VM never runs npm or a TypeScript loader.

## Health contract

`GET /api/health` returns `200` with exactly `{"commit":"<40-hex sha>"}`, no other fields. The app reads the SHA from `GLOBALHOST_RELEASE_COMMIT`. The puller writes that variable into each release (`.release.env`) and the unit loads it at start, so the endpoint reports the commit the running process actually started from. A private repo's commit ID reveals no content, so the endpoint can be public.

## Release format

- `releases/<sha>/release.tgz`: the build's tarball.
- `releases/<sha>/manifest.json`: the exact signed bytes, `{"v":1,"repo","sha","sha256","seq","previous"}`.
- `releases/<sha>/manifest.sig`: a DER ECDSA P-256 / SHA-256 signature from Cloud KMS.
- `current.json`: `{"repo","sha","seq"}`. It's an unsigned pointer.

`seq` goes up by one per release. The signer only signs a commit that GitHub's compare API reports as ahead of the last released commit. The VM only installs a `seq` higher than any it has installed. Both refuse a rollback to an older commit, so going back means merging a revert, or the VM-local `rollback` below.

## On the VM

The puller unpacks with its own tar reader, not the system `tar`. It accepts only regular files, directories, and symlinks that resolve inside the release. Every file is written 0755 or 0644, so setuid and setgid bits are dropped. Unpacked size is capped at 2 GiB and the entry count at 200,000. Anything else refuses the release as `bad-archive` and isn't retried:

- device nodes, FIFOs and hardlinks;
- absolute paths and `..`;
- a symlink that leaves the release, even through other symlinks;
- an entry written under a symlink;
- the same path twice;
- the puller's own `.release.env` or `.globalhost-release.json` at the top level.

The puller's unit also sets `PrivateDevices`, `RestrictSUIDSGID` and drops `CAP_MKNOD`.

A `state/pending` marker covers the time from unpacking to the health check. If a run is killed in between, the next run health-checks that release (or rolls it back) before doing anything else.

- Puller: installed at `/usr/local/lib/globalhost/globalhost-pull.mjs` (root-owned) and run as root by `<product>-pull.timer`. It writes only under `/opt/<product>`, and its unit makes `/var/lib/<product>` and the app's secrets file inaccessible to it.
- Releases: `/opt/<product>/releases/<sha>`, with `/opt/<product>/current` pointing at the running one. It keeps the last 5.
- State: `/opt/<product>/state/`. That's `bad-releases` (never retried), `history`, `high-water` (the highest `seq` installed) and a lock.
- App: `<product>.service`, run as the `<product>` user. Data lives in `/var/lib/<product>` and is never part of a release. Secrets live in `/etc/<product>/app.env` (root, `0600`).
- Signing key: the public key is at `/etc/<product>/release-signing.pem`.

If the bucket's history is ever reset, `seq` starts again at 1 and the VM refuses everything as not newer. The owner then clears `state/high-water` on the VM, deliberately.

A health check that doesn't report the new commit within 60 s points `current` back at the previous release, restarts the app and adds the SHA to `bad-releases`. That happens once and isn't retried. A release that fails verification goes to `bad-releases` too. Network errors exit 75 and are retried on the next tick.

The owner's way back to the previous release on disk is `rollback`, run with the unit's environment: `sudo env $(systemctl show -p Environment --value <product>-pull.service) node /usr/local/lib/globalhost/globalhost-pull.mjs rollback`. It marks the running release bad.

## Owner steps (once per product)

1. **Pulumi** (`infra/factory`): add the product to `vmReleases` (`product`, `prodProject`, `repo` with its numeric `id`, `region`, `vmServiceAccount`, and `disk` to attach the snapshot schedule), then run `pulumi up`. `vmServiceAccount` must be the VM's own service account. The default compute account is refused, because it usually holds Editor on the project; give the VM a dedicated account first if it still runs as the default. Outputs (`vmReleases`): the WIF provider, service account, bucket, key version and public key.
2. **Product repo**: set the repo variables `GLOBALHOST_VM_RELEASE_WIF_PROVIDER` and `GLOBALHOST_VM_RELEASE_SA` from the outputs, and `GLOBALHOST_APP_SLUG`. Create the `release` environment, limited to the default branch. Merge the rendered workflow and `deploy/` files through a reviewed PR.
3. **VM, once, over IAP SSH**: `/opt/<product>` must exist before the timer first runs, because the puller's unit (`ProtectSystem=strict`, `ReadWritePaths=/opt/<product>`) won't start without it. Create the `<product>` user, `/var/lib/<product>` (owned by it), `/opt/<product>` (root) and `/etc/<product>/app.env` (root, `0600`). Write the `publicKeyPem` output to `/etc/<product>/release-signing.pem`. Copy `deploy/globalhost-pull.mjs` to `/usr/local/lib/globalhost/`, and the three units to `/etc/systemd/system/`. Then run `systemctl daemon-reload && systemctl enable --now <product>-pull.timer && systemctl enable <product>.service`. The VM needs the `devstorage.read_only` scope (or wider) and network access to the bucket.
4. **Snapshots**: if `disk` wasn't set in step 1, attach the `<product>-daily-snapshots` policy to the VM's disk. Restoring from a snapshot is an owner runbook in `globalhost-ops`.

If the publish job ever fails with `release-exists`, an earlier publish of that commit stopped partway. Delete `releases/<sha>/` in the bucket and re-run the job.

The first release creates `genesis.json` in the bucket, create-only. From then on the signer refuses to publish while `current.json` is missing (`history-missing`). Without that check, deleting `current.json` would restart the history at `seq` 1, which a VM rebuilt from nothing would accept. Starting the history over is a deliberate owner action: delete `genesis.json`, and on an existing VM clear `state/high-water`.

## Cost (CLAUDE.md #7)

All figures are monthly, at list price:

- **KMS:** one software asymmetric key version, about $0.06, plus signing operations at fractions of a cent.
- **Bucket:** a few GB at most, about $0.02–0.10. Each object under `releases/` is deleted 365 days after upload. GCS lifecycle rules can't count "the last N releases" or spare the one `current.json` names, so the age is long enough that the running release only leaves the bucket after a year without a release. The VM keeps running it either way; only a VM rebuilt from nothing would need a fresh merge.
- **VM polling:** one `current.json` read a minute is about 43k Class B operations, about $0.02. Pulls in the same region cost nothing.
- **Snapshots:** incremental, kept 7 days, roughly $0.05–0.15 depending on how much of the disk is used.

The total is well under $0.50 a month, in line with ADR-0022's "a few cents a month".

On a private repo the release workflow also spends Actions minutes, which count against the free quota. A merge that deploys cleanly takes about 5–10 minutes: setup and the build, the publish, and 1–2 minutes of the observer polling. A failed release takes about 25, because the observer keeps polling for its full 15 minutes.
