# ADR-0031: Push notifications to the owner's phone

- Status: proposed
- Date: 2026-12-03
- Builds: PLAN Phase 3 ("Web Push with tiers"), FACTORY-YAML §3.10 (`notifications`)
- Amends: ADR-0025 §4 (the Worker's own `/setup` passkey approved OAuth consent only; it now also registers push devices, and still never counts for a ship or a share), ADR-0024 (the PWA's origin, for notifications only)
- Relates to: ADR-0021 (the MCP Worker, its passkey and Durable Object), ADR-0022 §2 (how the token broker checks GitHub OIDC tokens)

## Context

The owner's top ask for the phone: tell me when a plan is ready, a factory PR opens or gets a new preview, a review is posted, or a run fails. Today they find out by opening GitHub or asking GHost. The full G.Host PWA (ADR-0024) is a larger build: a Cloud Run backend, Access in front of `app.globalhost.ai`, a Pages project. Notifications need much less: a page the owner can install, a service worker, a place to keep the subscription, and a way for factory workflows to say "something happened".

Three things have to stay true:
- **Nothing untrusted reaches the lock screen.** Plans, PR titles, review text and CI output are all written by agents or strangers. A notification is shown outside any fence, so it can carry none of it.
- **Only the factory can trigger one.** A stranger who finds the endpoint must not be able to send the owner "Ship PR #58 now".
- **Only the owner can register a device.** Otherwise someone else would receive the owner's product names and PR numbers, including private repos'.

## Decision

1. **Hosted in the MCP Worker, on its origin, at `https://mcp.globalhost.ai/app/`.**
   - The Worker already has what this needs: the owner's passkey (RP ID `mcp.globalhost.ai`), the Durable Object, rate limits and fixed-text pages under a nonce CSP. A separate Worker would need its own passkey store or a trust link to this one.
   - **Why not `app.globalhost.ai` now:** it needs a Pages project, DNS, an Access application, and a WebAuthn related-origins file on `mcp.globalhost.ai` before its page could ask for the passkey, all outward-facing. iOS (16.4+) delivers Web Push only to a web app added to the home screen, and any same-origin page with a manifest and a service worker qualifies. When the G.Host PWA is built, its page re-subscribes there through the same API and this page can go (a later ADR).
   - **Scope:** the manifest's `scope` and the service worker are `/app/`. The worker is served without a `Service-Worker-Allowed` header, so a browser never lets it control `/mcp`, the OAuth pages, `/setup` or the ship and share endpoints. It has no fetch handler: it handles `push` and `notificationclick` only.
   - **ADR-0025's rule stands:** `ship.globalhost.ai` gets nothing new, and no origin is added as a related origin of it.

2. **Web Push, with no new dependency.** WebCrypto in the Worker does everything:
   - **Encryption:** RFC 8291 over RFC 8188 `aes128gcm`, one record, a fresh ECDH P-256 key and salt per message. The push service (Apple, Google, Mozilla, Microsoft) sees only the endpoint, the size and the timing. Tests reproduce RFC 8291's example byte for byte.
   - **Sender identity:** RFC 8292 VAPID, an ES256 JWT for the push service's origin, 12 hours, with the Worker's origin (an https URL) as `sub`, so no personal address goes to a push service.
   - **The VAPID key** is a P-256 private JWK in the Worker secret `VAPID_PRIVATE_KEY`, set by the owner with one command (`packages/mcp/README.md`). The public key comes from the same JWK, and the Worker checks that the two match. Rotating it means every device registers again.
   - **Endpoints are allowlisted.** A subscription's endpoint must be `https` on `fcm.googleapis.com`, `web.push.apple.com` (or one label under `.push.apple.com`), `updates.push.services.mozilla.com`, or one label under `.notify.windows.com`, with no port or credentials. The Worker POSTs to it, so anything else would make it a request forwarder. A 404 or 410 from the push service deletes the subscription.

3. **The ingest (`POST /notify`) takes only a factory workflow's GitHub OIDC token.** It's checked the way the token broker checks its callers (ADR-0022 §2), reimplemented with WebCrypto because the broker's code is Node-only:
   - RS256 under GitHub's JWKS, the issuer exactly GitHub's, the audience exactly `globalhost-notify` (never the broker's), at most an hour's life, and `jti` used once (a Durable Object record until the token expires). Every notification needs a fresh token.
   - `repository_id` is listed in the Worker's `NOTIFY_REPOS` with its default branch, `repository_owner_id` is the owner's, and `repository` names that repo.
   - `ref` is the default branch, `workflow_ref` names one of the factory's workflow files at that ref, and `job_workflow_ref` equals it, so a reusable workflow is refused.
   - Each workflow file has a fixed event list, GitHub environment and set of kinds (core `NOTIFY_WORKFLOWS`):

     | Workflow | Environment | Events | Kinds |
     |---|---|---|---|
     | `globalhost.yml` | `globalhost` | `issues`, `issue_comment` | `plan_ready`, `blocked`, `pr_opened`, `pr_updated`, `run_failed` |
     | `globalhost-review.yml` | `globalhost-review` | `workflow_run`, `pull_request_target` | `review_posted` |
     | `globalhost-release.yml` | none | `push` | `deployed`, `deploy_failed` |

   - The runner is GitHub-hosted.

   **Why OIDC rather than checking the event against GitHub's API.** The Worker could re-read the issue or PR with the owner's token to confirm a plan or review exists. That makes every notification depend on the owner's GitHub token being live (it's renewed, but can be wiped), adds GitHub calls, and "a plan was just posted" has no clean API check. A shared secret would sit in repo secrets, readable by any workflow that can read secrets, and would need rotating. The OIDC token proves which workflow file on which branch of which repo asked, and those files only change through a reviewed merge. What a forged-but-valid request could do is limited anyway: it can only make the Worker send its own fixed text about a number in a listed repo.

4. **The text is fixed (core `notificationFor`).** A request is `{ v: 1, kind, number, verdict? }` and nothing else: the schema is strict, so a title, a URL or any text is refused, not ignored. The Worker fills a template with the repo's name from its own config and the number, and builds the link itself (`https://github.com/<repo>/issues|pull/<n>`). The service worker re-checks that a link is on `https://github.com/` before opening it. A review's verdict is one of `pass`, `changes`, `escalate`, each with its own sentence.

5. **Tiers follow `factory.yaml`.** The sender maps each kind to a tier: `blocking` (plan ready, a question, a failed run or release, an escalated review), `previews` (PR opened or updated), `routine` (deployed, a passing or changes-requested review). A tier set to `none` isn't sent. Until the digest exists, `digest` is sent at once at normal urgency, so the defaults (`previews` and `routine` are `digest`) still deliver what the owner asked for. When digests are built, those tiers move to them. `blocking` notifications use Web Push `Urgency: high`, everything else `normal`. Each notification's tag is its repo, number and kind (and, for a review, the verdict), so a newer one replaces only an older one of the same kind on the device, and the service worker sets `renotify` so the replacement still alerts. Only `normal`-urgency notifications carry a Web Push `Topic` (derived from that tag), so the push service collapses an undelivered routine notification into a newer one of the same kind, but never collapses a `high` one.

6. **The owner registers a device with their passkey.** On `/app/` (from the home screen on iPhone), the owner taps Turn on: the browser asks for notification permission and creates a subscription with the VAPID public key. The page sends it to `/app/push/options`, which returns a WebAuthn challenge bound to exactly that subscription (a hash of its endpoint and keys) and stores it single-use. It needs no sign-in, so it names no credential (no `allowCredentials`): the browser offers the owner's discoverable passkey, which `/setup` registers with `residentKey: "required"`. The owner taps Confirm, and `/app/push/register` verifies the assertion with the Worker's own passkey (RP ID and origin `mcp.globalhost.ai`, user verification required). Only then is the subscription stored and a fixed test notification sent. An assertion made for another subscription, another origin or the ship passkey's RP ID is refused. At most 10 devices are kept, and a new one past that replaces the oldest. Unregistering one device needs only its endpoint, since it only removes.

7. **Switches.**
   - `PUSH_NOTIFY` in `wrangler.jsonc` must be exactly `on`, and `VAPID_PRIVATE_KEY` must be set and valid. Otherwise `/notify` answers 503 before reading the token, registration is refused, and nothing is sent. It ships `off`.
   - Each installed workflow sends only when the repo variable `GLOBALHOST_NOTIFY_URL` is set. Unset, the dispatcher, reviewer and observer behave exactly as before.
   - `POST /admin/push-clear` (Bearer `ADMIN_SECRET`) forgets every device, for a lost phone.
   - A notification is best effort: the sender never fails a step because of one, logs only the HTTP status, and doesn't retry. One 10-second deadline covers both the OIDC token request and the POST, so a hung endpoint can't hold the step.

8. **Limits.** At most 60 notifications per repo per hour. Refused `/notify` calls are limited to 30 a minute per IP in isolate memory, before the JWKS or the Durable Object is touched. Registration POSTs share the per-IP browser limit (20 per 10 minutes).

## Consequences

- **What a compromised Worker gains:** nothing new. It could already act as the owner on GitHub, and it now also holds the push subscriptions and the VAPID key, so it could send the owner's devices notifications with any text. It still can't ship or share: the ship passkey stays on `ship.globalhost.ai`.
- **What a compromised factory workflow on a default branch gains:** it can make the Worker send its own fixed sentences about numbers in that repo, within that workflow's kinds and 60 an hour. It can't choose the text or the link's host.
- **What a push service learns:** that the factory sends this device small encrypted messages, and when. Not their content.
- **Templates change:** `globalhost.yml`, `globalhost-review.yml` and `globalhost-release.yml` pass `GLOBALHOST_NOTIFY_URL` through. Their jobs already had `id-token: write`. Product repos pick these up when the owner reinstalls the templates. The `gce-vm-pull` release workflow (rendered by its adapter, and part of the release execution set) is unchanged: its `observe` job has no `id-token`, so a VM product's releases aren't announced yet. Adding that permission is a separate, reviewed change to that adapter.
- **Owner setup** (`packages/mcp/README.md`, "Push notifications"): set `VAPID_PRIVATE_KEY`, set `PUSH_NOTIFY` to `on`, deploy, register the phone at `/app/`, reinstall the workflow templates in each product repo, then set the repo variable `GLOBALHOST_NOTIFY_URL`.
- **Not verified live:**
  - iOS Safari delivery to the home-screen app, and Apple's handling of the https `sub`;
  - the OIDC claims of a real dispatch, review and release job (in particular that the release `observe` job's token has no `environment` claim);
  - each push service accepting the request headers as sent.
- **Deferred:** release notifications for `gce-vm-pull` products (above), the daily digest and weekly routine summary, notifications for previews built by the product's own preview workflow (the publisher's `pr_updated` stands in, since every new head it pushes rebuilds the preview), and moving the page to `app.globalhost.ai` with the G.Host PWA.
- **Cost:** $0. Workers and Durable Object requests at this volume are in the free tier, and push services don't charge senders.
