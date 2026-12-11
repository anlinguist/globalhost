# ADR-0035: Cloudflare Workers parts: release and preview

- Status: accepted (owner, 2026-12-11)
- Date: 2026-12-11
- Relates to: ADR-0007 (previews), ADR-0016 (no Cloudflare credential in a workflow), ADR-0017 and ADR-0019 (release observer), ADR-0022 §10 (health contract), ADR-0026 (guest shares), ADR-0033 (release safety)
- PLAN: P25-10

## Context

The factory previews and releases only what runs on Google Cloud: a Cloud Run tag per pull request, and three release adapters that deploy to or observe GCP. The landing page (`packages/site`, P25-09) is a Cloudflare Worker with static assets, deployed by the owner with Wrangler, like the app and MCP Workers. The owner wants it to stay a Worker and wants the factory to preview and release Workers (2026-12-11).

ADR-0016 decided that no workflow holds a Cloudflare credential; only the owner's `pulumi up` does. A Worker can't be deployed or previewed from CI without one, so this ADR amends that rule for one narrow case.

Cloudflare now has Worker Previews (`wrangler preview --name <name>`, Wrangler 4.135.0 or later): an isolated copy under the same Worker with its own settings, deleted with `wrangler preview delete`. Access can gate one Worker's previews and leave its production hosts public (`preview_worker` destination). An account API token can be scoped to named Workers.

## Decision

1. **A `cloudflare-workers` deploy adapter.** Config: `worker` (script name), `healthUrl`, `wranglerConfig` (default `wrangler.jsonc`, relative to the part), `releaseInputs`. Its release execution set is the release workflow and every Wrangler configuration file name (`wrangler.json`, `wrangler.jsonc`, `wrangler.toml`) in the configured file's directory, since routes, custom domains and bindings are whatever Wrangler reads there. The configured file must be tracked: not under `dist`, `build`, `out` or `node_modules`. The Worker's own code is not in the set.

2. **"Deployed" is the Worker reporting the commit.** A released Worker serves the ADR-0022 §10 health contract, `GET /api/health` → `200 {"commit":"<sha>"}`; the deploy job passes the commit as a plain variable. The observer polls that URL for up to 5 minutes and holds no Cloudflare or GCP identity. A hand deploy that doesn't set that variable reports no commit, so it can't close an issue. As with a VM, this trusts the Worker's code to report the variable honestly: a Worker that reported a commit of its own choosing would confirm a release that didn't happen, and that code reaches prod only through a merge.

3. **ADR-0016's rule is amended, not dropped.** A workflow may hold a Cloudflare token only if all of these hold:
   - it is an account API token scoped to that product's Worker(s) and nothing else: no DNS, Access, KV, zone settings or other scripts;
   - it lives in Secret Manager and is read through a WIF provider bound to the default branch's workflow file and a named environment, like every other deploy identity (never a GitHub secret);
   - the job that reads it runs no product code and takes nothing but data from the build: it passes Wrangler the default branch's configuration file explicitly (`--config`), from a checkout of the default branch; it refuses a configuration with a `build` command; it works in a directory holding only that file and the build output; and it refuses a build output containing a Wrangler configuration, a `.wrangler/` directory or any `.env*` or `.dev.vars*` file, each of which can redirect Wrangler or its credential;
   - a token that can deploy production is never read by a job that handles a pull request's output (decision 5).
   Checked live on 2026-12-11 against `globalhost-site`, with an account token holding only "Individual Workers Editor" on that one Worker (policy resource: the account, then `com.cloudflare.edge.worker.script.<the script's tag>`; the script's name in that place is accepted and matches nothing):
   - it reads and changes that Worker's versions, deployments, settings and secrets, and is refused on every other Worker, on custom domains, KV and API tokens; zone and Access lists come back empty;
   - `wrangler versions upload` followed by `wrangler versions deploy` works and the health endpoint then reports the commit passed as a variable;
   - `wrangler deploy` uploads the code and then fails, because it also applies routes and custom domains and the token can't see the zone.
   So the release job uses the two `versions` commands and holds no zone permission. Routes, custom domains, cron triggers, queue consumers and Durable Object migrations are not something a release can change: only `wrangler deploy` applies them, so the owner applies them once by hand, and a merged change to them takes effect only when the owner does that again (an upload with a pending migration fails until then). The owner creates the token in the dashboard and sets it once as secret Pulumi config, and Pulumi writes it to Secret Manager; the stack doesn't mint it, because a stack token that can create tokens can create any. Routing and Access configuration stay with Pulumi (ADR-0026 unchanged). The preview pipeline for Cloud Run parts still holds no Cloudflare credential.

4. **Release workflow** (rendered by the adapter, replacing the observer-only template): `verify` (owner merge), `build` (no identity or secrets; uploads the build output), `deploy` (environment `release`; pinned Wrangler; `wrangler versions upload` of the built output with the commit variable, `wrangler versions deploy` of that version, then the health check, and a deploy of the version that served before if the check fails and exactly one did), `observe`. One deploy switches all traffic, so the adapter will declare a build/deploy split and auto-rollback but no staged rollout, and L3 stays refused (as for `gce-vm-pull`). Gradual deployments can come later.

5. **Previews use Worker Previews, served on the usual preview host through the preview router** (owner, 2026-12-11). The same two-workflow split as ADR-0016: an untrusted build on `pull_request`, then a default-branch `workflow_run` job that runs `wrangler preview --name pr-<n>`, comments the address and takes screenshots; PR close runs `wrangler preview delete`, and the nightly cleanup deletes previews of closed PRs.
   - The address is `<product>-<part>-pr-<n>.globalhost.ai`, like every other preview. The preview router gains a second kind of origin: for a part Pulumi lists as a Worker, it proxies to that Worker's preview at `pr-<n>-<worker>.<account>.workers.dev`. The origin host is built from the PR number and from a Worker name and account subdomain set by Pulumi, each matched against a closed pattern, never from the request. The owner signs in through the previews' existing Access application, which doesn't change, and screenshots go through the public host as they do for other previews.
   - The `workers.dev` address is not a way around the router. Pulumi creates one Access application per Worker with a `preview_worker` destination whose only policy allows a service token made for that Worker's previews. The router holds that token as a secret set by Pulumi; no workflow holds it. The router adds it only on a request to that Worker's preview origin and still strips any a client sends. Production hosts stay public.
   - A Worker preview has no `access-guard` to check the visitor a second time, so the router does: on the owner host it verifies the Access JWT against the owner application's AUD before it forwards, and it removes every Access header and cookie before adding the service token.
   - Guest shares (ADR-0026) cover Worker previews: the router already decides who gets in on a `-share` host. A Worker preview has no `access-guard` behind it, so the service token is the second check there.
   - Preview code is untrusted. If Access passes the service-token headers on to the origin, a preview could read the token. It opens only the previews of that same Worker, which is why there is one token per Worker and not one for the router. Stage 3's live check establishes whether the headers are passed on.
   - Not chosen: a custom preview domain on the Worker (`pr-<n>.preview.globalhost.ai`) needs a certificate two labels deep, a paid add-on; previews enabled on the apex would contend with the router's `*.globalhost.ai` route; `workers.dev` addresses alone (this decision's first draft) break the naming convention and leave guest shares out.
   - Preview settings come from the `previews` block of the default branch's Wrangler configuration. Cloudflare documents that previews don't inherit production settings or secrets; stage 3's live check confirms it for this account (a preview can't read a production secret or use a production binding such as `send_email`) before previews are built.
   - The preview job handles a pull request's build, so it must not hold a credential that can deploy production (non-negotiable 6). A preview of the production Worker would need a token on the production Worker, and the account offers no per-Worker permission narrower than Editor, which can deploy production (permission groups listed live, 2026-12-11). So previews deploy to a separate preview-only Worker, `<worker>-preview`, which Pulumi creates empty, with its own token scoped to it. It has no routes, no custom domain and none of production's secrets or bindings. Stage 3's live check confirms that token can create and delete previews of that Worker.

6. **A `worker` profile** (detect a Wrangler configuration, verify steps, preview kinds `url` and `screenshots`), and core stops requiring `environments` for a hosted preview whose profile declares `preview.needsEnvironments: false`. Core still names no platform. No profile allows the adapter until then, so no real `factory.yaml` can use it before stage 4.

   Checked live on 2026-12-11 with an empty Worker `globalhost-site-preview` (the Worker stays; the previews, the Access application and the service token made for the check are deleted):
   - `wrangler preview --name pr-<n>` needs a `previews` block in the configuration and gives the preview only what that block declares. The preview answers at `pr-<n>-<worker>.<account>.workers.dev` and each of its deployments at `<id>-<worker>.<account>.workers.dev`. Both are public until gated. The Worker needs `preview_urls` on, or a preview gets no address at all;
   - an Access application with a `preview_worker` destination (`worker_id` is the script's tag) and one service-token policy gates both addresses: a direct request gets 403, a wrong secret 401, the service token 200. The pinned Pulumi provider has the destination type;
   - the service token's headers don't reach the preview's code. Access replaces them with its JWT and a session cookie. A preview could replay that session against other previews of the same Worker until it expires, so the application's session is short and there is one application and token per Worker;
   - a Worker fetching the preview's `workers.dev` address from the same account gets error 1042, and gets through with the `global_fetch_strictly_public` compatibility flag. The preview router needs that flag;
   - `wrangler preview delete --name pr-<n>` removes the preview and its addresses.
   - a token with "Individual Workers Editor" on the preview Worker alone creates and deletes its previews, and is refused on the production Worker and the router. Whether previews get addresses is the Worker's own `preview_urls` setting, applied when the Worker is deployed, not something `wrangler preview` reads from the configuration it is given: Pulumi sets it on the preview Worker.

7. **Stages**, each its own PR:
   1. the adapter, the observer branch and the health endpoint on `packages/site` (built; nothing deploys);
   2. the release workflow, its deploy step and the Pulumi identity, token and secret (built; the live check is done, decision 3);
   3. previews (after stage 4, which they need), in two PRs. First the edge (built): the preview router's Worker origin, the preview-only Worker, its Access application and service token; the live checks are done (decision 5). Then the workflows: the build, the preview job with its own identity and token, the comment and screenshots, teardown and cleanup. Still to check at the first apply: that `wrangler preview` works on a Worker Pulumi created with no code, and that a preview can't read a production secret or binding;
   4. the `worker` profile and the core validation change (built, ahead of 2 and 3 because it needs nothing from Cloudflare);
   5. onboard the landing page.

## Where the landing page lives

Its own product repo (owner, 2026-12-11). Product machinery is per repository, and ADR-0015 keeps the factory repo at L2 or below so agents can't change the factory's own kernel unreviewed; onboarding the factory repo for one package would have needed a path policy that doesn't exist. Stage 5 moves `packages/site` out, with `infra/factory`'s `site` flag and the brand assets it builds from, once stages 2 to 4 are in. Until then it stays here and is deployed by hand.

## Consequences

- A Cloudflare credential exists outside `pulumi up` for the first time. Its blast radius is one Worker: a job that misused it could replace that Worker's code, settings and secrets (and so read what the Worker can read), not its routes or custom domains, and not DNS, Access or another product.
- The release observer's check uses no cloud identity for a Worker part, so a Workers-only product needs no GCP prod project. The existing observer-only workflow template still authenticates to GCP first; the release workflow of stage 2 is what runs the observer for such a product.
- Worker previews keep the `<product>-<part>-pr-<n>.globalhost.ai` convention, the owner's sign-in and guest shares. In exchange the preview router's origin allow-list, `*.run.app` only until now, widens to named Worker previews, and the router holds one Access service token per Worker that has previews.
- A Worker that redirects every host but its own (as `packages/site` does) needs a preview variable that tells it which host it is on, or its preview only redirects to production.
- No new paid resource: Worker Previews and Access for Workers are on the Free plan (100 previews per Worker).
- `docs/PROFILES.md` listed `cloudflare-workers` as "`wrangler deploy` with scoped token" without saying where the token lives; this ADR is that answer.
