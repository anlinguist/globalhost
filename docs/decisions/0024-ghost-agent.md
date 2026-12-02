# ADR-0024: G.Host is a dedicated agent with its own harness, beside the MCP server

- Status: proposed
- Date: 2026-12-02
- Amends: ADR-0003 (the chat agent runs on WIF, not an API key), PLAN Phase 3
- Relates to: ADR-0011 (Managed Agents), ADR-0014 (no API keys), ADR-0021 (MCP surface), ADR-0023 (new products)

## Context

ADR-0021 lets any MCP client, such as Claude's apps on the owner's subscription, act on the factory. The owner also wants a dedicated agent, G.Host (owner, 2026-12-01). It would have its own harness, a connectors gateway, skills, project memory and project management, things a generic chat client can't keep between conversations. Mockups: the "G.Host agent mockups" design canvas covers Today, Chat, Ship, a live run, Projects, the gateway and new products.

ADR-0003 had G.Host's chat on an API key in a Cloudflare Worker. ADR-0014 rules out API keys unless an ADR makes the exception. A Worker has no OIDC identity, so it can't use WIF.

## Decision

1. **Two front doors, one set of rules.** Any MCP client reaches the factory through the ADR-0021 server. G.Host is a second client of the same tools, not a parallel path:
   - every action is still a GitHub operation made as the owner;
   - `ship` still needs the passkey;
   - untrusted text is still fenced;
   - the same taint rule applies.
2. **G.Host's brain runs where WIF works.** The backend is a Cloud Run service, `globalhost-ghost`, scaling to zero. It authenticates to Anthropic with its Google identity token through a new federation rule (an ADR-0014 table row), and to the ADR-0021 server as an OAuth client like any other, so it holds no GitHub credential of its own. No API key exists.
3. **The front end is the PWA** (ADR-0003) at `app.globalhost.ai` on Cloudflare Pages, behind its own Access application (ADR-0016). It has the inbox, chat, Web Push and passkey prompts.
4. **The harness:** each conversation is a Managed Agents session (ADR-0011) with the role `ghost`, whose prompt and skills are versioned in `packages/roles` and `skills/`. It runs in a session that holds:
   - no write credentials;
   - the ADR-0021 tools, reached through the backend;
   - read-only connectors.
5. **The connectors gateway** is the backend's list of which MCP servers and read scopes each product's agents may use:
   - GitHub through ADR-0021;
   - Cloudflare, GCP, Sentry and PostHog read-only;
   - per-product dev write access, where an integration has a dev tier.

   Credentials live in Managed Agents vaults (egress substitution) or Secret Manager, never in prompts. Prod write access through a connector needs an `ops:` request and `approved:ops` (SDLC.md).
6. **Memory and project management are GitHub plus one bucket prefix.**
   - Plans, decisions and status stay in issues, PRs and `docs/product/*` (CLAUDE.md #2).
   - G.Host's own memory is a per-product summary in `gs://globalhost-control/ghost/<repo-id>/`. It can be rebuilt from GitHub, so it's a cache, not a source of truth.
   - Project views (Today, Projects) are GitHub queries.
7. **Cost:**
   - G.Host's model usage bills the factory's Console org through WIF, inside the ADR-0004 caps. It gets its own daily cap in `limits` and appears in the nightly metrics (ADR-0020).
   - Light use, such as triage, Today and short chats, should cost cents a day. Long planning sessions are where spend goes, which is why the MCP route on the owner's subscription stays first-class.
   - Cloud Run, Pages and Push are free-tier at this volume.

## Consequences

- Phase 3 is reordered: ADR-0021 first (P25-02 to P25-04), then the G.Host backend and harness, then the PWA. The PWA's chat agent "(API key)" line in PLAN becomes "(WIF, Cloud Run)".
- **New identities,** recorded in ARCHITECTURE §5.1 when they're built:
  - `sa:globalhost-ghost`;
  - its Anthropic federation rule;
  - its OAuth client registration on the MCP server.
- **Open questions for the owner,** before building:
  - Does G.Host run builds itself, or only file and label so the existing dispatcher builds? Recommended: only file and label, so there's one build path.
  - How much does it spend on its own initiative, for example a morning digest? Recommended: nothing scheduled until the owner turns it on.
