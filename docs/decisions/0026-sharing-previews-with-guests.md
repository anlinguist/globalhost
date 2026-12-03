# ADR-0026: Sharing one PR's preview with a guest

- Status: proposed
- Date: 2026-12-03 (decisions 5 and 9 amended the same day: the owner chose shares that follow the PR, and automatic seat cleanup; decision 2's gate run the same day, results recorded there)
- Amends: ADR-0007 and ARCHITECTURE §2.6 (previews were owner-only), ADR-0025 §4 (the ship page and the ship passkey also confirm shares)
- Builds: ADR-0021 (MCP tools act as the owner), ADR-0016 (preview identities)

## Context

The owner wants to show a factory PR's preview to someone else before shipping it, and to do it from the phone through GHost. Today every preview host sits behind one Cloudflare Access application on `*.globalhost.ai` that admits only the owner's email and the screenshot service token, and each preview's `access-guard` sidecar accepts only that application's JWTs. Adding a guest's email to that application would open every preview, current and future, for every product: `related`'s sample-family previews included. A share has to be scoped to one PR's hosts, expire, be revocable, and leave a record on GitHub; a guest's Cloudflare seat should go away by itself.

Three constraints shape the design:
- **No credential outside Pulumi that can change Access configuration.** An API token that can edit Access applications, policies, groups or Zero Trust lists can't be limited to one application, so a Worker holding one could open every preview or remove the MCP bypass. Access configuration stays static and Pulumi-owned. (Freeing seats needs a much narrower token; decision 9.)
- **A compromised MCP Worker must not be able to create a share.** It can already act as the owner on GitHub, but it can't merge (ADR-0025 §4); it shouldn't be able to grant an outsider access to running agent-written code either.
- **The guard must still stop the `*.run.app` bypass.** Preview services take traffic from anywhere (`INGRESS_TRAFFIC_ALL`), so whatever lets a guest in at the edge has to be checked again inside the revision, for that revision only.

## Decision

1. **Guests use their own hostnames.** A shared PR is reachable at `<product>-<part>-pr-<n>-share.globalhost.ai` as well as its owner host; both route to the same tagged revision. Only `-pr-<n>-share` hosts exist: the router refuses `-dev-share` and anything else ending in `-share`, and the MCP refuses a share whose guest label would exceed 63 characters. Owner hosts keep their application and policies unchanged, and the owner can't open a guest host unless they share it with themselves.

2. **One static guest Access application** (Pulumi, `infra/factory/src/previews.ts`) on `*-share.globalhost.ai`:
   - its own AUD tag, which the guard treats as the guest audience (decision 6);
   - the one-time PIN as its only login method. Pulumi creates that identity provider if the account lacks one and sets `allowedIdps` on the guest application only; the owner application keeps its current login methods;
   - a 24-hour session, no app-launcher entry, and no service-token policy (screenshots use owner hosts).

   **Who may sign in.** Chosen: External Evaluation (see the gate results below). Preferred: an Access **External Evaluation** rule that calls an endpoint on the preview router, which answers allow only when a valid share (decision 4) exists for that email. Strangers then never get a guest JWT, and don't take one of the free plan's 50 seats. Fallback, only if External Evaluation can't see which host is being signed in to: include **everyone**, so Access proves only that the guest controls an email address and the router and guard decide what they may see. With the fallback, anyone can sign in on a `-share` host (and see a 403), each such sign-in takes a free seat until the hourly cleanup (decision 9) frees it, and the login page can be used to send one-time codes to arbitrary addresses within Cloudflare's own rate limits. A burst of strangers could still fill the 50 seats until the next hourly cleanup.

   **Gate results (2026-12-03).** Both checks passed:
   - **Precedence.** With the guest application applied, `x-pr-1-share.globalhost.ai` and `numu-know-web-pr-58-share.globalhost.ai` redirect to the guest application's login (its AUD as `kid`), and `x-pr-1.globalhost.ai` and the owner's preview hosts still redirect to the owner application's. `mcp.globalhost.ai` still bypasses Access. The stage-1 guest policy admits the owner alone until stage 2.
   - **External Evaluation sees the host.** A temporary evaluator, since removed, logged only claim names while the owner signed in once on a guest host. Access called it twice per sign-in, both times with the guest AUD and a `request_url` claim:
     - first at login, with the application's pattern (`*-share.globalhost.ai/`);
     - then for the host itself (`numu-know-web-pr-58-share.globalhost.ai/`).

     So the evaluator is the preferred design, in two steps: the login call passes only if the email has at least one share that passes the router's full check, and the host call passes only if it has one for that exact host. The router and guard still check every request (decisions 4 and 6). The everyone fallback isn't used. Still unproven: whether a stranger refused at the login call takes a seat. That needs a sign-in from a non-owner address, and the hourly cleanup (decision 9) frees such a seat anyway.

   **Gate before anything else is built (run 2026-12-03; passed):** Cloudflare's documentation allows a partial wildcard (`*-share`), but doesn't say which application wins when it overlaps `*.globalhost.ai`. The first implementation PR applies the guest application alone and checks from outside that `x-pr-1-share.globalhost.ai` redirects to a login for the guest application's AUD and `x-pr-1.globalhost.ai` still redirects to the owner application's; the same PR settles External Evaluation versus the fallback. If the owner application wins, guests are simply locked out (fail closed) and this ADR comes back to the owner before any other change.

3. **A share is signed with the ship passkey and recorded on the PR.**
   - `share_preview { repo, number, email, days }` (MCP write tool, `days` 1–7, default 3) checks that the repo is a product with hosted preview parts and the PR is an open factory PR. The email must be a plain ASCII address, at most 254 characters, no display name, and is lowercased. The tool returns a link to `https://ship.globalhost.ai/share/` and makes no change by itself.
   - The link's fragment carries the share epoch (decision 4), the repo, PR number, the guest host(s), the email, the issue time `iat`, the expiry `exp` and a nonce. The page shows the email with its domain set apart, each host, the expiry, that the share follows the PR (the guest sees each new push until it ends), and a fixed warning that the preview runs unreviewed agent-written code on dev data. It sets every value with `textContent` and keeps the ship page's CSP and Trusted Types: a script injection on that origin could mint ships as well as shares.
   - The page computes the WebAuthn challenge itself as the SHA-256 of the UTF-8 lines `globalhost-share:v1`, `epoch`, repo, PR number, the hosts joined by `,` in sorted order, email, `iat`, `exp`, nonce, joined by `\n`. The epoch comes from the link like every other field: the signature covers it, and the router accepts only its own configured value, so a wrong one fails there. Core holds the definition, and tests hold the page's, the MCP Worker's and the router's copies equal to it. It asks for the **ship passkey** (RP ID `ship.globalhost.ai`, user verification required). The `globalhost-share:v1` prefix keeps a share assertion from ever verifying as a ship (`globalhost-ship:v1`) and the reverse. Same link rules as a ship: 10 minutes, no unknown or repeated fields, its own origin only, never framed.
   - The page posts the assertion to `https://mcp.globalhost.ai/share/confirm`. The Worker takes it only from the ship page's origin, verifies it against `SHIP_PASSKEYS`, requires it to match a pending link (single use, PR still open), and writes one record per host to a Workers KV namespace (`globalhost-preview-shares`, created by Pulumi; its ID is added to `packages/mcp/wrangler.jsonc`, since the Worker deploys with Wrangler). The key is `v1:<guest host>:<email>`; the value holds the link's fields and the assertion; KV's expiry is set to `exp`.
   - **Audit on GitHub, first.** Before writing any record, the Worker comments on the PR with a `<!-- globalhost:share … -->` marker: share ID, hosts, `exp`, and a keyed hash of the email (HMAC-SHA-256 under a Worker secret), never the email. Only after the comment is posted does it write the KV records; if that fails, it posts a follow-up comment saying the share failed (the same pattern as a ship that fails after its attestation comment). So no share can exist without its comment; a comment can exist for a share that never went live, and says so when the Worker can. `revoke_share` comments the same way. Product repos can be public, so the comment names no person.
   - `revoke_share { repo, number, email? }` deletes the PR's records (one guest's, or all). It needs no passkey: it only removes access. `item` on a PR lists its active shares.

4. **The router decides per request, and doesn't trust the KV record.** On a guest host the preview router:
   - verifies the Access JWT itself (RS256 against the team's published keys, cached, issuer, the guest AUD, expiry) and takes the email from its claims, never from a header, lowercased;
   - reads `v1:<host>:<email>` and verifies the stored assertion against the ship passkey public key in its own Pulumi-set config. That config accepts only EC P-256 keys (the owner's ship passkey is one); `SHIP_PASSKEYS` also allows Ed25519 and RSA, so moving to such a passkey means extending the router first. That means the challenge recomputed from the record's fields, the RP ID hash, the origin, and user presence and verification. It also checks that the requested host is in the record's hosts, that every host in the record names the record's PR number and a product part that belongs to the record's repo (the router's service map gains each product's repo; the page shows the same check), the email equals the JWT's, `epoch` equals the router's configured share epoch, `exp` hasn't passed, `iat` isn't more than 5 minutes in the future, and `exp − iat` is at most 7 days. A record the MCP Worker wrote without the owner's passkey fails here, and so does one with a longer life than the page allows;
   - with no valid share, answers 403 with fixed text, and never echoes the email;
   - otherwise forwards to the same tagged revision as the owner host with one **hop assertion** header, `x-globalhost-share: v1.<b64url email>.<exp>.<b64url signature>`. The signature is Ed25519 over the lines `globalhost-share-hop:v1`, the origin host it is about to call (`pr-<n>---<service host>`), the email, and `exp` (now + 60 seconds).

   The **share epoch** is an integer whose only source of truth is the router's config, set by Pulumi; the MCP Worker's config carries the same value to fill in links. Raising it ends every share at once, whatever is in KV. That is the owner's revoke for when the MCP Worker can't be trusted: a compromised Worker can rewrite a deleted record (it can read every signed assertion), but it can't change the epoch.

   Verified shares are cached per isolate for at most 60 seconds, and KV propagation (including of "not found") takes up to 60 seconds more. So a revoke, or a new share, takes effect within about 2 minutes.

5. **A share covers the PR, not one commit** (the owner's choice: re-sharing after every steering round would be cumbersome). The guest sees whatever the PR's preview currently runs, including pushes the owner hasn't looked at yet; the page says so. A share ends at the earliest of its expiry, a revoke, a raised epoch, or its PR's preview going away. When a PR closes, the nightly `cleanup.yml` removes its preview tag once it has been closed for an hour (ADR-0020), so a guest can still see the last preview for up to about a day after a merge; the hourly cleanup (decision 9) then notices the tag is gone and deletes the records. Reopening a PR before that revives an unexpired share.

6. **The guard checks the guest path itself.** `access-guard` gets `GUEST_ACCESS_AUD` and `SHARE_HOP_PUBLIC_KEY` from Pulumi's service template. `loadConfig` refuses to start if the guest AUD also appears in `ACCESS_AUD`, or if only one of the two is set; with neither, the guest path is closed. Putting the guest AUD in `ACCESS_AUD` would let any signed-in stranger open every preview directly, and an adversarial test holds this. A JWT carrying an owner AUD is handled exactly as today. A JWT carrying only the guest AUD passes only with exactly one `x-globalhost-share` header and one `Host`, where:
   - the signature verifies;
   - its origin host equals the request's `Host`;
   - its email equals the JWT's email claim, both lowercased;
   - its `exp` hasn't passed, allowing the guard's usual 60-second clock skew.

   So a guest JWT opens nothing when sent straight to a `*.run.app` URL, and a hop assertion for one revision fails on any other: other PRs, the untagged URL, other services. The guard strips the header before the app, as it already does for every `x-globalhost-*` header.

7. **The hop key** is an Ed25519 key pair generated by Pulumi (`@pulumi/tls`, `PrivateKey`: a new dependency, because it is the only way to make the key without a person handling it), kept in the KMS-encrypted stack state like the screenshot service token's secret. The private key is a secret binding on the router Worker; the public key goes into the preview services' guard settings. A rotation is a Pulumi replace; open PRs' revisions keep the old public key until their next preview deploy, so guests of those PRs are locked out until then. Post-quantum note: an assertion lives 60 seconds, so recorded traffic is no use to a future quantum attacker, who would have to forge one live. Moving the hop to ML-DSA is a key and algorithm swap once Workers support it.

8. **Previews know their guest host.** The preview deploy adds the guest host to the dev project's Firebase authorized domains next to the owner host, and the cleanup removes both, so sign-in works on a guest host. It's done for every PR whether or not it's shared: the hosts are deterministic and a host without a share serves nothing.

9. **Seats and records clean themselves up.** The preview router gets an hourly Cron Trigger (free) that:
   - deletes share records whose preview tag is gone: it asks the tag's guard health path (`pr-<n>---<service host>/__guard/healthz`, which needs no credential), and Cloud Run's 404 for an unknown tag means the PR's preview was removed. Any other answer or error keeps the records; deleting can only remove access. No GitHub call is made, so private repos are covered too;
   - lists the Zero Trust users, and frees the seat of every user whose email isn't one of the owner's (`ownerEmails`, plus an explicit `keepEmails` list in the stack config for anyone else the owner adds later) and who has no share left that passes the router's full check (passkey, epoch, expiry). Emails are compared lowercased and taken from verified record values, never parsed from KV keys, so records the MCP Worker writes without the passkey can't hold seats. It pages through every KV and users listing, and skips the seat step entirely on any error, on a partial listing, or when no owner email appears among the users (a sign of bad config). It never frees an `ownerEmails` or `keepEmails` user. Freeing means setting both `access_seat` and `gateway_seat` to false, Cloudflare's "remove user". It doesn't end an open Access session, and it isn't access control: the router already refuses a guest without a share;
   - logs only counts.

   Its Cloudflare API token holds exactly **Access: Users Read** and **Zero Trust: Seats Write**, on this account. It can't read or change applications, policies, groups, lists or identity providers. Misused, it can read the users list (the owner and current guests) and free seats, which forces a fresh sign-in. The owner's seat comes back at their next login, unless all 50 seats are taken by then (strangers under the fallback, or someone holding a stolen token signing in repeatedly); the owner then frees seats in the dashboard. The owner creates it in the Cloudflare dashboard and sets it as a Pulumi secret (`previewSeatToken`), which becomes a secret binding on the router: no secret passes through Claude. Without it the cron does only the record cleanup. A stack config flag, `previewSeatCleanup`, is `dry-run` (log what it would free) until the owner sets it to `apply` after checking a run's log. Both permission names are as Cloudflare's API reference lists them for listing users and for "Update a user seat"; the first implementation PR confirms the token can do nothing else.

   The account today has one Zero Trust user (the owner) and no Access applications other than the previews and the MCP bypass, so the rule can't remove anyone else. Adding another Access application with its own users later means adding them to `keepEmails` first.

## Consequences

- Owner previews don't change: same hosts, application, policies and guard path. The guest path is additive and fails closed at each layer. All of these mean 403:
  - no share record, an unsigned record, or a stale epoch;
  - an Access application that doesn't take precedence;
  - a missing, stale or mismatched hop assertion;
  - a closed PR, once its preview tag is removed;
  - a guard without the new settings.
- **Cost:** none new. Workers KV and Access stay in their free tiers. Cloudflare Zero Trust's free plan counts every user who signs in as a seat, up to 50; the hourly cleanup (decision 9) frees guests' seats once their shares end, so the owner never removes guests by hand.
- **Where a guest's email exists:**
  - the owner's conversation with Claude (the `share_preview` input, the link, `item`'s list of shares);
  - the pending link and the KV records, deleted when the share expires, is revoked, or its PR's preview is removed;
  - Cloudflare's Zero Trust users list, until the hourly cleanup frees the seat after the guest's last share ends (Cloudflare may keep the user record without a seat), and Access logs, under Cloudflare's retention.

  It never goes into a repo, an issue or a comment: the audit comment carries only the keyed hash. The router and the MCP Worker log the share ID and host, never the email, a JWT or request headers, and the router's Workers observability is configured not to capture headers (checked in the second implementation PR).
- **What a compromised MCP Worker can do:** revoke shares; restore a revoked share until its signed expiry (the owner raises the epoch to end all shares); send the owner a share link with an email they didn't intend (the page shows it in full). It can't create a share the router accepts or extend one past its signed expiry.
- **What a guest can do:** use the preview like the owner does, with dev or sample data, for the hosts and time on the page, including whatever the agents push to the PR in that time. They can't reach another PR, another product, an owner host or the `dev` host. Preview code is untrusted, so a malicious preview could try to phish a guest on a `globalhost.ai` host; cookies stay host-only and the Access cookie never reaches the app, as for the owner.
- **Residual risks:**
  - whoever can publish the ship page or control `globalhost.ai` DNS (ADR-0025 §4) can also mint shares;
  - whoever can change Pulumi state or the router's config can change the passkey key or epoch the router trusts, or the hop key. That means the owner's account, the factory's state bucket and its KMS key;
  - Cloudflare Access itself, for the guest's email proof;
  - the seat token (decision 9): read the users list and free seats, nothing more;
  - the router now verifies JWTs, WebAuthn assertions (P-256 signatures converted from DER) and Ed25519 in one import-free file. Its share-message and assertion checks share test vectors with the ship page and core;
  - the ship passkey's public key now has three copies: `SHIP_PASSKEYS`, the ship workflow's `owner-passkeys`, and the router's config. Changing the passkey means updating all three.
- `ARCHITECTURE.md` §2.6, the permission table and the cost table change with the implementation PRs, which are, in order:
  1. the guest Access application, the precedence check, and External Evaluation versus the fallback (decision 2; decided for External Evaluation by the gate results). External Evaluation needs its own signing key pair with a published keys URL (Access signs its call; the evaluator signs its answer) and an endpoint host outside the owner application (a bypass application, as for `mcp`). Whether a denied evaluation takes a seat is checked in stage 2;
  2. the hop key, the KV namespace, the epoch, the router's guest path, the guard's guest check, and the hourly cleanup (decision 9);
  3. the share page on `ship.globalhost.ai`, `/share/confirm`, the audit comment, and the `share_preview` and `revoke_share` tools;
  4. the preview deploy and cleanup changes for authorized domains.
