# ADR-0036: Dev data is reseeded from the default branch

- Status: accepted
- Date: 2026-12-11
- Relates to: ADR-0007 (previews use dev data only), ADR-0016 (identities pinned to the default branch's workflow), ADR-0017 (the release observer's provider, which this copies)

## Context

A product's previews read its `<product>-dev` project, whose data comes from fixtures in the repo (numu-know: `seed/fixtures.mjs`, written by `npm run seed:dev`). Seeding was manual, so the dev project lagged the fixtures: numu-know's was last seeded at its #22, and the audio fixture from #46 never reached any preview.

## Decision

- **A trusted workflow reseeds on merge.** The product repo's `globalhost-seed.yml` (template in `templates/.github/workflows/`) runs on a push to the default branch that touches `seed/**` (or the workflow itself), and by hand (`workflow_dispatch`). One run at a time. It installs dependencies with no install scripts before it has credentials, then runs `npm run seed:dev -- --skip-users` against the dev project.
- **A new dev-only identity, opt-in per preview product.** `previews[].seed: true` creates `<product>-dev-seeder` in `globalhost-factory`, like the release observer. Its grants are on the dev project only: `roles/datastore.user`, and a custom role `globalhostDevSeederObjects` (`storage.objects.create` and `storage.objects.delete`, which overwriting an object needs) bound on the dev project's default bucket `<dev project>.firebasestorage.app`, not project-wide. No Firebase Auth role: test users stay a manual step.
- **Pinned to the default branch's workflow.** WIF provider `<product>-seed` requires the owner and repository IDs, `event_name` `push` or `workflow_dispatch`, `ref` the default branch, both `job_workflow_ref` and `workflow_ref` equal to the default branch's `globalhost-seed.yml`, and a GitHub-hosted runner. The SA is bound through `attribute.dev_seed/<repo id>`, which no other provider maps. A PR, another branch, or another workflow can't mint it.

## Consequences

- Previews see new fixtures shortly after the PR that adds them merges; until then a PR adding a fixture previews without it.
- The seed runs code from the default branch with dev write access, so what reaches dev data is what was merged (by an owner, or at L3 by the merge policy). A leaked token could read, overwrite or delete dev Firestore documents and overwrite or delete any object in the dev bucket (not only the seed's paths); it can't list the bucket or read objects it didn't write, or reach users, other buckets or prod. If the bucket uses fine-grained ACLs rather than uniform access, the seeder owns the objects it writes and could read them or change their ACLs, so the bucket should use uniform access.
- The bucket binding needs the default bucket to exist: create it (Firebase console, Storage) before the first `pulumi up` with `seed: true`. With `storage` set (amendment below), Pulumi also adopts it.
- The product's seed script keeps its own refusal of non-`-dev` projects; the identity has no prod access either way.
- The seed script must accept a workload identity federation credentials file. firebase-admin before 13 refuses one when the app is created, though its Firestore and Storage clients support it; numu-know's seed hides the file from firebase-admin for that one call.
- Cost: none beyond a few Actions minutes per seed change.

## Amendment 2026-12-14: the default bucket, its rules and the runtime's read

numu-know's story page reads seeded audio, so on 2026-12-14 the owner made three things by hand in `numu-know-dev`: the default bucket (Firebase Storage API, us-central1, uniform access), Storage rules that make `stories/**` publicly readable and nothing else, and `roles/storage.objectViewer` for `preview-runtime` on that bucket (the page checks that a file exists with the Admin SDK). They are now in Pulumi.

- **A separate opt-in, `previews[].storage`.** `seed` is about the seeder identity; a product can serve files from the bucket without seeding it, and the rules are data that need a field anyway. `storage.rules` is the rules source, verbatim, in `Pulumi.prod.yaml`: the smallest place Pulumi can read (a `storage.rules` file in the product repo would leave Pulumi applying text it can't see). The schema refuses rules that don't start with `rules_version = '2'` and `service firebase.storage`, or that mention `write`, `create`, `update` or `delete` anywhere: clients never write to a dev bucket. What clients may read is not checked: the PR review is the gate. The Firebase resources bill their API calls to the dev project, which enables those APIs; the factory project doesn't.
- **The bucket is always imported and protected, never created.** Only Firebase can create a `*.firebasestorage.app` bucket. Pulumi imports it and its Firebase link with their live settings, and adds no lifecycle or soft delete changes.
- **Rules and the grant are imported once.** `storage.importRulesetId` names the hand-made ruleset: the first `pulumi up` imports it, its release `firebase.storage/<bucket>` and the runtime grant, and changes nothing live. Without it, Pulumi creates them. A later `rules` change replaces the ruleset and moves the release to it.
- **The runtime reads one bucket.** `preview-runtime` gets `roles/storage.objectViewer` on `<dev project>.firebasestorage.app` only (get and list objects there), no project-wide Storage role. Preview code is PR code, so any PR's preview can list and read every object in that bucket: the seed's output and anything uploaded by hand, not only what the public rules expose under `stories/`. Keep nothing in a dev bucket that a PR shouldn't see.
