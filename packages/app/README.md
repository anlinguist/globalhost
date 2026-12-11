# packages/app: the Ghost app

The owner's one installable app, Ghost, at `app.globalhost.ai` (ADR-0030, PLAN Phase 3). It opens in **Chat** (ADR-0024's backend, behind `GHOST_CHAT`): conversations are saved and listed under **Chats**, and messages can carry attachments (images, PDFs, text files; ADR-0030 amendment "chat home, Chats history, attachments"). The header opens the **Inbox** (with the count of what needs the owner), **New chat** and **Settings** as bottom sheets. The Inbox, an item view with its actions, and Settings (the connection and push notifications, ADR-0031) run over the MCP server's tools.

- **Deep links and tool groups** (ADR-0030 amendment 2026-12-11): each conversation has its own route, `#/chat/<id>` (the backend's 24-character id, nothing else is looked up). The URL follows the conversation on screen, a link opens it (a missing one says "Chat not found" with Start a new chat), and back and forward move between conversations. Consecutive tool calls collapse to one line ("Read 6 files · searched code 3×", "Ran 15 tools" past three kinds, "· 1 failed" in warn) that opens to the per-call lines; a refused call's line opens to its reason. After Ghost files an idea, "Plan it" runs the item screen's own plan action (its confirm sheet) and "Open issue" opens the issue's Details. Once the plan is asked for, the buttons become one status line (`plan-status.ts`): "Planning… started 2 min ago" (or "Building…"), then "Plan ready" (Open plan), "Planning failed" or "Build failed" (the retry, and the factory's latest note), or the state's own words. It reads `item` after 15 s, 30 s, then each minute while the chat is open (a sheet over it included) and the tab is visible, for at most 30 minutes; a saved chat reads each filed idea once on open, and not at all once its answer is known this session.
- **Current project** (ADR-0030 amendment 2026-12-11): the header title is a picker of the inbox's scopes (All products, each multi-repo project, each product), each with its needs-you count; the pick is kept on the device (`ghost.scope`, shared with the inbox switcher). The empty chat shows that project's situation from the inbox answer (needs you, in progress, the week's last merge), a new conversation is tied to it (`project` on its first `POST /api/ghost/chat`; the backend tells Ghost, the owner's text is untouched), and Chats lists its conversations with "Show all" one tap away. "New product…" and "Bring in a repo…" wait for ADR-0023.
- **Inbox**: `inbox` and `products` with `structured: true`, grouped into Needs you, In progress and Done this week, under a product switcher (All, each multi-repo project, each product), opening on the current project. One row per piece of work (an issue and its factory PR are one row, the PR): its title, the repo and number, its status in words. Tap to open. Groups, statuses and primary actions all come from one state table (`STATE_RULES`, ADR-0030 amendment 2026-12-04).
- **Item**: `item` with `structured: true`. A summary (state, the review of the head, checks, preview link, spend), the next step as the primary button, the other actions under it, and the plan, review, description, comments and details folded (closed until tapped).
- **Actions** (on the item, each only where it fits): Ask for a plan / Approve plan and build (`plan`, `build`), Steer or Reply (`steer`), Fix the review (`fix_review`: adds `factory:fix-review`, ADR-0027), Ship… (`ship`), Share preview… / End shares… (`share_preview`, `revoke_share`), Discard (`discard`). Every write asks first in a sheet. `ship` and `share_preview` only return a link: the app opens it on `ship.globalhost.ai` in a new top-level page (an in-app browser sheet in the iOS PWA), where the owner checks it and confirms with the ship passkey. The app never runs a passkey ceremony; its `Permissions-Policy` turns WebAuthn off on this origin.
- **Settings** (`#/notifications`, top right): the connection (until when, Disconnect), push notifications for this device, and a placeholder for usage. The MCP Worker sends them (ADR-0031); see "Push notifications" below.

**Text the owner didn't write** (titles, bodies, comments, the plan, the review) comes as fields marked untrusted in the structured output. It's shown as plain text only, never a link, button or markup: titles after a small dashed "bot" or "not you" tag (inbox rows drop the "bot" one, since nearly every row is the bot's), longer text behind a dashed rule under "Not written by you". If the structured copy is missing or malformed (an older MCP Worker), the screens show the tool's text as before, with untrusted blocks in a box marked "Not written by you".

```
browser (PWA, same origin only) ──/api──▶ app Worker ──service binding──▶ MCP Worker ──▶ GitHub (as the owner)
            ▲                               │  Access JWT (this app's AUD, owner email) on every request
            └── Cloudflare Access ──────────┘  Durable Object: the app's MCP grant, sealed (GRANT_ENC_KEY)
```

## How it holds the grant

The app is the pre-registered OAuth client `ghost-app` on the MCP server (ADR-0021 §2): no dynamic registration, one redirect URI, `https://app.globalhost.ai/oauth/callback`. Connecting goes through the MCP server's own pages (GitHub sign-in if needed, then its consent passkey), with PKCE (S256), a state bound to a `__Host-` cookie in the browser that started it, and the RFC 9207 `iss` check.

The tokens never reach the browser. One Durable Object keeps them, sealed with AES-256-GCM. Each refresh token is presented at most once, because the MCP server treats a rotated-out one as theft and wipes the owner's GitHub sign-in. So:

- token refreshes are serialized, and the grant is marked in flight before one goes out;
- a lost answer drops the grant and asks the owner to reconnect, instead of retrying;
- a 401 from `/mcp` drops the grant without refreshing.

The grant ends 8 hours after connecting (ADR-0024 §4). The MCP server enforces the same cap (`max_grant_s: 28800` on the `ghost-app` entry), so a copy of the tokens can't be refreshed past it, and a grant the app drops early lapses at the server by then.

Disconnect forgets the grant in the Durable Object first, then asks the MCP server to revoke it (`POST /revoke` with the refresh token, RFC 7009). That call is best-effort: if it fails, the app is still disconnected and the server's grant lapses at the cap. `/api/disconnect` answers `{ ok: true, revoked }`. Owner action: redeploy the MCP Worker (it gains `/revoke`) and then this Worker; until the MCP Worker is redeployed, Disconnect works as before and reports `revoked: false`.

## Push notifications

The MCP Worker holds the VAPID key and the owner's devices and sends every notification. This app only subscribes the device and relays the subscription, over the same grant it calls tools with:

```
Notifications screen ──/api/push/subscribe──▶ app Worker ──POST /push/subscribe, Bearer <grant>──▶ MCP Worker ──▶ push service ──▶ this device's service worker
```

- `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`. All need the Access JWT; the POSTs also need the app's own origin. Without a live grant they answer "not connected" and relay nothing.
- The Worker refuses a malformed subscription (anything but `{ endpoint: https…, keys: { p256dh, auth } }` with the right lengths) before relaying it. The MCP Worker checks it again (an allowlisted push service, a P-256 key) and accepts it only from the `ghost-app` grant (`push_devices` in its `MCP_CLIENTS`).
- `src/sw/sw.ts` shows each push as sent and, on a click, opens only a `github.com` link or the app.
- The MCP Worker answers with codes; the screen shows its own fixed sentences.

## Files

| Path | What |
|---|---|
| `src/worker/` | The Worker: Access check, `/api`, the OAuth callback, the Durable Object (`AppState`), the headers (CSP, Trusted Types, Permissions-Policy) |
| `src/client/` | The browser modules, compiled to `dist/public/*.js` and served as-is (no bundler). `model.ts` checks the structured output and decides groups and actions; `project.ts` keeps the current project and summarizes it; `view.ts` builds the Inbox and Item screens from it; `render.ts` turns tool text into DOM nodes (sheets, fallback). Text only, everywhere |
| `src/sw/sw.ts` | The service worker: an offline copy of the shell (never caches `/api` or `/oauth`), and the push and notification-click handlers |
| `public/` | `index.html`, `styles.css`, `manifest.webmanifest`. The icons come from `docs/brand/` at build time |
| `scripts/build-assets.mjs` | Assembles `dist/public`: copies the brand SVGs, renders the PNG icons (192, 512, maskable 512, apple-touch 180, 32 px favicons, `favicon.ico`) with `@resvg/resvg-wasm`, and fills the service worker's build id and shell list |

## Owner setup (not done yet)

All of this is outward-facing, so the owner does it, in this order:

1. **Access application:** `ghostApp: on` in `infra/factory` and `pulumi up` (`infra/factory/README.md`, "G.Host app"). Put the `ghostAppAccessAud` output into `ACCESS_AUD` in `wrangler.jsonc`.
2. **MCP client:** deploy the MCP Worker with the `ghost-app` entry now in `MCP_CLIENTS` (`packages/mcp`: `pnpm build`, then `npx wrangler@4.162.0 deploy`).
3. **Secrets**, from `packages/app` (each command prompts for its value):
   ```
   npx wrangler@4.162.0 secret put OWNER_EMAILS    # the Access owner email(s), comma-separated
   npx wrangler@4.162.0 secret put GRANT_ENC_KEY   # 32 random bytes, base64: openssl rand -base64 32
   ```
4. **Deploy:** from the repo root run `pnpm i && pnpm build`, then from `packages/app` run `npx wrangler@4.162.0 deploy`. The custom domain creates the `app.globalhost.ai` record and certificate; the zone route `app.globalhost.ai/*` takes the host from the preview router.
5. **Check:**
   - `https://app.globalhost.ai/` asks for the Access login, then shows "Connect";
   - a request without the Access cookie, for example `curl -sI https://app.globalhost.ai/`, gets Access's redirect, not the app;
   - Connect shows the MCP consent page naming "G.Host app" and the `app.globalhost.ai` redirect host, then the inbox;
   - `status` in Claude lists two grants, Claude and G.Host app;
   - "Add to Home Screen" installs it.
6. **Ship from the app:** Actions → Ship… → "Open the ship page" opens `ship.globalhost.ai` with the PR and commit. Confirm there with the ship passkey.
7. **Notifications** (optional, once the MCP Worker's push is on: `packages/mcp/README.md`, "Push notifications: rollout", steps 1–2): on the phone, open G.Host from the home screen (iOS delivers Web Push only to home-screen apps), connect, then Settings → Turn on notifications. A test notification arrives within seconds. Each device is registered from its own home-screen app; the MCP Worker keeps at most 10.

To end the app's access at once: `/admin/revoke-all` on the MCP server (it revokes every client), or delete the Worker.
