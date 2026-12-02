# @globalhost/mcp

The owner's phone surface (ADR-0021): a remote MCP server on a Cloudflare Worker at `mcp.globalhost.ai`. Claude's apps (web, desktop, mobile) add it once as a custom connector. This is the read-only slice (P25-02): `products`, `inbox`, `item`, `status`. Write tools are P25-03 and `ship` is P25-04.

The server acts as the owner on GitHub through the `globalhost-owner` App's user-to-server token, so its own auth stands in for Cloudflare Access, which MCP clients can't pass.

## How it works

```
Claude ──/authorize──▶ client + redirect URI on the allowlist? ──no──▶ error page (no redirect, no sign-in)
                         │ yes
                         ▼
                   GitHub sign-in (globalhost-owner App) ──▶ /github/callback: user id 47403803? ──no──▶ refused, token revoked
                         │ yes: user token sealed (AES-GCM) and stored, refresh token dropped
                         ▼
                   consent page: client name, redirect host, "continue only if you just pressed Connect"
                         │ passkey (WebAuthn, user verification required, RP ID mcp.globalhost.ai)
                         ▼
                   code (60 s, single use) ──/token (PKCE S256)──▶ access token (1 h) + refresh token (7 d, rotated)
```

- **Clients** are pre-registered in `MCP_CLIENTS` (`wrangler.jsonc`). There's no registration endpoint and no client ID metadata documents, so a client or redirect URI that isn't listed is refused before anything else happens. The default lists Claude's hosted-app callback, `https://claude.ai/api/mcp/auth_callback` (from Anthropic's connector docs). Clients are public: PKCE, no secret.
- **One live grant per client.** A new grant revokes the old one. Reusing a rotated refresh token revokes the grant (one copy was stolen). `status` lists live grants. When `GRANT_NOTIFY_ISSUE` is set, each new grant comments there with fixed text, so GitHub notifies the owner.
- **Passkeys:** the first registration needs `ADMIN_SECRET` and then the owner's GitHub sign-in. Registration closes after one passkey. Challenges are single use, expire after 5 minutes, and are bound to their purpose and flow.
- **The GitHub token** lasts at most 8 hours. When it has expired, tools return a link to `/signin`, which renews it through GitHub (owner only). Signing in there doesn't create a grant, so it needs no passkey.
- **State:** one SQLite-backed Durable Object (`McpState`) holds grants (token hashes only), pending flows, challenges, codes, the passkey, the sealed GitHub token and rate-limit counters.
- **Rate limits:** fixed-window counters in the Durable Object, per client IP plus a global ceiling, on every OAuth, setup and admin endpoint. The Workers rate-limiting binding isn't used: the counters are enough for one owner and work on any plan.
- **Untrusted text:** anything not written by the owner (matched by user id and type `User`, never login) is passed through `packages/sanitize` and fenced as `<untrusted …>`, and the result starts with the standing instruction. That covers the bot's PR text, other people's issues and comments, and check names. The owner's text is sanitized and can't open or close a fence.
- **Logs** are structured JSON with fixed fields (event, step, tool, repo, number, outcome, reason). They never carry tokens or tool text.
- **MCP:** a small hand-rolled JSON-RPC handler on `POST /mcp` (`initialize`, `ping`, `tools/list`, `tools/call`), JSON responses, no SSE stream. Every tool is annotated `readOnlyHint: true`.

### What the tools read

| Tool | GitHub reads |
|---|---|
| `products` | the App installations the owner can see, their repos, and each repo's `factory.yaml` (at most 20 repos) |
| `inbox` | open issues and PRs per product. It lists factory PRs (`factory/issue-<n>` from `globalhost-ai[bot]`) and anything labelled `needs:owner-approval`, `factory:blocked`, `factory:planned` or `factory:failed` |
| `item` | the issue or PR and its last 10 comments. For a PR it also reads check runs on the head, the bot's latest review marker and verdict, the latest run marker (cost), and preview hosts derived from `factory.yaml` (`<product>-<part>-pr-<n>.globalhost.ai` for `web-app` and `service` parts) |
| `status` | no GitHub reads. It reads the public pause mirror when `PAUSE_MIRROR_URL` is set, otherwise reports pause as unknown. Spend is always unknown here because the Worker holds no GCP credentials |

## Owner setup

All of this is outward-facing, so the owner does it. Nothing here is a secret value.

1. **Create the GitHub App `globalhost-owner`** (Settings → Developer settings → GitHub Apps → New):
   - Homepage: `https://mcp.globalhost.ai`
   - Callback URL: `https://mcp.globalhost.ai/github/callback`
   - Turn on "Expire user authorization tokens". Leave "Request user authorization (OAuth) during installation" off, and leave device flow off.
   - Webhook: off.
   - Repository permissions: **Issues: Read and write**, **Pull requests: Read and write**, **Checks: Read-only**, **Actions: Read-only**, **Contents: Read-only** (to read `factory.yaml`), **Metadata: Read-only**. Nothing else: **no Contents write**, no Workflows, Administration, Secrets or Environments.
   - Account permissions: none.
   - "Where can this App be installed": only this account.
   - Install it on **selected repositories only**: the product repos, and `globalhost-ops` if you use the grant notice.
   - Generate a client secret. You don't need a private key: the server never acts as the App itself.
2. **Set the Worker secrets** from `packages/mcp` (each command prompts for its value):
   ```
   npx wrangler@4.162.0 secret put GITHUB_APP_CLIENT_ID
   npx wrangler@4.162.0 secret put GITHUB_APP_CLIENT_SECRET
   npx wrangler@4.162.0 secret put TOKEN_ENC_KEY     # 32 random bytes, base64: openssl rand -base64 32
   npx wrangler@4.162.0 secret put ADMIN_SECRET      # at least 32 characters: openssl rand -base64 33
   ```
   Keep `ADMIN_SECRET` in your password manager. It's needed for passkey setup and for revoking grants.
3. **Optional config** in `wrangler.jsonc`:
   - `GRANT_NOTIFY_ISSUE`: a pinned issue in `globalhost-ops`, as `anlinguist/globalhost-ops#<n>`.
   - `PAUSE_MIRROR_URL`: the public pause object, once P25-03 creates it.
4. **Deploy:** from the repo root run `pnpm i && pnpm build`, then from `packages/mcp` run `npx wrangler@4.162.0 deploy`. The `custom_domain` route creates the `mcp.globalhost.ai` DNS record and certificate on the `globalhost.ai` zone. The preview router's `*.globalhost.ai/*` route must not catch this host (see `packages/preview-router/README.md`, "Other hosts on the zone"): a custom domain takes precedence over a wildcard route, but check it after deploying.
5. **Register the passkey:** open `https://mcp.globalhost.ai/setup` on the phone, enter `ADMIN_SECRET`, sign in with GitHub, and create the passkey. Registration then closes.
6. **Add the connector** in Claude: Settings → Connectors → Add custom connector. URL: `https://mcp.globalhost.ai/mcp`. Under Advanced settings, set the OAuth Client ID to `claude-ai` and leave the secret blank. Then connect: GitHub sign-in, consent page, passkey.

## Revoke everything

```
curl -X POST -H "Authorization: Bearer $ADMIN_SECRET" https://mcp.globalhost.ai/admin/revoke-all
```

This revokes every grant and deletes the stored GitHub token. Also revoke the App's user authorization on GitHub (Settings → Applications → Authorized GitHub Apps) to kill the token at the source. `/admin/reopen-registration` does the same and also deletes the passkey, so a lost passkey can be replaced through `/setup`.

## Develop

```
pnpm --filter @globalhost/mcp build typecheck test
```

Tests run in Node with an in-memory Durable Object, a fake GitHub (hand-written fixtures in `test/fixtures/`), and a software passkey that produces real ES256 WebAuthn responses for SimpleWebAuthn to verify. They make no network calls. The review and run markers in the fixtures are rendered by `@globalhost/dispatch`, so a change to those formats breaks these tests.
