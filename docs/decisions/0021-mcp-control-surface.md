# ADR-0021: The owner's phone surface is a remote MCP server, acting as the owner

- Status: proposed
- Date: 2026-12-01
- Amends: ADR-0003 (the PWA moves behind this and reuses its auth), ADR-0015 §7 (text written through this server is tainted)
- Relates to: ADR-0006 (ship), ADR-0014 (no API keys), ADR-0016 (preview identities)

## Context

The owner wants to run the factory from a phone, and from agents they already pay for (Claude's apps on a subscription). ADR-0003 planned a PWA with its own chat agent on an API key. A remote MCP server gets most of that sooner. Claude's web, desktop and mobile apps all use a connector added once on claude.ai, and so can any other MCP client. The chat runs on the owner's subscription, so the factory needs no API key and ADR-0014 stands.

The trust gate only counts an approval whose GitHub `sender` is the owner, so this server has to act as the owner, not as `globalhost-ai[bot]`. Two things follow:
- The server holds an owner credential. It's a proxy between OAuth clients and GitHub, the setup where the MCP spec warns about confused deputies.
- Everything it writes is text a model composed, possibly after reading untrusted content.

## Decision

### Hosting and auth

1. **Host:** a Cloudflare Worker at `mcp.globalhost.ai`, built in `packages/mcp`. It speaks streamable HTTP MCP. Its state is one Durable Object holding grants, pending confirmations and passkey credentials. Workers free tier; no GCP cost.
   - Cloudflare Access can't sit in front of it: MCP clients do their own OAuth and can't present an Access session.
   - So the server's own auth replaces Access, unlike the previews and the PWA (ADR-0003, ADR-0016).

2. **Client to server: no open registration.**
   - The server implements MCP's OAuth 2.1 with PKCE. Clients are pre-registered or come from an allowlist of redirect URIs: Claude's connector callbacks, and any other client the owner adds by config.
   - A client with an unknown redirect URI is refused before any sign-in.
   - Every authorization shows the server's own consent page naming the client and its redirect host. It needs the owner's passkey (WebAuthn), so a silent GitHub re-authorization can't complete a grant alone.
   - Access tokens last 1 hour and refresh tokens 7 days. Revoking all grants is one admin call.

3. **Server to GitHub:** a new GitHub App, `globalhost-owner` (the owner creates it), with user-to-server tokens.
   - **Permissions:** issues and pull requests write; contents write, used only for merging; checks, actions and metadata read. No workflows, administration or secrets permissions.
   - **Installation:** selected repos only.
   - **Who can sign in:** the callback refuses every GitHub user except id 47403803.
   - **Token storage:** only the user token is kept, encrypted with AES-GCM under a key in a Worker secret. It expires after 8 hours. The refresh token is discarded, so anything stolen from the Worker lasts at most 8 hours.
   - **Expiry:** a tool call after expiry returns a re-sign-in link.
   - The bot App's actions never count as approval, so its identity stays separate.

### Tools and the untrusted-text rule

4. **Tools map 1:1 to GitHub operations** (CLAUDE.md #2):

   | Tool | Effect | Confirmation |
   |---|---|---|
   | `products`, `inbox`, `item`, `status` | read: repos, what needs the owner, one issue/PR with preview, CI, review and cost; spend and pause state | none |
   | `file_idea` | open an issue in a product repo | none |
   | `plan`, `build` | add `factory:plan` / `factory:build` | none |
   | `steer` | comment on a factory issue or PR (the redirect path) | none |
   | `discard` | close an issue or PR | none |
   | `ship` | guarded merge (§6) | passkey, out of band |

   Pausing, budgets and new products are separate tools, reviewed when built. ADR-0023 covers new products.

5. **Untrusted text stays data, and what this server writes is tainted.**
   - Read results fence non-owner text (issue and PR bodies, comments, reviews, CI output) through `packages/sanitize` and mark it untrusted.
   - GitHub records `performed_via_github_app` on every comment, issue and label event this server causes. The trust gate still counts them as the owner, so phone use works at L1.
   - The ADR-0015 merge policy treats them as tainted: an issue or redirect written through this server never makes a PR L3-eligible. The owner always ships those, through `ship` or GitHub.
   - The builder reads such text as the owner's instructions. That's acceptable because the builder holds no write credentials (CLAUDE.md #3) and nothing it produces merges without the owner.

### Ship

6. **`ship` is decided by the server and confirmed by the owner outside the chat.**
   - The model can be talked into calling `ship`, and it chooses the SHA it passes, so `ship` only creates a pending confirmation.
   - It returns a link to a server page showing:
     - the PR title;
     - the head SHA;
     - the diffstat;
     - the review verdict;
     - the preview link.
   - The owner taps Confirm, which needs their passkey. Nothing merges until they do.
   - At confirmation time the server re-checks everything and merges with GitHub's `sha` precondition. It merges only when:
     - the PR's head branch is `factory/issue-<n>`, opened by `globalhost-ai[bot]`, for an issue the owner opened or labelled;
     - the head still equals the SHA shown on the confirmation page;
     - every required check passed on that SHA, including the factory's own CI;
     - a review verdict exists for that head with no escalations (ADR-0015);
     - once P2-03 posts `globalhost/guardrails`, it passed or every trigger has an owner `approved:*` label bound to the head;
     - the PR isn't a draft, has no conflict, and the factory isn't paused (§7).
   - Anything else returns the reason and does nothing. When P2-04 lands, confirmed ships go through its action.

### Pause, rate limits and audit

7. **Pause state the Worker can read without credentials.**
   - Whatever sets `paused` in `gs://globalhost-control/state.json` (the budget-pause function, `globalhost pause`) also writes `{ "paused": <bool> }` to a world-readable object in a separate bucket, `globalhost-public`, that holds nothing else.
   - Every write tool reads it and fails closed if it can't.
   - The dispatcher keeps checking the real flag, so a run can't start while paused either way.
8. **Rate limits:** write tools share a Workers rate limit of 30 per hour. `ship` is limited to 5 per hour.
9. **Audit:** the durable record is GitHub, since every write is an owner-attributed GitHub event that names `globalhost-owner`. Worker logs are structured JSON (tool, repo, number, outcome) and never include tokens or tool text.

## Consequences

- Taking over the Worker, or the Cloudflare account, gets at most an 8-hour owner token for the selected repos, within the App's permissions. It can't merge without the owner's passkey and can't edit workflows, so it doesn't reach prod. It can comment, label, open and close issues and PRs, and push to unprotected branches. That last one is why private repos need enforced rulesets (ADR-0022 §1).
- The MCP Worker is deployed by the owner with Wrangler. The Pulumi Cloudflare token, which edits the preview router, gets no permission over this script, using a separate script-scoped token where Cloudflare supports one. If it can't be scoped, the Cloudflare account's admin access is noted as able to reach this credential.
- ADR-0015 §7 gains the taint rule in §5, and ARCHITECTURE §5.1 gains the `globalhost-owner` row, in the PR that builds this.
- The PWA (ADR-0003) is still wanted for push notifications and a visual inbox. It reuses this server's App, passkeys and grants.
- Cost: $0 at this volume (Workers, Durable Objects, one tiny public object). The client's model usage is on the owner's plan.
- Owner setup, outward-facing:
  - create the `globalhost-owner` App;
  - add the `mcp.globalhost.ai` route;
  - set the Worker secrets;
  - create the `globalhost-public` bucket (Pulumi);
  - register a passkey.
