# ADR-0031: Push notifications to the owner's phone

- Status: proposed
- Date: 2026-12-03
- Builds: PLAN Phase 3 ("Web Push with tiers"), FACTORY-YAML §3.10 (`notifications`)
- Amends: ADR-0030 §7 (fills the hooks it left for this track), ADR-0021 §2 (a per-client `push_devices` flag in `MCP_CLIENTS`)
- Relates to: ADR-0024 (the one G.Host app), ADR-0021 (the MCP Worker, its Durable Object), ADR-0022 §2 (how the token broker checks GitHub OIDC tokens), ADR-0025 §4 (the ship passkey, untouched)
- Revised: 2026-12-03, before anything shipped. The first draft served a second installable page at `mcp.globalhost.ai/app/` and registered devices with the MCP server's passkey there. The owner chose one installable G.Host app at `app.globalhost.ai` (ADR-0024, ADR-0030), so the device side moved into it (§1, §6).

## Context

The owner's top ask for the phone: tell me when a plan is ready, a factory PR opens or gets a new preview, a review is posted, or a run fails. Today they find out by opening GitHub or asking GHost. Notifications need an installable page with a service worker, a place to keep each device's subscription, a sender that holds the VAPID key, and a way for factory workflows to say "something happened". The G.Host app shell (ADR-0030) is already the owner's one installable app, at `app.globalhost.ai`, behind Access, with a service worker at scope `/` and hooks reserved for this track.

Three things have to stay true:
- **Nothing untrusted reaches the lock screen.** Plans, PR titles, review text and CI output are all written by agents or strangers. A notification is shown outside any fence, so it can carry none of it.
- **Only the factory can trigger one.** A stranger who finds the endpoint must not be able to send the owner "Ship PR #58 now".
- **Only the owner can register a device.** Otherwise someone else would receive the owner's product names and PR numbers, including private repos'.

## Decision

1. **The app installs and subscribes; the MCP Worker sends.** One installable G.Host app (owner, 2026-12-03), not a second PWA.
   - **In the app (`packages/app`, `app.globalhost.ai`):** a Notifications screen (`#/notifications`) with "Turn on notifications" and "Turn off on this device"; the `push` and `notificationclick` handlers in the app's one service worker (`src/sw/sw.ts`, scope `/`, the manifest the shell already has); and three Worker routes, `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe` (ADR-0030 §7's reserved paths). iOS (16.4+) delivers Web Push only to a web app added to the home screen, which the app already is.
   - **In the MCP Worker (`packages/mcp`, `mcp.globalhost.ai`):** the VAPID key, the stored subscriptions, the send path and the `/notify` ingest (§2–§5, §7). It serves no page, manifest or service worker for this: `/app/` is gone.
   - **Why the sender stays in the MCP Worker:** it already has the Durable Object, the rate limits and the OIDC check's home, and the factory's workflows already reach it. Moving the VAPID key and subscriptions into the app Worker would give a second Worker a long-lived secret and a store for no gain.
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
     | `globalhost.yml` | `globalhost` | `issues`, `issue_comment`, `pull_request_target` (an owner's `factory:fix-review`, ADR-0027) | `plan_ready`, `blocked`, `pr_opened`, `pr_updated`, `run_failed` |
     | `globalhost-review.yml` | `globalhost-review` | `workflow_run`, `pull_request_target` | `review_posted` |
     | `globalhost-release.yml` | none | `push` | `deployed`, `deploy_failed` |

     A workflow's events are exactly its triggers (a core test compares them with the templates), so a trigger added to a factory workflow can't silently lose its notifications.
   - The runner is GitHub-hosted.

   **Why OIDC rather than checking the event against GitHub's API.** The Worker could re-read the issue or PR with the owner's token to confirm a plan or review exists. That makes every notification depend on the owner's GitHub token being live (it's renewed, but can be wiped), adds GitHub calls, and "a plan was just posted" has no clean API check. A shared secret would sit in repo secrets, readable by any workflow that can read secrets, and would need rotating. The OIDC token proves which workflow file on which branch of which repo asked, and those files only change through a reviewed merge. What a forged-but-valid request could do is limited anyway: it can only make the Worker send its own fixed text about a number in a listed repo.

4. **The text is fixed (core `notificationFor`).** A request is `{ v: 1, kind, number, verdict? }` and nothing else: the schema is strict, so a title, a URL or any text is refused, not ignored. The Worker fills a template with the repo's name from its own config and the number, and builds the link itself (`https://github.com/<repo>/issues|pull/<n>`). The service worker re-checks that a link is on `https://github.com/` before opening it. A review's verdict is one of `pass`, `changes`, `escalate`, each with its own sentence.

5. **Tiers follow `factory.yaml`.** The sender maps each kind to a tier: `blocking` (plan ready, a question, a failed run or release, an escalated review), `previews` (PR opened or updated), `routine` (deployed, a passing or changes-requested review). A tier set to `none` isn't sent. Until the digest exists, `digest` is sent at once at normal urgency, so the defaults (`previews` and `routine` are `digest`) still deliver what the owner asked for. When digests are built, those tiers move to them. `blocking` notifications use Web Push `Urgency: high`, everything else `normal`. Each notification's tag is its repo, number and kind (and, for a review, the verdict), so a newer one replaces only an older one of the same kind on the device, and the service worker sets `renotify` so the replacement still alerts. Only `normal`-urgency notifications carry a Web Push `Topic` (derived from that tag), so the push service collapses an undelivered routine notification into a newer one of the same kind, but never collapses a `high` one.

6. **The owner registers a device through the app, over the app's grant.** On the Notifications screen (from the home screen on iPhone), the owner taps Turn on: the browser asks for notification permission, the app fetches the VAPID public key (`/api/push/key`), subscribes, and posts the subscription to `/api/push/subscribe`. The app Worker relays it to the MCP Worker's `POST /push/subscribe`, server to server over its service binding, with the access token of the app's own MCP grant (the `ghost-app` client, ADR-0030 §2–3). What gates a registration:
   - **Access:** every app request carries an Access JWT for the app's AUD and an owner email (ADR-0030 §4).
   - **The app's origin:** the subscribe and unsubscribe POSTs must come from the app's own page (`Origin` and `Sec-Fetch-Site`), so another site can't register a device with the owner's Access cookie.
   - **A live grant:** the app holds one only after the owner's GitHub sign-in and consent passkey on `mcp.globalhost.ai`, for at most 8 hours. Without one the app answers "not connected" and relays nothing.
   - **The client, checked by the MCP Worker:** `/push/*` accepts only an access token whose client is marked `push_devices` in `MCP_CLIENTS` (`ghost-app` only). Claude's connector's grant is refused, as is any request carrying an `Origin` header (a browser).
   - **The subscription, checked twice:** the app Worker refuses anything but a strict `{ endpoint, keys: { p256dh, auth } }` with an https endpoint and the right key lengths, before relaying; the MCP Worker checks the endpoint against its push-service allowlist (§2) and that the key is a point on P-256.

   This replaces the first draft's per-device passkey assertion: the app's origin turns WebAuthn off (ADR-0030 §5), and the consent passkey behind the grant plus Access stand in for it. Only then is the subscription stored and a fixed test notification sent. At most 10 devices are kept, and a new one past that replaces the oldest. Turning a device off relays its endpoint to `/push/unsubscribe`, which answers the same whether or not it was registered. The MCP Worker's answers are codes, never text; the app shows its own fixed sentences.

7. **Switches.**
   - `PUSH_NOTIFY` in the MCP Worker's `wrangler.jsonc` must be exactly `on`, and `VAPID_PRIVATE_KEY` must be set and valid. Otherwise `/notify` answers 503 before reading the token, `/push/key` says push is off, registration is refused, and nothing is sent. It ships `off`.
   - Each installed workflow sends only when the repo variable `GLOBALHOST_NOTIFY_URL` is set. Unset, the dispatcher, reviewer and observer behave exactly as before.
   - `POST /admin/push-clear` (Bearer `ADMIN_SECRET`) forgets every device, for a lost phone.
   - A notification is best effort: the sender never fails a step because of one, logs only the HTTP status, and doesn't retry. One 10-second deadline covers both the OIDC token request and the POST, so a hung endpoint can't hold the step.

8. **Limits.** At most 60 notifications per repo per hour. Refused `/notify` calls are limited to 30 a minute per IP in isolate memory, before the JWKS or the Durable Object is touched. The `/push/*` calls are limited to 20 per 10 minutes per IP, and failed tokens count against the IP like other token failures. These calls come from the app's Worker over its service binding, whose requests carry only the headers it sets, so they have no `cf-connecting-ip` (Cloudflare's edge sets that header on every other request, and a client can't). They all share one bucket, `service-binding`, kept apart from every edge client's IP: an outsider's failures can't use up the app's limits, and the limits are sized for one owner's devices (the app asks for the key only when the Notifications screen opens). Not yet confirmed against a live service-binding request; if Cloudflare does add the header there, the bucket is per device IP instead, and each device gets its own.

## Consequences

- **What a compromised MCP Worker gains:** nothing new. It could already act as the owner on GitHub, and it now also holds the push subscriptions and the VAPID key, so it could send the owner's devices notifications with any text. It still can't ship or share: the ship passkey stays on `ship.globalhost.ai`.
- **What a compromised app Worker (or its grant) gains:** it could register a device of its choosing to receive the owner's notifications (product names and PR numbers, including private repos'), for as long as its grant lasts (at most 8 hours from consent), and remove devices. It could already call the app's tools as the owner, which read more than that. `/admin/push-clear` forgets every device.
- **What a compromised factory workflow on a default branch gains:** it can make the Worker send its own fixed sentences about numbers in that repo, within that workflow's kinds and 60 an hour. It can't choose the text or the link's host.
- **What a push service learns:** that the factory sends this device small encrypted messages, and when. Not their content.
- **Templates change:** `globalhost.yml`, `globalhost-review.yml` and `globalhost-release.yml` pass `GLOBALHOST_NOTIFY_URL` through. Their jobs already had `id-token: write`. Product repos pick these up when the owner reinstalls the templates. The `gce-vm-pull` release workflow (rendered by its adapter, and part of the release execution set) is unchanged: its `observe` job has no `id-token`, so a VM product's releases aren't announced yet. Adding that permission is a separate, reviewed change to that adapter.
- **Owner setup** (`packages/mcp/README.md`, "Push notifications: rollout"): set `VAPID_PRIVATE_KEY`, set `PUSH_NOTIFY` to `on`, deploy the MCP Worker, deploy the G.Host app (`packages/app/README.md`), connect it, turn notifications on from its Notifications screen, reinstall the workflow templates in each product repo, then set the repo variable `GLOBALHOST_NOTIFY_URL`. Notifications wait for the app's rollout.
- **Not verified live:**
  - iOS Safari delivery to the home-screen app, and Apple's handling of the https `sub`;
  - the OIDC claims of a real dispatch, review and release job (in particular that the release `observe` job's token has no `environment` claim);
  - each push service accepting the request headers as sent.
- **Deferred:** release notifications for `gce-vm-pull` products (above), the daily digest and weekly routine summary, notifications for previews built by the product's own preview workflow (the publisher's `pr_updated` stands in, since every new head it pushes rebuilds the preview), and registering a device when the G.Host backend replaces the app Worker's grant (it takes over the `ghost-app` client and its `push_devices` flag, ADR-0030 §3).
- **Cost:** $0. Workers and Durable Object requests at this volume are in the free tier, and push services don't charge senders.
