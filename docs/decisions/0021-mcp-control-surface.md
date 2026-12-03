# ADR-0021: The owner's phone surface is a remote MCP server, acting as the owner

- Status: proposed; amended by ADR-0025 (§6: the ship label is `factory:ship`, and a ship made here is bound to the passkey by an attestation the ship action verifies; §3: `globalhost-owner` gains Commit statuses: read); §3 "Token storage" amended 2026-12-03 (GitHub's refresh token is kept and used)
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
   - **Shared callbacks can't prove whose account a grant lands in.** Claude's callback is the same for every Claude user, so an attacker can start the flow in their own account and send the owner the link. Three things limit that:
     - the consent page warns "continue only if you just pressed Connect";
     - each client has at most one live grant, and a new one revokes the old;
     - `status` lists live grants, and each new grant comments on a pinned issue in the private `globalhost-ops` repo, so GitHub notifies the owner.
   - Access tokens last 1 hour and refresh tokens 7 days. Revoking all grants is one admin call.
   - **Passkeys** (SimpleWebAuthn):
     - The relying party ID is pinned to `mcp.globalhost.ai`, with user verification required.
     - The first registration needs the owner's GitHub sign-in plus a one-time setup secret. Registration then closes.
     - Challenges are single-use and stored in the Durable Object. For `ship` they're bound to the PR and SHA.

3. **Server to GitHub:** a new GitHub App, `globalhost-owner` (the owner creates it), with user-to-server tokens.
   - **Permissions:** issues and pull requests write; checks, actions, contents and metadata read (contents read finds each repo's `factory.yaml`, added when P25-02 was built). **No contents write**: a stolen token can't push to any branch or merge, even where the owner can bypass rulesets. No workflows, administration or secrets permissions either.
   - **Installation:** selected repos only.
   - **Who can sign in:** the callback refuses every GitHub user except id 47403803.
   - **Token storage:** ~~only the user token is kept, encrypted with AES-GCM under a key in a Worker secret. It expires after 8 hours. The refresh token is discarded, so anything stolen from the Worker lasts at most 8 hours.~~ Superseded by the amendment below.
   - **Token storage (amended 2026-12-03, owner's decision):** the Worker keeps both the 8-hour user token and GitHub's refresh token, with their expiries.
     - **What's kept:** the refresh token is the App's user-to-server refresh token (about 6 months, rotated on every use). It needs the App's "User-to-server token expiration" setting opted in. Both tokens are sealed with AES-256-GCM under `TOKEN_ENC_KEY`, each with its own associated data, so one can't be decrypted as the other. They sit in one Durable Object record, so a rotation is stored atomically.
     - **Refresh:** the Worker refreshes when the user token has under 5 minutes left, or once after GitHub answers 401, then retries the call once.
       - Refreshes are single-flight across isolates. A lease in the Durable Object lets one caller use the refresh token while the others wait for the stored result. GitHub invalidates a refresh token when it's used, so a double refresh would break the chain.
       - A refresh that finishes after a sign-in or the admin call isn't stored.
     - **Why:** signing in again every 8 hours made the phone surface impractical. The owner chose a token that renews itself over the 8-hour cap.
     - **The exposure trade:** a stolen copy of the Worker's state plus `TOKEN_ENC_KEY` used to be good for 8 hours. It is now good until revoked. Three things limit that:
       - **Theft detection by rotation:** if GitHub rejects the refresh token (`bad_refresh_token`, `invalid_grant`, or HTTP 401), someone else may have used it. The Worker then:
         - deletes both tokens and records why, never retrying;
         - makes tools tell the owner to sign in again at `/signin`, and to revoke the `globalhost-owner` authorization at github.com/settings/apps/authorizations if they didn't sign in on another device.
       - **Grant-bound deletion:** a theft signal on an MCP grant (a replayed rotated refresh token or authorization code) deletes the GitHub tokens and revokes them at GitHub. So does the last live grant expiring. A grant replaced by a new connection keeps the fresh sign-in that came with it.
       - **The admin revoke:** `/admin/revoke-all` takes the tokens out of the Durable Object, then deletes the owner's whole authorization of the App at GitHub. If the user token has expired, it first refreshes once to get a live one. Deleting the authorization is the only way to end a refresh token. GitHub can't revoke one on its own, so a token pair replaced by a fresh sign-in is dropped from state, not revoked.
     - **Permissions are unchanged:** the refresh token can only mint tokens with the `globalhost-owner` App's permissions, on the selected repos. That means issues and PRs write, contents read, no push or merge.
   - **Expiry:** a tool call returns a re-sign-in link only when there are no tokens, the refresh token has expired, or GitHub rejected it. The rejected case adds the theft warning.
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
   - GitHub records `performed_via_github_app` on comments and issues this server writes. For label events, the dispatcher reads the issue's timeline or events through the API, because the webhook may not carry it. The trust gate still counts these as the owner, so phone use works at L1.
   - The ADR-0015 merge policy treats them as tainted: an issue, a redirect, or a `plan`/`build` label (a plan approval under ADR-0015 §7) made through this server never makes a PR L3-eligible. The owner always ships those, through `ship` or GitHub.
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
   - At confirmation time the server re-checks everything. If they pass, it adds `approved:ship` with a comment naming the SHA. The P2-04 ship action (the `globalhost-merge` App, ADR-0015) does the merge with GitHub's `sha` precondition, so this server never merges. It approves only when:
     - the PR's head branch is `factory/issue-<n>`, opened by `globalhost-ai[bot]`, for an issue the owner opened or labelled;
     - the head still equals the SHA shown on the confirmation page;
     - every required check passed on that SHA, including the factory's own CI;
     - a review verdict exists for that head with no escalations (ADR-0015);
     - once P2-03 posts `globalhost/guardrails`, it passed or every trigger has an owner `approved:*` label bound to the head;
     - the PR isn't a draft, has no conflict, and the factory isn't paused (§7).
   - Anything else returns the reason and does nothing. The ship action re-checks the head and the label binding before merging.

### Pause, rate limits and audit

7. **Pause state the Worker can read without credentials.**
   - Whatever sets `paused` in `gs://globalhost-control/state.json` (the budget-pause function, `globalhost pause`) first writes `{ "paused": <bool> }` to a world-readable object in a separate bucket, `globalhost-public`, that holds nothing else. It uses `Cache-Control: no-store` and retries until that succeeds, then updates `state.json`. A failed mirror write can only fail toward paused.
   - Every write tool reads it and fails closed if it can't.
   - The dispatcher keeps checking the real flag, so a run can't start while paused either way.
8. **Rate limits:** write tools share a Workers rate limit of 30 per hour. `ship` is limited to 5 per hour.
9. **Audit:** the durable record is GitHub, since every write is an owner-attributed GitHub event that names `globalhost-owner`. Worker logs are structured JSON (tool, repo, number, outcome) and never include tokens or tool text. One exception: an uncaught error is also written with `console.error`, message and stack, as Workers would log an uncaught exception anyway. The errors that can escape carry paths and statuses, never tokens or tool text.

## Consequences

- Taking over the Worker, or the Cloudflare account, gets an owner token for the selected repos, within the App's permissions. Since the 2026-12-03 amendment to §3, that token lasts until it's revoked, not 8 hours: through the refresh token, until the theft check, a grant theft signal or the admin revoke ends it. It can comment, label, and open and close issues and PRs. It can't push, merge or approve a ship without the owner's passkey, so it doesn't reach prod. A forged `approved:ship` label doesn't work either, because the ship action accepts only labels bound to a confirmed passkey challenge.
- `ship` needs P2-04's merge action, so P25-04 builds a minimal version of it.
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
