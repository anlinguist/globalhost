# ADR-0021: The owner's phone surface is a remote MCP server, acting as the owner

- Status: proposed
- Date: 2026-12-01
- Amends: ADR-0003 (the PWA moves behind this; its auth model carries over)
- Relates to: ADR-0006 (ship), ADR-0014 (no API keys), ADR-0015 (merge policy), ADR-0016 (preview identities)

## Context

The owner wants to run the factory from a phone, and from other agents they already pay for (Claude's apps on a subscription). ADR-0003 planned a PWA with its own chat agent on an API key. A remote MCP server gets most of that sooner. Claude's web, desktop and mobile apps all use a connector added once on claude.ai, and so can any other MCP client. The chat runs on the owner's subscription, so the factory needs no API key and ADR-0014 stands.

The trust gate only counts an approval whose GitHub `sender` is the owner. Whatever this server does must therefore happen as the owner, not as `globalhost-ai[bot]`.

## Decision

1. **Host:** a Cloudflare Worker at `mcp.globalhost.ai`, built in `packages/mcp`. It speaks streamable HTTP MCP. Its only state is one Durable Object holding OAuth grants. Workers free tier; no GCP cost.

2. **Two-hop auth, owner only.**
   - **Client to server:** MCP's OAuth 2.1 flow with PKCE and dynamic client registration (`@cloudflare/workers-oauth-provider`). Grants are bound to the client's redirect URI; access tokens last 1 hour and refresh tokens 30 days. Revoking all grants is one admin call, and rotating the Worker's signing secret also does it.
   - **Server to GitHub:** sign-in goes through a new GitHub App, `globalhost-owner` (the owner creates it), using user-to-server tokens. Its permissions: issues and pull requests write; contents write, needed only to merge; checks, actions and metadata read. It has no workflows, administration or secrets permissions. The callback refuses every GitHub user except id 47403803. The user token is encrypted (AES-GCM, key in a Worker secret) inside the Durable Object and is never returned to the client. Expiry is GitHub's: 8 hours, refreshed for up to 6 months.
   - This is a different App from `globalhost-ai`, so the bot identity, whose actions never count as approval, stays separate from the owner's.

3. **Tools map 1:1 to GitHub operations** (CLAUDE.md #2). Nothing else is written, and nothing is cached except the grants.

   | Tool | Effect | MCP hint |
   |---|---|---|
   | `products`, `inbox`, `item`, `status` | read: installed repos, what needs the owner, one issue/PR with preview, CI, review and cost; spend and the kill switch | read-only |
   | `file_idea` | open an issue in a product repo | — |
   | `plan`, `build` | add `factory:plan` / `factory:build` | — |
   | `steer` | comment on a factory issue or PR (the redirect path) | — |
   | `discard` | close an issue or PR | destructive |
   | `ship` | guarded merge (below) | destructive |

   Pausing, budgets and new products come later (ADR-0023). Each needs its own tool and is reviewed then.

4. **Untrusted text stays data.** Every read result fences non-owner text: issue and PR bodies, comments, reviews and CI output from anyone but the owner go through `packages/sanitize` and come back marked untrusted. Writes take only what the client passes in. A tool never acts because of what a result said.

5. **`ship` is deterministic and fails closed.** The client's model can be talked into calling it, so the server decides whether a merge happens. It merges only when all of these hold:
   - the PR's head branch is `factory/issue-<n>`, opened by `globalhost-ai[bot]`, for an issue the owner opened or labelled;
   - the caller passed `expected_head_sha`, and the PR's head equals it, so the merge is the commit the owner looked at;
   - every required check passed on that SHA, and the factory's own CI check is present;
   - no `needs:owner-approval` label, unless an owner-applied `approved:*` label is bound to that head;
   - the PR isn't a draft, has no merge conflict, and the kill switch isn't on.

   The merge uses GitHub's `sha` precondition and squash. Anything else returns the reason and does nothing. Until P2-04 lands, this is the ship action ADR-0006 describes, without the rebase. When it does, `ship` calls it.

6. **Logs:** structured JSON with the tool, repo, number and outcome. Tokens and tool arguments containing text are never logged.

## Consequences

- The Worker holds a credential that can merge and comment as the owner on the repos the App is installed on. That makes it the factory's most sensitive component after the release identities. Mitigations:
  - the single-user check at the callback;
  - short-lived client tokens;
  - the App's narrow permissions: no workflow edits, so it can't touch the release path or the WIF-bound deploy credentials;
  - the `ship` guard;
  - the kill switch, checked on every write.
- A stolen client token can do what the owner can do in GitHub's web UI for those repos, within those permissions, until it expires or is revoked. Prod still changes only by merge, and the release identities remain bound to the default branch and its workflow (ADR-0006 §3).
- The PWA (ADR-0003) is still wanted for push notifications and a visual inbox. It reuses this server's GitHub App and grant model instead of adding its own.
- Cost: $0 at this volume (Workers and Durable Objects free tiers). The client's model usage is on the owner's plan.
- Setup by the owner, outward-facing: creating the `globalhost-owner` App, the `mcp.globalhost.ai` DNS route, and the Worker secrets.
