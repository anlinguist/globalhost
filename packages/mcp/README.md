# @globalhost/mcp

The owner's phone surface (ADR-0021): a remote MCP server on a Cloudflare Worker at `mcp.globalhost.ai`. Claude's apps (web, desktop, mobile) add it once as a custom connector. It has read tools (`products`, `inbox`, `item`, `status`; P25-02) and write tools (`file_idea`, `plan`, `build`, `steer`, `discard`; P25-03; `fix_review`, ADR-0027 §3), `ship` (P25-04), which only returns a link to the static ship page (`ship.globalhost.ai`, ADR-0025 §4) that the owner completes with their ship passkey, `share_preview`/`revoke_share` (ADR-0026), which share a PR's preview with a guest the same way, and `new_product`/`start_product` (ADR-0023, P25-07), which start a new product from a template repo the owner creates with GitHub's own button. It also pushes fixed-text notifications to the owner's phone when factory workflows report a plan, a PR, a review or a failure (ADR-0031, "Push notifications").

The server acts as the owner on GitHub through the `globalhost-owner` App's user-to-server token, so its own auth stands in for Cloudflare Access, which MCP clients can't pass.

## How it works

```
Claude ──/authorize──▶ client + redirect URI on the allowlist? ──no──▶ error page (no redirect, no sign-in)
                         │ yes
                         ▼
                   GitHub sign-in (globalhost-owner App) ──▶ /github/callback: user id 47403803? ──no──▶ refused, token revoked
                         │ yes: user token (8 h) and refresh token (~6 months, rotated) sealed (AES-GCM) and stored
                         ▼
                   consent page: client name, redirect host, "continue only if you just pressed Connect"
                         │ passkey (WebAuthn, user verification required, RP ID mcp.globalhost.ai)
                         ▼
                   code (60 s, single use) ──/token (PKCE S256)──▶ access token (1 h) + refresh token (7 d, rotated)
```

- **Clients** are pre-registered in `MCP_CLIENTS` (`wrangler.jsonc`). There's no registration endpoint and no client ID metadata documents, so a client or redirect URI that isn't listed is refused before anything else happens. The default lists Claude's hosted-app callback, `https://claude.ai/api/mcp/auth_callback` (from Anthropic's connector docs). Clients are public: PKCE, no secret. An entry may set `max_grant_s` (600 to 604800): the grant then ends that many seconds after the code exchange, whatever its refreshes, and no token runs past it (the G.Host app's entry sets 8 hours, ADR-0030).
- **One live grant per client.** A new grant revokes the old one. Presenting any refresh token the grant has already rotated out revokes the grant, because some copy was stolen. Reusing an authorization code revokes the grant that code issued. A code is bound to the `resource` sent to `/authorize`: if `/token` sends one, it must match. `status` lists live grants. When `GRANT_NOTIFY_ISSUE` is set, each new grant comments there with fixed text, so GitHub notifies the owner.
- **Revocation** (RFC 7009): `POST /revoke` with `token`, optional `token_type_hint` and the client's `client_id` (public clients, no secret, no browser `Origin`). Any token of that client's grant (access, refresh, or a rotated-out refresh token) ends the whole grant; an unknown or already-ended token answers 200 too. Another client's token is refused (401 `invalid_client`) and left alone. When no other client's grant is live, the GitHub tokens go too, as on expiry, and are revoked at GitHub. Unknown and refused tokens count as `/token` failures. The G.Host app's Disconnect uses it. Owner action: redeploy this Worker (`pnpm build`, then `npx wrangler@4.162.0 deploy`); nothing to configure.
- **Passkeys:** the first registration needs `SETUP_SECRET` and then the owner's GitHub sign-in. Registration closes after one passkey. The Durable Object records the setup secret as used, so that value never opens registration again: replacing a passkey needs `/admin/reopen-registration` and a new `SETUP_SECRET`. Challenges are single use, expire after 5 minutes, and are bound to their purpose and flow.
- **The GitHub tokens** (ADR-0021 §3, amended 2026-12-03): the Worker keeps the 8-hour user token and GitHub's refresh token, each AES-GCM sealed under `TOKEN_ENC_KEY` with its own associated data, in one Durable Object record.
  - **Refresh:** the Worker refreshes when the user token has under 5 minutes left, or once after a 401 from GitHub, then retries the call once.
  - **Single-flight:** a lease in the Durable Object lets one caller refresh at a time. The others wait for the rotated pair. GitHub invalidates a refresh token on use.
  - **Disconnect-proof:** the refresh runs under `waitUntil`. The record is marked uncertain while a request is out, and stays marked if the answer is lost.
  - **Refresh token rejected:** GitHub's `error` field says `bad_refresh_token` or `invalid_grant`. A bare 401 there means bad client credentials and doesn't count.
    - Both tokens are deleted and the reason recorded, with no retry.
    - Tools and `status` say the App authorization was revoked at GitHub or the token was used elsewhere. They say to revoke it at github.com/settings/apps/authorizations if the owner didn't, then sign in again at `/signin`.
    - While our user token is still live, the Worker deletes the App authorization itself, ending a thief's chain.
    - If the record was marked uncertain, the rejection is a broken chain (`chain_broken`): plain sign-in text, no theft warning.
  - **When tools link to `/signin`:**
    - Only when there are no tokens, the refresh token has expired, GitHub rejected it, or a 401 a refresh didn't fix left no refresh token.
    - A 401 with a live refresh token drops only the user token, and the next call renews it.
    - Signing in there renews both tokens through GitHub (owner only). It doesn't create a grant, so it needs no passkey. It revokes the user token it replaces at GitHub.
  - **Lifetime binding:**
    - A replayed MCP refresh token or authorization code deletes the GitHub tokens and revokes them at GitHub, unless a newer sign-in already replaced them. So does `/admin/revoke-all`.
    - A Durable Object alarm deletes the tokens once no grant is live, unless the owner signed in after that. It doesn't revoke at GitHub, since it makes no outside call.
  - **Non-owners:** a non-owner's sign-in deletes their whole authorization of the App.
  - **GitHub App setting:** needs "User-to-server token expiration" opted in, the default for new Apps. Without it GitHub issues no refresh token, and the user token is kept for 8 hours at most, as before.
- **State:** one SQLite-backed Durable Object (`McpState`) holds grants (token hashes only), pending flows, challenges, codes, the passkey, the sealed GitHub token and rate-limit counters.
- **Rate limits** are per client IP only, never global, so a stranger can't lock the owner out:
  - `/authorize`, `/github/callback`, `/consent` and `/signin` count every request: 20 per 10 minutes.
  - `/setup` and the admin endpoints count only failed secrets: 5 an hour. A correct secret from an IP that isn't locked out always works.
  - `/token` and `/revoke` count only failed requests: 60 per 10 minutes. An unknown `client_id` is refused from config without touching the Durable Object.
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
| `item` | the issue or PR and its last 10 comments. For a PR it also reads check runs on the head, the bot's latest review marker and verdict, the latest run marker (cost), and preview hosts derived from `factory.yaml` (`<product>-<part>-pr-<n>.globalhost.ai` for `web-app` and `service` parts). It also judges the head's checks exactly as `ship` does (`headChecks`: core `summarizeChecks` with the base branch's required contexts and `SHIP_CI_CHECKS`; statuses and branch rules are two more reads): a "Ship checks" line, and `pr.shipGate` (`state`, failing and pending names as untrusted text) in the structured copy, `unknown` when it can't judge |

**Structured output (for the G.Host app, ADR-0030 §5).** `inbox` and `item` take an optional `structured: true` and then also return MCP `structuredContent`: the same facts as fields (reasons, factory labels, review verdict and whether it's of the head, CI counts (without the factory's own ship gate: the merge App's `globalhost/merge-policy` and `globalhost/merge-decision` runs are left out and reported as `ci.gate` from the newest such run: `waiting` (no ship yet), `in-progress`, `refused` (with the run's title and summary as the bot's text in `ci.gateReason`), `passed`, or null; a run of those names from anyone else still counts as a check), previews, comments, the plan, the review's text). Their text output is the same either way. Every free-text field is `{ text, trusted, by }`: sanitized as in the text output, `trusted: true` only when the owner wrote it, otherwise `by: "bot"` or `"other"`. Fence tags inside are neutralized; nothing is fenced, since the field says it. With `structured`, `inbox` also reads factory PRs' reviews and each repo's recently closed factory PRs (the last 7 days, at most 5, listed only in the structured copy), within one budget of 15 extra GitHub calls for the whole call (`STRUCTURED_EXTRA_CALLS`; a Worker invocation has a fixed subrequest allowance). Reviews come first, open non-draft PRs labelled in review or needing the owner first. Past the budget, or after an extra read fails, an item says `reviewChecked: false` and the result `recentComplete: false`; the text is returned either way. An issue whose factory PR (`factory/issue-<n>`, the bot's, same repo) is open is past planning: it gets no entry of its own, its other reasons go on the PR's entry, and each factory PR's entry carries its issue's factory labels as `issueLabels`. The text no longer lists such an issue's plan as awaiting approval, nor one labelled `factory:build`, `factory:building` or `factory:in-review`. `item` on an open issue names its open factory PR (`factoryPr`, and a `Factory PR:` line in the text: one extra read; if that read fails the item still returns, with `factoryPrChecked: false` and "not checked" in the text); on a factory PR, the structured copy adds `pr.issueLabels` (one extra read, structured only). `products` takes `structured: true` too: each product's repo, name, multi-repo `project` (factory.yaml, a slug or null) and parts with known profiles only (any other reads `other`).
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
| `fix_review` | an open factory PR (as for `steer`) without `factory:fix-review` already on it, whose newest factory review (the bot's, with a valid marker) is of its current head and isn't a plain pass | `factory.yaml`, the issue, the PR, its reviews, `POST labels` (`factory:fix-review`). The dispatcher checks it all again, with the review's archived record (ADR-0027 §3) |

Titles and bodies are defanged before posting. A zero-width joiner breaks `@user`, `@org/team`, `repo@sha`, cross-repo `owner/repo#N` and github.com URLs, so nothing notifies anyone or backlinks another repo as the owner. Same-repo `#N` stays live. The installation list (`/user/installations`, then its repositories) is read before every write.

Results are fixed text with numbers only. No title, body or GitHub-returned text is echoed, and bad arguments get `Invalid arguments for <tool>.`

GitHub records `performed_via_github_app` on everything these tools write. The dispatcher reads it back and stamps `provenance` on the run, so the factory runs the work (the sender is the owner) but marks it tainted: it is never auto-merged (ADR-0015 §7).

### Ship (P25-04, ADR-0021 §6, ADR-0025 §4)

`ship(repo, pr)` never ships. It runs the write guards (strict input, pause, sign-in, product), then checks the ADR-0021 §6 conditions, and returns a link to the static ship page, `https://ship.globalhost.ai/#v=1&repo=…&pr=…&sha=…&iat=…&nonce=…&cred=…`. This Worker doesn't serve that page: it's `ship-page/` in this repo, published to GitHub Pages from `main` only. The link works for 10 minutes and works once. The conditions:
- an open, non-draft PR into the default branch;
- from a same-repo `factory/issue-<n>` branch opened by `globalhost-ai[bot]`;
- for an issue the owner or the bot opened, or one an owner started with a start label applied directly;
- no conflict;
- every check run and commit status on the head passed, and there is at least one;
- the bot's review on that head has no escalations.

`ship` is limited to 5 an hour, and refuses while `SHIP_PASSKEYS` is empty. The tool makes no GitHub write. It records the pending link in the Durable Object, keyed by its nonce: repo, PR, head SHA and issue time.

The ship page shows the repo, the PR number and the full head SHA. For a public repo it also checks GitHub's public API, showing everything as text: the PR's current head (a mismatch disables the button for good), the PR title (labelled as editable by anyone with write access, including this server), and the head commit's time and first message line, with a warning when the commit is under 15 minutes old. **A private repo gets no cross-check:** the page shows "Couldn't check this against GitHub. Compare the PR number with the one you asked to ship." The button stays disabled until the check settles or 4 seconds pass. It computes the WebAuthn challenge from exactly those values (core `shipChallengeMessage`) and asks for the **ship passkey** (RP ID `ship.globalhost.ai`, user verification required). It refuses a link older than 10 minutes or from the future, and posts only to `https://mcp.globalhost.ai/ship/confirm`, which is written into the page.

`POST /ship/confirm` (20 requests per 10 minutes per IP) then:
1. refuses any `Origin` but `SHIP_ORIGIN` (`https://ship.globalhost.ai`). CORS headers, and the `OPTIONS` preflight, are for that origin alone, never with credentials;
2. requires the posted repo, PR, head SHA, issue time and nonce to equal the pending link exactly, and the link to be under 10 minutes old;
3. requires the assertion's challenge to be the page's computation over those fields, made on the ship page's origin, not in a cross-origin frame;
4. verifies the assertion for the RP ID `ship.globalhost.ai` against the public key in `SHIP_PASSKEYS`, with user verification required. This server's own `/setup` passkey (RP ID `mcp.globalhost.ai`) approves OAuth consent only and is never accepted here;
5. checks every condition again, including that the head hasn't moved and that the factory isn't paused;
6. uses up the link and one write from the shared budget;
7. makes exactly two writes as the owner: a comment carrying the assertion (`<!-- globalhost:ship … -->`), then the `factory:ship` label.

The ship action (`globalhost-ship.yml`, P2-04) verifies that assertion against the same public key, written in its workflow file (`owner-passkeys`), for `passkey-rp-id: ship.globalhost.ai`, and merges through the `globalhost-merge` App once checks pass. A prompt-injected model can at most produce a link. A stolen owner token can label, but it can't sign.

**A compromised Worker can't choose what the passkey signs.** It doesn't serve the ship page, and a page can use only its own host or a registrable-domain suffix of it as the RP ID: `mcp.globalhost.ai` and the preview hosts can claim `globalhost.ai`, never `ship.globalhost.ai`. The page publishes no related-origins file. What a compromised Worker can do is send the owner a link for another open, green, reviewed factory head, so check the repo and PR number before confirming. Worse, holding the owner token it can `steer` the factory into pushing a new head on the same PR and, once that's reviewed and green, send a link for it: the repo and PR are then right, and nobody really reads a 40-character SHA. Heed the page's "This commit is new" warning and GitHub's notifications of steering comments. The passkey also signs a random nonce, which the page doesn't show. Residual risks are in ADR-0025 §4: whoever can publish the page (GitHub Pages, this repo's `main`, the owner's GitHub account) and DNS for `globalhost.ai`.

With more than one ship passkey in `SHIP_PASSKEYS`, links name no credential (`cred` is omitted), so only a discoverable passkey works. A non-discoverable security key needs to be the only one configured.

If `factory:ship` is already on the PR, confirming removes and re-adds it, so the ship action sees a fresh label event after the attestation. `ship` also requires the repo's factory CI checks (`SHIP_CI_CHECKS` in `wrangler.jsonc`, `{ "owner/repo": ["<check-run name>", …] }`; a repo not listed can't be shipped from here) and the ruleset's required contexts, from the App a rule names. Only an issue the owner or the factory bot opened counts as owner-originated here: no start label counts as proof the owner started a stranger's issue until `performed_via_github_app` is verified on label events. `MERGE_APP_SLUG` (default `globalhost-merge`) names the merge App, whose own check is ignored.

The `status` tool lists the configured ship passkey's credential ID, so you can compare it with your authenticator. It never prints a key to copy: the public key comes from the ship page's `/register`.

Logs carry the fixed fields only (event `ship`, step `confirm`/`preflight`, repo, number, outcome, reason): never the title, a token, the nonce or the assertion.

### Sharing a preview with a guest (ADR-0026 §3)

`share_preview(repo, number, email, days?)` never shares. It runs the write guards (strict input, pause, sign-in, product), then:
- the repo must be listed in `SHARE_PREVIEWS` (`wrangler.jsonc`, `{ "<product>": { "repo": "owner/name", "parts": ["web", …] } }`, kept in step with Pulumi `previews`, which feeds the router's `PREVIEW_SERVICES` and `PREVIEW_REPOS`), and its `factory.yaml` must name the same product;
- the PR must be open and a factory PR (same-repo `factory/issue-<n>` branch opened by `globalhost-ai[bot]`, as `ship` checks). Drafts may be shared: a draft's preview is the same agent-written code;
- the email must be printable ASCII with no name, spaces, brackets or quotes, at most 254 characters; it's lowercased and must be a plain address (core `isShareEmail`). Refusals never echo it;
- every guest host `<product>-<part>-pr-<n>-share.globalhost.ai` must fit a 63-character label;
- `days` is optional: without it the share lasts until the PR closes, enforced as a 30-day cap (`exp = iat + 30 days`); with it, 1–30 days (owner, 2026-12-03).

It spends one write from the shared budget, records a pending link in the Durable Object (single use, 10 minutes, bound to every field) and returns `https://ship.globalhost.ai/share/#v=1&epoch=…&repo=…&pr=…&hosts=…&email=…&iat=…&exp=…&nonce=…[&cred=…]` (core `buildShareLinkFragment`), the guest URL(s) (working only after the owner confirms with Face ID) and the expiry. No GitHub or KV write.

The share page (`ship-page/share/`, same CSP, Trusted Types and no-frame rules as the ship page; `textContent` only) parses the fragment strictly (core `parseShareLink`, mirrored in `share-core.js` and held equal by a test), shows the email with its domain set apart, each host, the expiry, that the share follows the PR, and that the preview runs unreviewed agent-written code on dev data. It computes the challenge (core `shareChallengeMessage`), asks for the ship passkey (RP ID `ship.globalhost.ai`, user verification required) and posts to the baked-in `https://mcp.globalhost.ai/share/confirm`. It doesn't use `window.opener` and takes no return URL, so the G.Host app can open it in an in-app sheet.

`POST /share/confirm` (20 requests per 10 minutes per IP, 32 KB body cap):
1. refuses any `Origin` but `https://ship.globalhost.ai`, with CORS and the preflight for that origin alone, exactly as `/ship/confirm`;
2. requires the posted fields to equal the pending link and the link to be under 10 minutes old;
3. verifies the assertion with core `verifyShareRecord` against `SHIP_PASSKEYS` (EC P-256 only) and `SHARE_EPOCH`, exactly as the router will: a ship assertion (other prefix), the consent passkey, another RP ID or origin, a frame, or no UV all fail;
4. checks the pause mirror, re-checks the repo and that the PR is still an open factory PR, and uses the link up (atomically, in the Durable Object);
5. **comments on the PR first** as the owner:
   ```
   globalhost: the owner shared this PR's preview with one guest, confirmed with their ship passkey. Guest host(s): `…`. The share follows the PR (the guest sees each new push) until the PR closes, a revoke, or <exp ISO> at the latest.

   <!-- globalhost:share {"v":1,"op":"share","id":"<nonce>","hosts":[…],"exp":<exp>,"emailHmac":"<b64url>"} -->
   ```
   `emailHmac` is HMAC-SHA256 of the email under a key derived from `TOKEN_ENC_KEY` with HKDF-SHA256 (32 zero bytes of salt, info `globalhost-share-audit:v1`), so no new secret is needed. Rotating `TOKEN_ENC_KEY` changes the hashes in later comments;
6. writes `v1:<guest host>:<email>` (the verified record, KV expiry `exp`) for each host, then merges the hosts into `e1:<email>` (read, union, sort; the later expiry is kept). Over 64 hosts, hosts without a record are pruned first; a guest who would still exceed 64 is refused at step 4, before any write. The router's hourly cron re-reads the index and each dropped host's record right before its write, so it never drops a host merged meanwhile;
7. if a record or the index write fails, it rolls back: each key gets its earlier value back (an earlier share for the same guest and host stays), or is deleted if it had none. It then comments `{"op":"failed","id":…}` ("didn't go live") and answers with a fixed partial-failure text.

`revoke_share(repo, number, email?)` only removes access, so it needs no passkey, no GitHub sign-in, no write budget and no unpaused mirror; only the MCP grant that authenticates the call. The PR's guest hosts come from `SHARE_PREVIEWS` alone. It deletes the PR's records (one guest's, or every `v1:<host>:` key for each of the PR's guest hosts) and takes those hosts out of each affected `e1:` index (never other hosts). Then, best-effort, it comments `{"op":"revoke","hosts":[…],"records":n,"emailHmacs":[…]}`; the result says when that wasn't possible. With nothing to revoke it writes nothing. A repo removed from `SHARE_PREVIEWS` can't be revoked here, so revoke a product's shares before removing it (or raise the share epoch).

`item` on a factory PR lists its shares for the owner (email, hosts, expiry, and whether the router would accept each record now). That list exists only in the tool result: never on GitHub, never in logs. Logs carry fixed fields only (event `share`), never an email.

Bindings and vars (`wrangler.jsonc`): `SHARES` (KV, `globalhost-preview-shares`, ID `daf29dc7ccbb40b2b0b1a363f12a0c13`, not secret), `SHARE_EPOCH` (must equal the router's Pulumi `shareEpoch`; raise both to end every share), `SHARE_PREVIEWS`. With any of them missing or empty, the share tools refuse.

### New products (P25-07, ADR-0023)

The factory holds no administration credential, so it never creates a repo. The owner does, from a template repo built from `templates/new-product/<profile>/` in this repo (see that directory's README for what a template holds and how the owner publishes one).

`new_product(name, profile, private?, description?)` changes nothing and makes no GitHub call, so it needs no sign-in and works while paused (annotated `readOnlyHint`). It checks:
- `name`: 2–31 characters, lowercase letters and digits starting with a letter, single hyphens between them (factory.yaml `product` rules, FACTORY-YAML §3.1), and not starting with `globalhost`. The repo name is the product name, and so the start of every preview host. A refusal explains the rule and never echoes the name;
- `profile`: one with a template (`web-app` today). The factory's other profiles get "no template repo yet";
- `description`: optional, one line, at most 350 characters (GitHub's limit), no control or invisible characters. Bad arguments get `Invalid arguments for new_product.`

It returns the steps and links:
1. GitHub's template page, `https://github.com/new?template_owner=<NEW_PRODUCT_OWNER>&template_name=globalhost-template-<profile>&owner=<NEW_PRODUCT_OWNER>&name=<name>[&description=…]&visibility=private` (`public` only with `private: false`). Every value is URL-encoded, so a description can't add or override a parameter. The owner checks it and taps Create;
2. the edit page for the new repo's `factory.yaml`, to change `product: SET-ME-TO-THE-REPO-NAME` to the name. The template's placeholder is invalid on purpose, so nothing in the factory acts on the repo until then;
3. the install pages of `globalhost-owner` (`OWNER_APP_SLUG`) and the factory App (from `BOT_LOGIN`), to add the repo to each installation;
4. protection, which a template doesn't copy: for a public repo, its rules settings page and the factory ruleset to add (ADR-0006: require a PR, require `verify`, block force-push, restrict pushes, owner-only bypass), then secret scanning and push protection; for a private repo, a note that free private repos don't enforce rulesets;
5. the factory setup that isn't from the phone yet: `dispatchRepos` (a Pulumi PR), the `globalhost` environment and repo variables (`packages/dispatch/README.md`, "Product-repo setup"), and a separate Pulumi PR for a dev project, previews and DNS (ADR-0023 §4);
6. call `start_product`.

`start_product(repo, spec)` is a write tool (ADR-0021): strict input (`spec` 1–8000 characters, as `steer`), the pause mirror, the owner's sign-in, then, failing closed with fixed text:
- the repo is under `NEW_PRODUCT_OWNER` and its name passes `new_product`'s rules (checked before any GitHub call);
- `GET /repos/{repo}` answers, under that exact name (a rename's redirect is refused), not archived, with `template_repository` equal to `<NEW_PRODUCT_OWNER>/globalhost-template-<profile>` for a profile with a template. A copy of the template under another account, or a repo made from anything else, is refused: use `file_idea` and `plan` for existing products;
- the repo is in the `globalhost-owner` installation's repository list (a public repo is readable without it);
- its `factory.yaml` has no placeholder, is valid, and names the product as the repo;
- the repo has no issues or PRs yet (`GET /repos/{repo}/issues?state=all&per_page=1`);
- a once-an-hour lock per repo in the Durable Object, so two calls racing past the checks can't open two first issues, then two writes from the shared budget (refused without spending either when fewer than two are left). The lock comes first, so a call that loses the race spends no writes. If the budget refuses or the issue POST fails (an expired sign-in, a GitHub error), the lock is given back (`releaseLock`, which only accepts `start_product:` buckets), so the owner can retry at once; an issue GitHub created but whose response was lost is caught on retry by the no-issues check.

Then two writes as the owner: `POST issues` with the title `First build: <name>` and the defanged spec followed by a fixed provenance line, then `POST labels` with `factory:plan`. If the label fails, the result says the issue is open and to call `plan` on it. The result is fixed text with the issue number; the spec is never echoed or logged. It posts no comments, so it needs no `[no-factory]` footer; the issue and label are tainted like every write here (`performed_via_github_app`), so whatever they lead to is shipped by the owner.

Not checked, because this server can't see them: whether the factory App is installed on the repo, and whether its factory setup (environment, variables, `dispatchRepos`) is done. Without them the planner run fails visibly on GitHub; re-apply `factory:plan` there once the setup is in.

Vars (`wrangler.jsonc`, both optional): `NEW_PRODUCT_OWNER` (default `anlinguist`), the account that holds the templates and the new repos; `OWNER_APP_SLUG` (default `globalhost-owner`).

### Pause mirror

`gs://globalhost-public/pause.json` (Pulumi, `infra/factory`) holds `{ "paused": <bool> }` and nothing else, with `Cache-Control: no-store`. Pulumi creates it **paused**, so write tools stay off until you resume by hand.

Pause and resume from the repo root, with your gcloud login:

```
pnpm globalhost pause    # the mirror, then state.json
pnpm globalhost resume   # the mirror, then state.json
```

Both write the mirror first. If that fails, `state.json` isn't touched. If a resume's `state.json` write fails after the mirror said running, the mirror is put back to paused. Run `globalhost resume` once after `pulumi up` creates the paused mirror.

The budget-pause function writes the mirror before `state.json`, retrying. If the mirror can't be written, it leaves `state.json` alone and throws, so Pub/Sub retries the event.

### Push notifications (ADR-0031)

The Worker is the sender: it keeps the VAPID key and the owner's devices and pushes a notification to them when a factory workflow says a plan is ready, the agent has a question, a factory PR opened or got new commits (a new preview), a review was posted, a run failed, or a release was confirmed or failed.

```
dispatcher / reviewer / observer job ──POST /notify, Bearer <GitHub OIDC token, aud globalhost-notify>──▶ Worker
   { v: 1, kind, number, verdict? }        token checked: GitHub's key, repo id in NOTIFY_REPOS, owner, default branch,
                                           factory workflow file, its event, environment and kinds, jti once
                                                       │
                                                       ▼ fixed template + repo name + number + github.com link
                                           Web Push (RFC 8291 aes128gcm, VAPID) ──▶ Apple / Google / Mozilla ──▶ phone
```

- **Devices come from the G.Host app** (`packages/app`, `app.globalhost.ai`; one installable app, ADR-0030): its Notifications screen subscribes the device, and its Worker relays the subscription here over its service binding with the `ghost-app` grant's access token. This Worker serves no page or service worker for it.
  ```
  app.globalhost.ai (Access, own origin) ──/api/push/subscribe──▶ app Worker ──POST /push/subscribe, Bearer <ghost-app access token>──▶ this Worker
  ```
  - `POST /push/key`: `{ ok, enabled, vapidPublicKey }`, the key the browser subscribes with (null while push is off).
  - `POST /push/subscribe` `{ subscription }`: stored, then a fixed test notification. Answers a code (`subscribed`, `test_failed`, `disabled`, `bad_subscription`, `bad_key`), never text.
  - `POST /push/unsubscribe` `{ endpoint }`: the same answer whether or not it was registered.
  - Each needs an access token of a grant whose client has `"push_devices": true` in `MCP_CLIENTS` (only `ghost-app`; Claude's connector gets 403) and no `Origin` header (a browser gets 403). The endpoint must be an allowlisted push service and the key a P-256 point.
- **Text:** fixed templates only (core `notificationFor`): for example "Plan ready · numu-know #57" / "The planner posted a plan on issue #57. Apply factory:build, or reply to revise it." The request can't carry text: an unknown field is refused. Links are built by the Worker and the service worker opens only `https://github.com/` links.
- **Tiers:** the sender skips a kind whose `factory.yaml` `notifications` tier is `none`. `digest` is sent at once until digests exist.
- **Devices:** at most 10; a new one past that replaces the oldest. A push service's 404/410 deletes the device.
- **Limits:** 60 notifications per repo per hour; refused `/notify` calls 30 a minute per IP; `/push/*` 20 requests per 10 minutes per IP, failed tokens counted with the token endpoint's.
- **Switches:** `PUSH_NOTIFY` must be exactly `on` and `VAPID_PRIVATE_KEY` valid, or `/notify` answers 503 before reading the token, `/push/key` says push is off and registration is refused. Repos send only when their `GLOBALHOST_NOTIFY_URL` variable is set. `POST /admin/push-clear` forgets every device.
- **Logs:** kind, repo, number, counts and refusal reasons. Never the token.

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
4. **Deploy:** from the repo root run `pnpm i && pnpm build`, then from `packages/mcp` run `npx wrangler@4.162.0 deploy`. The `custom_domain` route creates the `mcp.globalhost.ai` DNS record and certificate on the `globalhost.ai` zone. The preview router's `*.globalhost.ai/*` route must not catch this host (see `packages/preview-router/README.md`, "Other hosts on the zone"): a custom domain alone does not beat that wildcard route, so `wrangler.jsonc` also declares the more specific zone route `mcp.globalhost.ai/*`. After deploying, check that `/.well-known/oauth-authorization-server` returns JSON, not the router's 404.
5. **Register the passkey:** open `https://mcp.globalhost.ai/setup` on the phone, enter `SETUP_SECRET`, sign in with GitHub, and create the passkey. Registration then closes.
6. **For `ship`** (P25-04, ADR-0025 §4), once the ship page is live (see "Ship page" below):
   1. open `https://ship.globalhost.ai/register` on the phone and create the ship passkey. The page sends nothing anywhere: it shows the credential ID and a JSON value `[{"id":…,"jwk":…}]`;
   2. check that the credential ID matches the one your passkey manager lists for `ship.globalhost.ai`, then copy the JSON;
   3. paste it into `SHIP_PASSKEYS` in `wrangler.jsonc` (it's a public key, safe to commit) and redeploy;
   4. once the ship action is set up in the product repo (`infra/factory/README.md`, "Merge App"), paste the same JSON into that repo's `globalhost-ship.yml` as `owner-passkeys`, keep `passkey-rp-id: ship.globalhost.ai`, and merge that. Add the repo's factory CI check names to `SHIP_CI_CHECKS` in `wrangler.jsonc`.

   Until then `ship` refuses, and the ship action counts no ship made here. The passkey from `/setup` (step 5) is for connecting clients only, and its key never goes into `owner-passkeys`. Keep `require-attestation: "true"` (the default) until a real label event made through `globalhost-owner` has shown `performed_via_github_app` (PLAN P25-03).
7. **Add the connector** in Claude: Settings → Connectors → Add custom connector. URL: `https://mcp.globalhost.ai/mcp`. Under Advanced settings, set the OAuth Client ID to `claude-ai` and leave the secret blank. Then connect: GitHub sign-in, consent page, passkey.

## Ship page

`ship-page/` (repo root) is the static page where the owner's ship passkey is registered and used. `.github/workflows/ship-page.yml` publishes it to GitHub Pages on each push to `main` that touches it, or by hand. Nothing else can change it: it has no build step and loads nothing from anywhere else. Enabling it needs the owner's approval, because these are GitHub settings and a DNS change:

1. **Verify the domain for Pages** (blocks another GitHub account from claiming `ship.globalhost.ai`): GitHub → Settings (your account) → Pages → Add a domain → `globalhost.ai`. Add the TXT record it shows (`_github-pages-challenge-anlinguist.globalhost.ai`) in Cloudflare DNS, then press Verify.
2. **DNS:** in Cloudflare, add `CNAME ship → anlinguist.github.io`, **DNS only** (grey cloud, not proxied), so GitHub can issue the certificate and serve the page itself. The preview router's `*.globalhost.ai/*` route must not catch this host: with the record DNS-only, Cloudflare doesn't route the request through Workers at all.
3. **Pages source:** the factory repo → Settings → Pages → Build and deployment → Source: **GitHub Actions**.
4. **Run the workflow:** Actions → `ship-page` → Run workflow (on `main`). Check that the `github-pages` environment's deployment branches allow only `main` (Settings → Environments → `github-pages`).
5. **Custom domain:** Settings → Pages → Custom domain: `ship.globalhost.ai` → Save. Wait for the DNS check, then tick **Enforce HTTPS** once it's offered.
6. **Check it:** `https://ship.globalhost.ai/register` loads with no console errors, and `https://ship.globalhost.ai/` without a link says "The link is for another version of this page. Ask for ship again." Then follow step 6 of the setup above.

The page publishes no `/.well-known/webauthn` (related origins) file, and must never publish one: that file would let other origins use the ship passkey. A change to `ship-page/` decides what the owner's passkey signs, so review it like a change to the ship action. `ship-page/CNAME` is documentation only: with an Actions deployment, the domain comes from the Pages settings (step 5).

**Keep the name from being taken over:**
- never remove the Pages custom domain while the `ship` CNAME exists. When retiring the page, delete the DNS record first, then the custom domain; otherwise another GitHub user's Pages site could claim `ship.globalhost.ai`;
- keep `globalhost.ai` verified for Pages (step 1), and never create other records under `ship.`;
- no factory App may hold the `pages` permission: the token broker refuses to grant it and the App manifest never requests it;
- if globalhost is ever onboarded to itself, add `ship-page/**` to its immutable paths.

## Push notifications: rollout

Nothing is sent until every step is done. Each is the owner's, since it's a secret, a deploy or a repo setting.

1. **Set the VAPID key.** From `packages/mcp`, this generates a P-256 key and pipes it straight into the secret, so it's never printed or saved:
   ```
   node -e 'const k=require("node:crypto").generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"});process.stdout.write(JSON.stringify(k))' | npx wrangler@4.162.0 secret put VAPID_PRIVATE_KEY
   ```
   Replacing it later makes every device register again.
2. **Turn it on:** in `wrangler.jsonc`, set `PUSH_NOTIFY` to `"on"`. Check `NOTIFY_REPOS` lists each product repo by GitHub repository ID with its default branch (`gh api repos/<owner>/<repo> --jq .id`), and that `MCP_CLIENTS`' `ghost-app` entry has `"push_devices": true`. Then `pnpm build` at the repo root and `npx wrangler@4.162.0 deploy` here.
3. **Have the G.Host app live** (`packages/app/README.md`: Access application, secrets, deploy). Notifications have no other way in.
4. **Register the phone:** open `https://app.globalhost.ai` in Safari, Share, Add to Home Screen, open G.Host from the home screen and connect it (GitHub sign-in if asked, then the consent passkey on `mcp.globalhost.ai`). On the inbox tap Notifications, then Turn on notifications, and allow them. A test notification ("Notifications are on") should arrive within seconds. Repeat on any other device, each from its own home-screen app.
5. **Update each product repo's workflows** from `templates/.github/workflows/` (`globalhost.yml`, `globalhost-review.yml`, `globalhost-release.yml`). They pass `GLOBALHOST_NOTIFY_URL` through to the steps. Merge that PR yourself. A `gce-vm-pull` product's release workflow is unchanged, so its releases aren't announced yet (ADR-0031, Consequences).
6. **Enable it per repo:** set the repository variable `GLOBALHOST_NOTIFY_URL` to `https://mcp.globalhost.ai` (Settings → Secrets and variables → Actions → Variables). Unset it to stop that repo's notifications.
7. **Check:** the next plan, PR or review in that repo produces a notification, and its job log shows `notify: <kind> #<n>: HTTP 200`. A `403` means the job's token didn't match `NOTIFY_REPOS` or the workflow table (ADR-0031 §3); the Worker's log has the reason.

**Turning it off:** set `PUSH_NOTIFY` to `"off"` and deploy (nothing is sent; devices stay registered), unset a repo's `GLOBALHOST_NOTIFY_URL`, or forget every device:
```
curl -X POST -H "Authorization: Bearer $ADMIN_SECRET" https://mcp.globalhost.ai/admin/push-clear
```

## Revoke everything

```
curl -X POST -H "Authorization: Bearer $ADMIN_SECRET" https://mcp.globalhost.ai/admin/revoke-all
```

This revokes every grant and deletes the stored GitHub tokens. Then it deletes the owner's whole authorization of the `globalhost-owner` App at GitHub, which is the only way to end a refresh token. If the user token has expired, it first refreshes once to get a live one. The next sign-in asks GitHub to authorize the App again. The response says what happened: `githubToken` is `revoked`, `revoke_failed` or `none`. `refreshInFlight` is true when a refresh was running. That refresh's result isn't stored, and it deletes the authorization with its own new token when it lands. On `revoke_failed`, revoke the App's authorization yourself (GitHub → Settings → Applications → Authorized GitHub Apps).

`/admin/reopen-registration` does the same, deletes the passkey, and posts a fixed-text notice on `GRANT_NOTIFY_ISSUE` first (`noticePosted` in the response). Then set a new `SETUP_SECRET` and register at `/setup`.

## Develop

```
pnpm --filter @globalhost/mcp build typecheck test
```

Tests run in Node with an in-memory Durable Object, a fake GitHub (hand-written fixtures in `test/fixtures/`), and a software passkey that produces real ES256 WebAuthn responses for SimpleWebAuthn to verify. `test/ship-page.test.ts` and `test/ship.test.ts` load the ship page's own `ship-page/ship-core.js` as-is, to hold its challenge to core's and drive a confirmation from the page through this Worker to the ship action's verifier. They make no network calls. The review and run markers in the fixtures are rendered by `@globalhost/dispatch`, so a change to those formats breaks these tests. `test/webpush.test.ts` reproduces RFC 8291's example message byte for byte and decrypts pushes the way a browser does (`test/push-helpers.ts`, written independently of the encryptor); `test/notify.test.ts` signs GitHub-shaped OIDC tokens with a test RSA key served as a fake JWKS.
