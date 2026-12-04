# ADR-0014: Anthropic auth is Workload Identity Federation everywhere; no API keys

- Status: accepted
- Date: 2026-10-29
- Amends: ADR-0004 decision 1, ADR-0011 (session creation), ARCHITECTURE §2.4 and §5.1
- Amended 2026-11-03: the dispatcher's rule, first described as one per repo with an exact immutable subject, is one rule for all the owner's repos, as set up for numu-know; the shadow reviewer's rule (ADR-0018) is added. Per-repo rules meant Console setup for every new repo. See the dispatcher row and the last consequence.
- Amended 2026-12-02 (P25-01, ADR-0022 §4): the nightly cleanup gets its own rule, to delete private repos' finished Managed Agents sessions. See the cleanup row.

## Context

ADR-0004 had unattended runs authenticate with an API key from the linked Console org, stored in Secret Manager. ADR-0012 then moved the security audit to Anthropic Workload Identity Federation (WIF): the job exchanges a short-lived OIDC token for a ~10-minute Anthropic token, and no key exists to leak or rotate. WIF tokens bill to their workspace the same way a key does, so the credit and workspace spend limits work unchanged. Every other factory component that calls Anthropic runs where an OIDC identity is available.

## Decision

1. **No Anthropic API keys in the factory.** Every unattended caller authenticates through WIF to a Console service account. That account is a member of `globalhost-runners` only, and each caller (role) has its own federation rule, so revoking one doesn't affect the others.

   | Caller | OIDC identity | Rule match |
   |---|---|---|
   | Security audit (ADR-0012) | GitHub Actions, environment `security-audit` | immutable subject, claims, CEL (as built) |
   | Dispatcher creating Managed Agents sessions (ADR-0011) | GitHub Actions, environment `globalhost` in each product repo | one rule for all the owner's repos: subject prefix `repo:anlinguist@47403803/*`, claims `repository_owner` and `repository_owner_id`, CEL on `event_name` and `job_workflow_ref` (`.github/workflows/globalhost.yml`) |
   | Shadow reviewer (ADR-0018) | GitHub Actions, environment `globalhost-review` in each product repo | one rule for all the owner's repos: subject prefix `repo:anlinguist@47403803/*`, claims `repository_owner`, `repository_owner_id` and `environment`, CEL on `event_name` and `job_workflow_ref` (`.github/workflows/globalhost-review.yml`) |
   | Nightly cleanup deleting private repos' sessions (ADR-0022 §4) | GitHub Actions, the factory repo's `cleanup.yml` on main (no environment) | exact immutable subject of the factory repo on `refs/heads/main`, claims `repository_owner_id` and `repository_id`, CEL on `event_name` (`schedule`, `workflow_dispatch`) and `job_workflow_ref` (`.github/workflows/cleanup.yml@refs/heads/main`). Same `globalhost-runners` workspace as the sessions it deletes |
   | Cloud Run Job runner (fallback) | Google identity token for `sa:runner` from the metadata server | `sub` = SA unique ID **and** `email`, audience `https://api.anthropic.com` |
   | Local runs (`globalhost run`, owner's machine) | Google identity token for `sa:globalhost-local` (no GCP roles), minted by the owner through `generateIdToken` | same as the runner row |
   | P1-00 spike (local, throwaway) | Google identity token for `sa:globalhost-spike`, minted by the owner through SA impersonation | same as the runner row |
   | G.Host chat backend (ADR-0024; added 2026-12-03, `packages/ghost`) | Google identity token for `sa:globalhost-ghost` from the Cloud Run metadata server (`format=full`) | same as the runner row (`sub` = that SA's unique ID, Pulumi output `ghostServiceAccountUniqueId`, **and** `email`), audience `https://api.anthropic.com`; its own Console service account, scoped to the `globalhost-ghost` workspace only |

   A Managed Agents session itself holds no Anthropic credential. The dispatcher creates and drives it.

   A new product repo needs no Console setup: it reuses the shared dispatcher and review rule and service-account IDs as repo variables. Those IDs aren't secret, but they're set only as repo variables, never written into this public repo. A repo outside the owner's account would need its own rules.
2. **ADR-0004 stands otherwise:** the linked org and credit, auto-reload off, workspaces with spend limits, the factory caps, and the model-per-role rules are unchanged. Its decision 1 now reads "unattended runs authenticate with WIF tokens for service accounts in the linked org".
3. **Exceptions need an ADR.** If a future host has no OIDC identity (for example a Cloudflare Worker hosting the Phase 3 chat agent), using a key there requires its own ADR. The key would live in Secret Manager, in its own workspace with a spend limit.

## Consequences

- **Secret Manager loses `anthropic-api-key`** (P1-04). `sa:runner` reads no secrets.
- **The fallback runner's residual risk shrinks.** An agent in the container can still mint Anthropic tokens through the metadata server, but only ~10-minute ones, only while the job runs, and capped by the workspace limit. There's no long-lived key to take away.
- **Owner setup per caller (role), not per repo:** one Console service account plus one federation rule, using the Connect workload wizard. Its IDs become non-secret config (repo variables or runner env).
- **Owner-wide rules trust the workflow file, not the repo.** Any repo of the owner whose `globalhost.yml` (or `globalhost-review.yml`) runs for an allowed event can mint a runner token, all billed to `globalhost-runners` under its spend limit. The review rule also requires environment `globalhost-review`, which only the default branch can deploy to. The dispatcher rule has no `environment` claim yet; adding `environment` = `globalhost` would give it the same deployment-branch guarantee, and is an owner follow-up in Console.
- **The runner key created in P0-04 is unused.** The owner deletes it in Console.
