# ADR-0035: Cloudflare Workers parts: release and preview

- Status: proposed
- Date: 2026-12-11
- Relates to: ADR-0007 (previews), ADR-0016 (no Cloudflare credential in a workflow), ADR-0017 and ADR-0019 (release observer), ADR-0022 §10 (health contract), ADR-0026 (guest shares), ADR-0033 (release safety)
- PLAN: P25-10

## Context

The factory previews and releases only what runs on Google Cloud: a Cloud Run tag per pull request, and three release adapters that deploy to or observe GCP. The landing page (`packages/site`, P25-09) is a Cloudflare Worker with static assets, deployed by the owner with Wrangler, like the app and MCP Workers. The owner wants it to stay a Worker and wants the factory to preview and release Workers (2026-12-11).

ADR-0016 decided that no workflow holds a Cloudflare credential; only the owner's `pulumi up` does. A Worker can't be deployed or previewed from CI without one, so this ADR amends that rule for one narrow case.

Cloudflare now has Worker Previews (`wrangler preview --name <name>`, Wrangler 4.135.0 or later): an isolated copy under the same Worker with its own settings, deleted with `wrangler preview delete`. Access can gate one Worker's previews and leave its production hosts public (`preview_worker` destination). An account API token can be scoped to named Workers.

## Decision

1. **A `cloudflare-workers` deploy adapter.** Config: `worker` (script name), `healthUrl`, `wranglerConfig` (default `wrangler.jsonc`, relative to the part), `releaseInputs`. Its release execution set is the release workflow and the part's Wrangler configuration, since routes, custom domains and bindings are whatever that file says. The Worker's own code is not in the set.

2. **"Deployed" is the Worker reporting the commit.** A released Worker serves the ADR-0022 §10 health contract, `GET /api/health` → `200 {"commit":"<sha>"}`; the deploy job passes the commit as a plain variable. The observer polls that URL for up to 5 minutes and holds no Cloudflare or GCP identity. A hand deploy reports no commit, so it can never close an issue.

3. **ADR-0016's rule is amended, not dropped.** A workflow may hold a Cloudflare token only if all of these hold:
   - it is an account API token scoped to that product's Worker(s) and nothing else: no DNS, Access, KV, zone settings or other scripts;
   - it lives in Secret Manager and is read through a WIF provider bound to the default branch's workflow file and a named environment, like every other deploy identity (never a GitHub secret);
   - the job that reads it runs no product code: it takes the default branch's Wrangler configuration and a build made by a job with no credentials, and refuses a configuration with a `build` command.
   Routing and Access configuration stay with Pulumi (ADR-0026 unchanged). The preview pipeline for Cloud Run parts still holds no Cloudflare credential.

4. **Release workflow** (rendered by the adapter, replacing the observer-only template): `verify` (owner merge), `build` (no identity or secrets; uploads the build output), `deploy` (environment `release`; pinned Wrangler; `wrangler deploy` of the built output with the commit variable, then the health check, and a rollback to the previous version if the check fails), `observe`. One deploy switches all traffic, so the adapter will declare a build/deploy split and auto-rollback but no staged rollout, and L3 stays refused (as for `gce-vm-pull`). Gradual deployments can come later.

5. **Previews use Worker Previews, on `workers.dev`, behind Access.** The same two-workflow split as ADR-0016: an untrusted build on `pull_request`, then a default-branch `workflow_run` job that runs `wrangler preview --name pr-<n>`, comments the address and takes screenshots; PR close runs `wrangler preview delete`, and the nightly cleanup deletes previews of closed PRs. Pulumi creates one Access application per Worker with a `preview_worker` destination (owner allowed, the screenshot service token allowed), so production stays public and previews don't.
   - The address is `pr-<n>-<worker>.<account>.workers.dev`, not `<product>-<part>-pr-<n>.globalhost.ai`. A custom preview domain would need a certificate two labels deep, which the Free plan doesn't issue, and the preview router proxies only to `*.run.app` on purpose.
   - Guest shares (ADR-0026) don't cover Worker previews in this version.
   - Preview settings come from the `previews` block of the default branch's Wrangler configuration; a preview gets no production secrets.

6. **A `worker` profile** (detect a Wrangler configuration, verify steps, preview kinds `url` and `screenshots`), and core stops requiring `environments` for a hosted preview whose profile declares `preview.needsEnvironments: false`. Core still names no platform. Until stage 3 a Worker part can be released but not previewed.

7. **Stages**, each its own PR:
   1. the adapter, the observer branch and the health endpoint on `packages/site` (this PR; nothing deploys);
   2. the release workflow, its deploy step and the Pulumi identity and secret; before it is built, check live that a Worker-scoped token can deploy a Worker with a custom domain and can't touch another script;
   3. previews: workflows, the Access application, cleanup; before it is built, check live that the `preview_worker` destination can be managed from the pinned Pulumi provider and that the gate holds on a preview address;
   4. the `worker` profile and the core validation change;
   5. onboard the landing page.

## Where the landing page lives

Its own product repo (owner, 2026-12-11). Product machinery is per repository, and ADR-0015 keeps the factory repo at L2 or below so agents can't change the factory's own kernel unreviewed; onboarding the factory repo for one package would have needed a path policy that doesn't exist. Stage 5 moves `packages/site` out, with `infra/factory`'s `site` flag and the brand assets it builds from, once stages 2 to 4 are in. Until then it stays here and is deployed by hand.

## Consequences

- A Cloudflare credential exists outside `pulumi up` for the first time. Its blast radius is one Worker: a job that misused it could replace that Worker's code or routes, not reach DNS, Access or another product.
- The release observer needs no cloud identity for a Worker part, so a Workers-only product needs no GCP prod project.
- Preview addresses for Worker parts don't follow the `<product>-<part>-pr-<n>.globalhost.ai` convention, and the account's `workers.dev` subdomain appears in PR comments.
- A Worker that redirects every host but its own (as `packages/site` does) needs a preview variable that tells it which host it is on, or its preview only redirects to production.
- No new paid resource: Worker Previews and Access for Workers are on the Free plan (100 previews per Worker).
- `docs/PROFILES.md` listed `cloudflare-workers` as "`wrangler deploy` with scoped token" without saying where the token lives; this ADR is that answer.
