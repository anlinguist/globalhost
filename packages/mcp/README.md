# @globalhost/mcp

The owner's phone surface (ADR-0021): a remote MCP server on a Cloudflare Worker at `mcp.globalhost.ai`. Claude's apps (web, desktop, mobile) add it once as a custom connector. It has read tools (`products`, `inbox`, `item`, `status`; P25-02) and write tools (`file_idea`, `plan`, `build`, `steer`, `discard`; P25-03), and `ship` (P25-04), which only returns a confirmation link that the owner completes with their passkey.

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
- **One live grant per client.** A new grant revokes the old one. Presenting any refresh token the grant has already rotated out revokes the grant, because some copy was stolen. Reusing an authorization code revokes the grant that code issued. A code is bound to the `resource` sent to `/authorize`: if `/token` sends one, it must match. `status` lists live grants. When `GRANT_NOTIFY_ISSUE` is set, each new grant comments there with fixed text, so GitHub notifies the owner.
- **Passkeys:** the first registration needs `SETUP_SECRET` and then the owner's GitHub sign-in. Registration closes after one passkey. The Durable Object records the setup secret as used, so that value never opens registration again: replacing a passkey needs `/admin/reopen-registration` and a new `SETUP_SECRET`. Challenges are single use, expire after 5 minutes, and are bound to their purpose and flow.
- **The GitHub token** lasts at most 8 hours. When it has expired, tools return a link to `/signin`, which renews it through GitHub (owner only). Signing in there doesn't create a grant, so it needs no passkey. A new sign-in revokes the token it replaces at GitHub, so only one owner token is ever alive. A non-owner's sign-in deletes their whole authorization of the App.
- **State:** one SQLite-backed Durable Object (`McpState`) holds grants (token hashes only), pending flows, challenges, codes, the passkey, the sealed GitHub token and rate-limit counters.
- **Rate limits** are per client IP only, never global, so a stranger can't lock the owner out:
  - `/authorize`, `/github/callback`, `/consent` and `/signin` count every request: 20 per 10 minutes.
  - `/setup` and the admin endpoints count only failed secrets: 5 an hour. A correct secret from an IP that isn't locked out always works.
  - `/token` counts only failed requests: 60 per 10 minutes. An unknown `client_id` is refused from config without touching the Durable Object.
  - Failed bearer auth on `/mcp` is limited to 30 a minute per IP, in isolate memory, before the Durable Object is touched.
  - Addresses in `TRUSTED_CLIENT_CIDRS` (Anthropic's published outbound ranges by default; IPv6 is never exempt) are never locked out by failure counts: every Claude user shares them, so a stranger could otherwise drive failures from there.
  - The counters live in the Durable Object, apart from the `/mcp` one. The Workers rate-limiting binding isn't used.
- **Origin:** `/mcp` refuses a browser `Origin` not in `MCP_ALLOWED_ORIGINS` (this server's own origin is always allowed). Requests without an `Origin`, such as Claude's backend, are allowed.
- **Untrusted text:** anything not written by the owner (matched by user id and type `User`, never login) is passed through `packages/sanitize` and fenced as `<untrusted …>`, and the result starts with the standing instruction.
  - That covers the bot's PR text, other people's issues and comments, check names, branch names other than a same-repo `factory/issue-<n>`, labels outside `factory:`/`needs:`/`approved:`, and `factory.yaml` profiles outside the known set.
  - Nothing else from GitHub appears unfenced unless it passed a strict pattern: repo names, numbers, SHAs, timestamps, label names and the product and part names.
  - Non-owner logins appear only inside a fence's `author` attribute. Outside, authors are "the owner", "the factory bot" or "not the owner".
  - The owner's text is sanitized and can't open or close a fence.
- **Logs** are structured JSON with fixed fields (event, step, tool, repo, number, outcome, reason). They never carry tokens or tool text.
- **MCP:** a small hand-rolled JSON-RPC handler on `POST /mcp` (`initialize`, `ping`, `tools/list`, `tools/call`), JSON responses, no SSE stream. Read tools are annotated `readOnlyHint: true`; write tools and `ship` are not.

### What the tools read

| Tool | GitHub reads |
|---|---|
| `products` | the App installations the owner can see, their repos, and each repo's `factory.yaml` (at most 20 repos) |
| `inbox` | open issues and PRs per product. It lists factory PRs (`factory/issue-<n>` from `globalhost-ai[bot]`) and anything labelled `needs:owner-approval`, `factory:blocked`, `factory:planned` or `factory:failed` |
| `item` | the issue or PR and its last 10 comments. For a PR it also reads check runs on the head, the bot's latest review marker and verdict, the latest run marker (cost), and preview hosts derived from `factory.yaml` (`<product>-<part>-pr-<n>.globalhost.ai` for `web-app` and `service` parts) |
| `status` | no GitHub reads. It reads the public pause mirror when `PAUSE_MIRROR_URL` is set, otherwise reports pause as unknown. Spend is always unknown here because the Worker holds no GCP credentials |

### Write tools (P25-03)

Each write is one GitHub operation as the owner. Before it, the guards below run in order, and every one fails closed:

1. **Strict input.** zod with size limits: a title is one line of at most 256 characters, a body at most 8000. No control, bidi or zero-width characters, and no extra keys.
2. **Pause.** `PAUSE_MIRROR_URL` must read exactly `{ "paused": false }`. A missing, unreachable, non-200, malformed or oversized mirror counts as paused, and no GitHub call is made.
3. **Sign-in.** The owner's GitHub token must be valid.
4. **Product.** The repo must appear in the owner's `globalhost-owner` installation repository list, and its `factory.yaml` must be valid. Reading `factory.yaml` alone isn't enough: the token can read public repos the App isn't installed on.
5. **Target.** Depends on the tool (table below).
6. **Budget.** 30 writes an hour, shared by every write tool. The counter lives in the Durable Object, and an error reading it refuses the write.

| Tool | Target | GitHub calls |
|---|---|---|
| `file_idea` | any product repo | `factory.yaml`, `POST issues` |
| `plan`, `build` | an open issue, not a PR, opened by the owner (by id) or the factory bot, or carrying a factory label an owner applied (read from its events) | `factory.yaml`, the issue (and its events if needed), `POST labels` (`factory:plan` / `factory:build`) |
| `steer` | an open factory issue (one with a `factory:*` state label) or factory PR (same-repo `factory/issue-<n>` by `globalhost-ai[bot]`) | `factory.yaml`, the issue, the PR if it is one, `POST comments` |
| `discard` (destructive) | same as `steer` | same reads, then `PATCH` to close (issues as `not_planned`) |

Titles and bodies are defanged before posting. A zero-width joiner breaks `@user`, `@org/team`, `repo@sha`, cross-repo `owner/repo#N` and github.com URLs, so nothing notifies anyone or backlinks another repo as the owner. Same-repo `#N` stays live. The installation list (`/user/installations`, then its repositories) is read before every write.

Results are fixed text with numbers only. No title, body or GitHub-returned text is echoed, and bad arguments get `Invalid arguments for <tool>.`

GitHub records `performed_via_github_app` on everything these tools write. The dispatcher reads it back and stamps `provenance` on the run, so the factory runs the work (the sender is the owner) but marks it tainted: it is never auto-merged (ADR-0015 §7).

### Ship (P25-04, ADR-0021 §6, ADR-0025)

`ship(repo, pr)` never ships. It runs the write guards (strict input, pause, sign-in, product), then checks the ADR-0021 §6 conditions, and returns a link to `/ship/<id>`. The link is a 32-byte random ID, works for 10 minutes and works once. The conditions:
- an open, non-draft PR into the default branch;
- from a same-repo `factory/issue-<n>` branch opened by `globalhost-ai[bot]`;
- for an issue the owner or the bot opened, or one an owner started with a start label applied directly;
- no conflict;
- every check run and commit status on the head passed, and there is at least one;
- the bot's review on that head has no escalations.

`ship` is limited to 5 an hour. The tool makes no GitHub write.

The page reads everything again, and refuses if the head moved since `ship` was called. It shows:
- the PR title, sanitized, escaped and boxed as text the owner didn't write (never in the page title or a link);
- the head SHA, the diffstat, the check count, the verdict and the preview hosts.

Its passkey challenge is the SHA-256 of the repo, PR, head SHA, issue time and a nonce. It's stored in the Durable Object, bound to that confirmation, single-use and valid for 5 minutes.

`POST /ship/confirm` (same origin only, 20 requests per 10 minutes per IP) then:
1. takes the challenge, so a replayed, expired or other confirmation's challenge is refused;
2. verifies the assertion with user verification required;
3. checks every condition again, including that the head is still the one shown and that the factory isn't paused;
4. uses up the link and one write from the shared budget;
5. makes exactly two writes as the owner: a comment carrying the assertion (`<!-- globalhost:ship … -->`), then the `factory:ship` label.

The ship action (`globalhost-ship.yml`, P2-04) verifies that assertion against the public key written in its workflow file and merges through the `globalhost-merge` App once checks pass. A prompt-injected model can at most produce a link. A stolen owner token can label, but it can't sign, and the ship action refuses a label made through this App without a valid attestation for that head.

**A compromised Worker is not covered.** It serves the page and its script and chooses the challenge, so any passkey ceremony on this origin (a ship confirmation or the consent page) can be made to sign a different open, green, reviewed factory head, which it could then label within 15 minutes. ADR-0025 §4 records the fix as an open option for the owner: a separate RP ID on an immutable page that computes the challenge from what it displays.

If `factory:ship` is already on the PR, confirming removes and re-adds it, so the ship action sees a fresh label event after the attestation. `ship` also requires the repo's factory CI checks (`SHIP_CI_CHECKS` in `wrangler.jsonc`, `{ "owner/repo": ["<check-run name>", …] }`; a repo not listed can't be shipped from here) and the ruleset's required contexts, from the App a rule names. Only an issue the owner or the factory bot opened counts as owner-originated here: no start label counts as proof the owner started a stranger's issue until `performed_via_github_app` is verified on label events. `MERGE_APP_SLUG` (default `globalhost-merge`) names the merge App, whose own check is ignored.

The `status` tool prints the passkey's public key, as the JSON to paste into `globalhost-ship.yml` (`owner-passkeys`). It's a public value. Paste it by hand: the ship action must never fetch it from this server.

Logs carry the fixed fields only (event `ship`, step `page`/`confirm`, repo, number, outcome, reason): never the title, a token or the assertion.

### Pause mirror

`gs://globalhost-public/pause.json` (Pulumi, `infra/factory`) holds `{ "paused": <bool> }` and nothing else, with `Cache-Control: no-store`. Pulumi creates it **paused**, so write tools stay off until you resume by hand.

Pause and resume from the repo root, with your gcloud login:

```
pnpm globalhost pause    # the mirror, then state.json
pnpm globalhost resume   # the mirror, then state.json
```

Both write the mirror first. If that fails, `state.json` isn't touched. If a resume's `state.json` write fails after the mirror said running, the mirror is put back to paused. Run `globalhost resume` once after `pulumi up` creates the paused mirror.

The budget-pause function writes the mirror before `state.json`, retrying. If the mirror can't be written, it leaves `state.json` alone and throws, so Pub/Sub retries the event.

## Owner setup

All of this is outward-facing, so the owner does it. Nothing here is a secret value.

1. **Create the GitHub App `globalhost-owner`** (Settings → Developer settings → GitHub Apps → New):
   - Homepage: `https://mcp.globalhost.ai`
   - Callback URL: `https://mcp.globalhost.ai/github/callback`
   - Turn on "Expire user authorization tokens". Leave "Request user authorization (OAuth) during installation" off, and leave device flow off.
   - Webhook: off.
   - Repository permissions: **Issues: Read and write**, **Pull requests: Read and write**, **Checks: Read-only**, **Commit statuses: Read-only** (`ship` checks them, P25-04), **Actions: Read-only**, **Contents: Read-only** (to read `factory.yaml`), **Metadata: Read-only**. Nothing else: **no Contents write**, no Workflows, Administration, Secrets or Environments.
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
   npx wrangler@4.162.0 secret put SETUP_SECRET      # different from ADMIN_SECRET: openssl rand -base64 33
   ```
   Keep `ADMIN_SECRET` in your password manager: it revokes grants. `SETUP_SECRET` works once, for the first passkey. To register a passkey again, set a new value first.
3. **Optional config** in `wrangler.jsonc`:
   - `GRANT_NOTIFY_ISSUE`: a pinned issue in `globalhost-ops`, as `anlinguist/globalhost-ops#<n>`.
   - `PAUSE_MIRROR_URL` is set to `https://storage.googleapis.com/globalhost-public/pause.json`. It works once `pulumi up` has created the bucket and you've run `globalhost resume` (see "Pause mirror").
4. **Deploy:** from the repo root run `pnpm i && pnpm build`, then from `packages/mcp` run `npx wrangler@4.162.0 deploy`. The `custom_domain` route creates the `mcp.globalhost.ai` DNS record and certificate on the `globalhost.ai` zone. The preview router's `*.globalhost.ai/*` route must not catch this host (see `packages/preview-router/README.md`, "Other hosts on the zone"): a custom domain takes precedence over a wildcard route, but check it after deploying.
5. **Register the passkey:** open `https://mcp.globalhost.ai/setup` on the phone, enter `SETUP_SECRET`, sign in with GitHub, and create the passkey. Registration then closes.
6. **For `ship`** (P25-04): right after registering the passkey at `/setup` (step 5), call `status` and copy the `owner-passkeys` value somewhere safe, before anything else uses the server. Check that its `id` matches the credential ID your authenticator lists for `mcp.globalhost.ai` (trust on first use: a key copied later could have been swapped by a compromised Worker). Once the ship action is set up in the product repo (`infra/factory/README.md`, "Merge App"), paste it into that repo's `globalhost-ship.yml` and merge that, and add the repo's factory CI check names to `SHIP_CI_CHECKS` in `wrangler.jsonc`. Until then, ships confirmed here are refused. Keep `require-attestation: "true"` there (the default) until a real label event made through `globalhost-owner` has shown `performed_via_github_app` (PLAN P25-03).
7. **Add the connector** in Claude: Settings → Connectors → Add custom connector. URL: `https://mcp.globalhost.ai/mcp`. Under Advanced settings, set the OAuth Client ID to `claude-ai` and leave the secret blank. Then connect: GitHub sign-in, consent page, passkey.

## Revoke everything

```
curl -X POST -H "Authorization: Bearer $ADMIN_SECRET" https://mcp.globalhost.ai/admin/revoke-all
```

This revokes every grant, revokes the stored GitHub token at GitHub, and deletes it. The response says what happened: `githubToken` is `revoked`, `revoke_failed` or `none`. On `revoke_failed`, revoke the App's authorization yourself (GitHub → Settings → Applications → Authorized GitHub Apps).

`/admin/reopen-registration` does the same, deletes the passkey, and posts a fixed-text notice on `GRANT_NOTIFY_ISSUE` first (`noticePosted` in the response). Then set a new `SETUP_SECRET` and register at `/setup`.

## Develop

```
pnpm --filter @globalhost/mcp build typecheck test
```

Tests run in Node with an in-memory Durable Object, a fake GitHub (hand-written fixtures in `test/fixtures/`), and a software passkey that produces real ES256 WebAuthn responses for SimpleWebAuthn to verify. They make no network calls. The review and run markers in the fixtures are rendered by `@globalhost/dispatch`, so a change to those formats breaks these tests.
