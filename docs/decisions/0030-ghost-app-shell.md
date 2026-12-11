# ADR-0030: The G.Host app shell holds its own MCP grant until the G.Host backend exists

- Status: proposed
- Date: 2026-12-03
- Amends (once accepted): ADR-0024 §3–4 (for the shell, the grant lives in the app's own Worker, not the Cloud Run backend), PLAN Phase 3 ("Cloudflare Pages + Worker")
- Builds: ADR-0021 (the MCP server and its client allowlist), ADR-0025 §4 and ADR-0026 §3 (the ship page confirms ships and shares), ADR-0016 (Access identities)

## Context

The owner wants requests and approvals to happen inside the G.Host app (2026-12-03). Approvals should show the `ship.globalhost.ai` page in an in-app sheet unless a later ADR decides otherwise. ADR-0024 puts the app behind a Cloud Run backend, `globalhost-ghost`, that holds the owner's MCP grant and runs the chat agent. That backend doesn't exist yet. The first slice of the app needs no agent: an inbox, an item view and the action buttons, all over the existing MCP tools.

Three facts about the MCP server shape where the grant can live:

- It rotates refresh tokens. It treats a rotated-out token coming back as theft: it revokes the grant and deletes the owner's GitHub sign-in (ADR-0021 §3, amended 2026-12-03), which cuts off Claude's connector too. A client that retries a refresh after a lost answer, or lets two requests refresh at once, would trigger that.
- It keeps one live grant per client.
- A browser `Origin` on `/mcp` is refused unless allowlisted, and `/mcp` sends no CORS headers.

## Decision

1. **A Worker at `app.globalhost.ai` (`packages/app`) serves the PWA and proxies the MCP tools.** The browser talks only to its own origin (`connect-src 'self'`). The Worker calls the MCP Worker through a service binding. The browser never sees an MCP or GitHub token.

2. **The app is a pre-registered OAuth client, `ghost-app`,** added to `MCP_CLIENTS` the way ADR-0021 §2 provides. Its only redirect URI is `https://app.globalhost.ai/oauth/callback`. Connecting uses the MCP server's own GitHub sign-in and consent passkey, on `mcp.globalhost.ai`. The app's side uses PKCE (S256), a single-use state bound to a `__Host-` cookie in the browser that started it, the RFC 9207 `iss` check, and the resource indicator `https://mcp.globalhost.ai/mcp`. Its entry carries `max_grant_s: 28800`, a new optional per-client field: the MCP server ends the grant 8 hours after the code exchange, whatever its refreshes, and issues no access or refresh token that runs past that. Clients without the field (Claude's connector) keep the 7-day rolling refresh.

3. **Until the G.Host backend exists, one Durable Object in the app Worker holds the grant.** This replaces ADR-0024 §4's Secret Manager and KMS for the shell only.
   - The tokens are sealed with AES-256-GCM under the Worker secret `GRANT_ENC_KEY`, as the MCP Worker seals the GitHub tokens.
   - **Refresh discipline:**
     - token acquisition is serialized;
     - the grant is marked in flight before a refresh goes out, and only a definite answer clears the mark;
     - a lost or unreadable answer, or a mark found after an eviction, drops the grant: the owner reconnects rather than the app presenting the token again;
     - a 401 from `/mcp` drops the grant without refreshing;
     - the MCP server's own `slow_down` (sent before it reads the token) is the one retryable answer.
   - **Lifetime:** the grant ends 8 hours after the consent, as ADR-0024 §4 first said. ADR-0024's 2026-12-03 note drops that cap for the G.Host backend, since the MCP server now renews the owner's GitHub token itself; the shell keeps it on purpose, because its grant sits in a Worker that only Access guards. Both sides enforce it: the app drops the grant at 8 hours from just before its code exchange, and the MCP server refuses any refresh at or past 8 hours from that exchange (`max_grant_s`, item 2). A grant the app drops early (a lost answer, a disconnect) isn't revoked at the server, which has no revocation endpoint for one client; it is left unused there and lapses at its 8-hour cap, so it can't keep the owner's GitHub sign-in alive past that. *(Amended 2026-12-03: the MCP server now has an RFC 7009 `/revoke` for a public client's own grant, and Disconnect calls it, best-effort, after forgetting the grant locally. A grant dropped for a lost answer still just lapses at the cap.)*
   - **Migration:** when the backend is built, it takes over the client ID and this Durable Object goes. The browser-facing API stays.

4. **Cloudflare Access is the session.**
   - Pulumi creates an `app.<zone>` Access application for the owner only, behind the flag `ghostApp` (default `off`). It has its own AUD, so a preview host's JWT, which travels next to untrusted code, can't be replayed here. It has no service token and no bypass.
   - The Worker checks the JWT again on every path, static files included (`run_worker_first`): RS256 under the team's keys, issuer, this AUD and an owner email (a Worker secret, since the email stays out of the repo).
   - Writes also need the app's own `Origin` and `Sec-Fetch-Site: same-origin`, as ADR-0024 §3 asks of the backend. The app has no session cookie of its own.

5. **Untrusted text is data on screen too.** Every response carries these headers:
   - **CSP:** `default-src 'none'`, scripts, styles and images from `'self'` only, no frames either way, `form-action` and `base-uri` `'none'`;
   - **Trusted Types:** `require-trusted-types-for 'script'`, with one policy, `ghost-sw`, which allows only `/sw.js` for the service worker registration;
   - **`Permissions-Policy`:** WebAuthn is off (`publickey-credentials-get=()`, `-create=()`).

   No third-party scripts, fonts or images; the icons are the `docs/brand` files.

   Tool text is parsed into trusted runs and `<untrusted>` blocks exactly as `packages/sanitize` writes them. A block is shown as plain text in a box marked "Not written by you", and nothing in it becomes a link or button. An unterminated or malformed fence makes the rest untrusted. Only the server's own text gets links, to GitHub and `*.globalhost.ai` over https.

6. **Approvals happen on `ship.globalhost.ai`, opened from the app.**
   - `ship` and `share_preview` return a link. The app accepts it only if:
     - it comes from the trusted text;
     - it is exactly the ship page's origin, with path `/` or `/share/` and a `v=1` fragment;
     - it is the only such link in the answer.
   - The sheet shows the server's text, then opens the link as a new top-level page. In the installed iOS app that is an in-app browser sheet.
   - The app never runs a passkey ceremony itself:
     - WebAuthn is off on its origin;
     - the ship page refuses a cross-origin frame;
     - the passkey's RP ID is `ship.globalhost.ai`.

   ADR-0024 §5's related-origins passkey stays unbuilt. A later ADR decides whether the app gets one.

7. **The service worker caches the shell only.** `/api` and `/oauth` responses are never cached, so no factory text stays on the device. Push notifications (ADR-0031) use the hooks this left, so the app stays the owner's one installable app (owner, 2026-12-03):
   - the `push` and `notificationclick` listeners are in `packages/app/src/sw/sw.ts`, the one service worker, at scope `/`; a click opens only a `github.com` link or the app;
   - the subscribe screen is a route of the shell, `#/notifications`, under the same CSP (not a separate page under `/notifications/`);
   - its endpoints are `/api/push/key`, `/api/push/subscribe` and `/api/push/unsubscribe`. The Worker relays them to the MCP Worker's `/push/*` with this grant's access token, the same channel as `/api/tool`; the MCP Worker keeps the VAPID key and the devices and sends the notifications. The subscribe and unsubscribe POSTs need the app's own origin, and the Worker refuses a malformed subscription before relaying it.

8. **Deployment follows the MCP Worker.** The owner deploys the Worker with Wrangler (`packages/app/wrangler.jsonc`), which handles its Durable Object migration and static assets. Pulumi manages the Access application. Nothing is applied or deployed by this change.

## Consequences

- **New identities**, in ARCHITECTURE §5.1:
  - the `ghost-app` grant;
  - the app Worker's secrets (`GRANT_ENC_KEY`, `OWNER_EMAILS`);
  - the `app.<zone>` Access application.
- **Connections:** the owner reconnects every 8 hours, and after any lost refresh answer, with one consent passkey (plus GitHub sign-in if the MCP server needs one). Connecting from a second device replaces the first device's grant, since there's one per client.
- **Exposure while the shell is the client:** taking over the app Worker or its Durable Object (its storage plus `GRANT_ENC_KEY`) gets an MCP grant that lasts at most until 8 hours after the owner connected: the MCP server refuses refreshes past that, whoever presents them. That allows the MCP tools, never a ship or share without the ship passkey. The Cloudflare account already reaches the MCP Worker's own state, which is worth more.
- **MCP server change:** the optional `max_grant_s` field in `MCP_CLIENTS` (item 2). It only shortens a client's grant; ADR-0021's other rules are unchanged. ADR-0031 adds a second optional field, `push_devices`, set only for `ghost-app`, so this grant (and no other client's) can register the owner's push devices.
- **Cost:** $0 at this volume (Workers, one Durable Object, static assets).
- **Owner setup:**
  - `ghostApp: on`;
  - the AUD into `wrangler.jsonc`;
  - deploying the MCP Worker with the new client;
  - two `wrangler secret put` commands;
  - `wrangler deploy` (`packages/app/README.md`).
- **Still open:**
  - ~~the PNG icons BRAND.md names (192, 512, maskable, apple-touch 180) need a rasterizer the repo doesn't have, so the manifest lists the SVG icon only. Check installability on iOS when deploying;~~ Done by the 2026-12-03 amendment below;
  - whether Access lets the browser fetch the manifest and icons for installation, with `crossorigin="use-credentials"`, needs a live check.

## Amendment (2026-12-03): structured screens, `fix_review` and `discard`, PNG icons

The owner, on the first version: no way to add `factory:fix-review`, too much text on a PR, not intuitive, the favicon wrong.

1. **The app's tools** (§1, the Worker's allowlist): `inbox`, `item`, `status`, `plan`, `build`, `steer`, `fix_review`, `discard`, `ship`, `share_preview`, `revoke_share`. `fix_review` is a new MCP write tool (ADR-0021's write rules, ADR-0027 §3): it adds `factory:fix-review` to an open factory PR whose newest factory review is of its current head and asks for changes or escalates, and refuses anything else (a pass, a PR already labelled), and anything while paused, before spending the write budget. `inbox`'s structured extras share one budget of 15 GitHub calls per call, never more than the reader's per-call cap leaves, and degrade to "not checked". `discard` was already an MCP tool; the app now offers it on factory items. Every write still asks first in a sheet. `file_idea`, `products`, `new_product` and `start_product` stay out.
2. **Structured data, not parsed prose.** `inbox` and `item` take `structured: true` and return MCP `structuredContent` next to their unchanged text (packages/mcp README, "Structured output"). Each free-text field is `{ text, trusted, by }`, trusted only when the owner wrote it. The browser checks the whole copy field by field (`src/client/model.ts`) and falls back to the text if anything is off; a field counts as the owner's only for exactly `trusted: true, by: "owner"`.
3. **How untrusted text looks** (amends §5's "box marked Not written by you" for these screens). It is still plain text, never a link, button label, attribute or markup, and still visibly apart from the owner's text and the app's own: inline (titles) it follows a small dashed "bot" or "not you" tag; as a block (bodies, comments, the plan, the review) it sits behind a dashed rule under "Written by the factory's bot, not you" or "Not written by you". Markdown punctuation (`**`, backticks, leading `#`) is dropped from blocks for reading, text to text. The tool-text renderer and its box remain for results, sheets and the fallback.
4. **Screens.** Inbox: Needs you (a question, a plan to approve, an escalated review, owner approval, a failed run, changes asked, ready to ship), In progress, Done this week (factory PRs closed in the last 7 days), each item one row with one status chip. Item: a summary (state, review of the head, checks, preview, spend), the next step as the primary button (fix the review, ship, approve the plan, answer), the other actions as secondary buttons, and the plan, review, description, comments and details folded. `#/actions/…` opens the item. `#/notifications` is now Settings: the connection and notifications.
5. **Icons.** The build renders the PNGs BRAND.md names (192, 512, maskable 512, apple-touch 180) and 32 px favicons from `docs/brand` with `@resvg/resvg-wasm` (a pinned dev dependency: WebAssembly, no install script, build time only). The manifest lists them; `index.html` names the apple-touch PNG (iOS ignores an SVG one), per-scheme `theme-color`, and the header's mark as two plain SVGs (ink, paper) picked by CSS, so no image needs an inline `<style>` under the CSP.

Nothing here adds a runtime request, an origin or a sink: the CSP, Trusted Types and Permissions-Policy are unchanged.

## Amendment (2026-12-04): one state table, one row per piece of work, products

The owner, on the redesign: numu-know #57 (labels `factory:planned`, `factory:in-review`; its factory PR #58 open) showed under Needs you as "Approve plan" with "Approve plan and build", and #58 separately as "Review escalated". The left-border accent looked AI-generated. And there was no way to look at one product or project.

1. **The cause.** The publisher leaves `factory:planned` on an issue after the build, and `inbox` listed every `factory:planned` issue as a plan awaiting approval. Now an issue with an open factory PR (the bot's `factory/issue-<n>`, same repo) is past planning: `inbox` gives it no entry of its own, puts its other reasons on the PR's entry and its factory labels in the PR's `issueLabels`, and the text stops listing a plan as awaiting approval once the issue has its PR or is labelled `factory:build`, `factory:building` or `factory:in-review`. `item` names an issue's open factory PR (`factoryPr`) and a factory PR's issue labels (`pr.issueLabels`).
2. **One state table** (`STATE_RULES` in `src/client/model.ts`): from an item's factory labels (its issue's too, for a factory PR), its review of the head, draft and state, to its group, status and primary action. The inbox rows and the item view both read it, and a test covers each label and review combination. The app also folds an issue into its PR's row itself, so an older server's answer shows right. An issue whose PR is open opens with "Open pull request #n" and no actions of its own; a factory PR links back to its issue. A failed run offers "Build again" (the `build` tool, with its usual guards) when the issue has an approved plan, else "Ask for a plan"; so does an issue still labelled in review whose factory PR the item lookup found closed. A failed lookup offers neither.
3. **Products.** `products` joins the app's tools, with `structured: true` (repo, product, factory.yaml `project`, known profiles). The inbox has a product switcher: All, each multi-repo project (its repos together) and each product outside one, with how many items need the owner in each. Picking one filters the same inbox answer; no extra call. The last pick is kept in `localStorage` on the device (a scope id, read back only if it's still offered). The switcher's names are slugs the server and the app both check, set as text.
4. **Look.** No side stripes, no status pills: a status is words in its tone's color, and Needs you is set apart by its heading's size. Untrusted blocks sit on a faint ground under their "not you" line instead of behind a dashed rule (amends the 2026-12-03 amendment §3; the inline dashed "bot"/"not you" tag stays). BRAND.md has the owner's "Avoid" list.

Nothing here adds a runtime request beyond the `products` call, an origin or a sink: the CSP, Trusted Types and Permissions-Policy are unchanged.

## Amendment (2026-12-04): markdown in text blocks, untrusted ones included; the ship gate isn't CI; fold spacing

The owner, on a factory PR's review: the "Review" block showed raw markdown (a pipe table, list markers, a ```` ```text ```` fence as a literal "text" line). Until now untrusted blocks got none, and trusted ones only had `**`, backticks and `#` dropped.

1. **Every text block renders one restricted markdown subset** (`src/client/markdown.ts`), untrusted ones included, in the item view's blocks and the tool-text renderer's "Not written by you" box (amends §5's "plain text" and the 2026-12-03 amendment §3's dropped punctuation). The subset: paragraphs; headings, shown as a bold line at body size (never a heading element); `-`/`*`/`+` and numbered lists, nested at most 4 deep; `**bold**` and `` `code` ``; fenced code blocks, the language tag dropped and the contents plain preformatted text; GFM pipe tables, at most 20 columns and 200 rows (a note says how many rows were left out), short rows padded and extra cells dropped, the table scrolling sideways inside the box on a phone. Nothing else: no links or autolinks (a URL, `javascript:` or `data:` stays text), no images, no raw HTML (shown as text), no reference definitions, no attribute from the text (an ordered list's numeric `start` is the only attribute, digits only).
2. **Why this is safe for untrusted text.** The subset is presentation only. Its elements (`p`, `strong`, `code`, `pre`, `ul`, `ol`, `li`, `table` and its parts, `div`) have no navigation, fetch or script sink: none takes a URL, none runs anything, and none is interactive, so there's nothing to tap. Every string goes in with `createElement` and text nodes; no HTML parser or string sink is used, and the CSP and Trusted Types are unchanged, so a mistake would be refused rather than run. What's left is spoofing, and the box contains it: the block stays inside its labelled ground under "Written by the factory's bot, not you" or "Not written by you", headings can't reach page-heading size, and the CSS gives nothing in it a button's look or a status color. The parser walks lines once and scans each line left to right with `indexOf`, with no backtracking regex, and stops making elements past a budget (the rest shows as plain text), so hostile input can't stall or swell the page; the tests include 200 KB pathological inputs.
3. **The factory's ship gate isn't CI.** `item` leaves the merge App's own `globalhost/merge-policy` and `globalhost/merge-decision` runs out of its CI counts and "not passing" names, and reports the gate as `ci.gate`, read from the newest merge-App run only (so an old success can't hide a newer failure): `waiting` (no ship yet, including a stale run from before one), `in-progress` (running, "Not yet" with the ship label on, "Updating the branch"), `refused` ("Refused" or "Merge failed", with the run's title and summary as the bot's text in `ci.gateReason`, so the owner sees why), `passed`, or null. A run of those names from any other app still counts as a check, since anyone with `checks: write` can post one. The app shows it in the summary's Ship row ("Waiting for your ship", "Shipping", "Ship refused" with the reason in a bot box below), not as a failing check. `ship` reads the checks itself, as before.
4. **Spacing and guest shares.** Every folded section's body sits in one inset wrapper with its header row's padding, so lists and key/value rows no longer hang outside the card. Guest shares are one line per guest (email; until a local date; live or why it won't open; hosts), with the count beside the heading, parsed from `item`'s owner-only share lines; "End shares…" isn't offered when the server says there are none.

Nothing here adds a runtime request, an origin or a sink: the CSP, Trusted Types and Permissions-Policy are unchanged.

## Amendment (2026-12-04): chat home, Chats history, attachments, Ghost

The owner, on the app: open in Chat; reach the Inbox and Settings from the header as bottom sheets; keep past conversations; attach files and screenshots like any modern assistant; drop the cost line from the chat; rename the app Ghost; no blue or purple (docs/BRAND.md).

1. **Chat is the home screen.** The Inbox (an item opens inside it, with its actions), Chats and Settings are bottom sheets on a modal `<dialog>` (`src/client/sheet.ts`): swipe down, a backdrop tap, Esc or Done dismisses them; focus stays inside while open and returns to the header after. The header shows how many things need the owner (the inbox's All count), read on start, when the app comes back to the front (at most once a minute) and when a push arrives (the service worker posts `{ type: "ghost-push" }` to open windows, nothing from the push itself). Routes still name what's open (`#/inbox`, `#/item/…`, `#/chats`, `#/notifications`), so notifications and old links land right; anything else is the chat. The chat's cost line is gone; Settings has a "Usage: coming soon" row.
2. **Conversations are kept by the backend** (ADR-0024's `globalhost-ghost`): `GET /api/ghost/conversations`, `GET` and `DELETE /api/ghost/conversations/:id`, and `POST /api/ghost/chat` with any saved `conversation`. A saved conversation renders through the same text-only paths as a live one. Its cards are history: a pending action doesn't survive in the backend, so a saved confirmation shows its action and arguments with its stored outcome (Confirmed, Cancelled, or "Expired") and no buttons, except the one the chat is still waiting on (the last card, stored "pending"), which is offered live; if the backend no longer holds its action, answering it turns it to Expired, and a saved ship result never becomes a ship-page button. When the backend adds a `warning` to a confirmation (the conversation carries attachments and the write posts to a public repo), the card shows it on its own above the arguments, live or saved. Deleting the conversation a reply is running in is refused (409) and the screen says so. Stop only stops reading the reply: the backend has no interrupt route, so the turn finishes there (its own deadline still applies) and a message sent meanwhile may be answered "busy". If that turn ended asking for a confirmation, the next send is answered `awaiting_confirmation`: the screen reads the saved conversation and shows that card live, with "Start a new chat" as the way out.
3. **Attachments.** PNG, JPEG, WebP and GIF up to 5 MB, PDF up to 10 MB, plain text, Markdown, CSV and JSON up to 1 MB, at most 5 per message, checked in the browser first (`src/client/attachments.ts`) and again by the Worker and the backend. Never SVG or HTML. Each uploads at once (`POST /api/ghost/attachments`, the raw file, its `Content-Type`, and `X-Filename` URI-encoded), with progress, retry and removal; the message carries their ids, and files sent with no text carry a short default line (the backend needs some text). The Worker forwards an upload only with a declared length, up to 10 MB counted as it streams, and passes an attachment's bytes back only as an accepted type, with its disposition and a sandboxing CSP. PDFs whose pages can't be counted, or with more than 30, are refused by the backend, and the composer says which.
4. **CSP: `img-src 'self' blob:`.** The one change to §5's policy. The composer previews the owner's own picked, pasted or dropped images with `URL.createObjectURL`, and a message just sent keeps showing them; those `blob:` URLs are revoked when the image is removed or the conversation is cleared. `blob:` is allowed for images only: scripts, styles, connections, frames and workers stay `'self'` or none, so a `blob:` URL can't run anything, and `data:` stays refused everywhere. Saved conversations show images from `/api/ghost/attachments/:id` (`'self'`). Trusted Types and the one `ghost-sw` policy are unchanged; files are never read into the page as markup, and names are set as text.
5. **Ghost.** The manifest name, title, header and every sentence say Ghost; the domain stays `app.globalhost.ai`. The palette is linen and pine (docs/BRAND.md); the icons are re-rendered from the recolored `docs/brand` SVGs.

## Amendment (2026-12-11): design tidy against docs/BRAND.md

A design audit of the app against BRAND.md's "Avoid" list. Each change is the smallest that fixes it; behavior is unchanged.

1. **No suggested prompts.** The empty chat no longer offers canned prompt chips (amends ADR-0024's 2026-12-04 note that they only fill the composer); the greeting and its note stay.
2. **Inbox rows drop the "bot" tag** (amends the 2026-12-03 amendment §3 for rows only). Nearly every row is a factory PR, so the tag was on every row and said nothing. The bot's titles are still untrusted and plain text, but on a row they're barely distinguishable from the owner's own (the untrusted tone is a slight mix toward muted), so rows are effectively unmarked; a row only opens the item, which says "bot"; "not you" still marks anyone else's, and the item screen's title and every block keep their markers.
3. **No card around text.** Panels (connection, notifications, problems) and empty-group notes sit on the sheet under their heading; grouped lists, the summary and the folds keep their surface. Loading is one muted "Loading…" line instead of a shimmering skeleton.
4. **Palette only.** The confirm card's warning is plain text with its "Heads up." in warn (no warn tint). `--danger`, `--done` and `--calm-bg` are gone: warn, accent text and sunk take their places. Share hosts are muted text, never `faint`.

## Amendment (2026-12-11): the current project

The owner wants the app to work on one product at a time: a header picker (`≡ numu-know ▾`), and an empty chat that says where that product stands.

1. **The header title picks it.** Tapping it opens a sheet of the inbox's own scopes (§3 of the 2026-12-04 amendment: All products, each multi-repo project with its repos named under it, each product, and repos only the inbox has seen), each with how many things need the owner as a plain number. The pick is the inbox switcher's: one choice, kept per device under `ghost.scope`, read back only while it's still offered. "All products" is the default. Picking from the header starts a new chat on that project's home (the chat showing stays in Chats); picking in the inbox's switcher only changes the pick. The header's inbox count stays the all-products count.
2. **The inbox opens on it**, with All first in its switcher, one tap away. With "All products" picked it's cross-project, as before.
3. **The empty chat shows its situation**, from the `inbox` and `products` answers the app already reads (`products` at most every 10 minutes; no model call, no Ghost turn): the name, how many things need the owner and how many are in progress, and the week's last merge with its date (with its product under "All products", whose line also says across how many products things need the owner). No button: the composer below says "Message Ghost about <project>". A live URL isn't shown: `products` carries none yet. Before the inbox comes, or if it fails, the name and a plain line.
4. **A new conversation is tied to it.** The app sends `project: { label, repos }` beside the message, only on a conversation's first message; the owner's text is sent exactly as typed. The backend (`globalhost-ghost`, amends ADR-0024's chat input) keeps only configured repos, stores the project with the transcript and in the conversation list, and tells each session once, in its own block written by the backend and labelled as the app's setting that authorizes nothing: which repos "this project" means, and that `file_idea` goes to its repo (for a multi-repo project, the one the idea is about, or ask) when the owner names none. It never counts as the owner naming a repo (the attachment rule). Continuing a conversation can't move it to another project. "All products" ties nothing.
5. **Chats filter by it.** With a project picked, Chats lists that project's conversations (a briefing's conversation counts under its item's repo), with "Show all" to list every one; listing all, each row names its project. Conversations from before this have no project and show only under all.
6. **Not here:** "New product…" and "Bring in a repo…" in the picker wait for ADR-0023 (proposed, not built).

Nothing here adds an origin, a sink or a paid call: the CSP, Trusted Types and Permissions-Policy are unchanged. The backend change needs a new `globalhost-ghost` image, deployed before the app Worker (an older backend refuses the new `project` field). Rolling the backend back past that image costs the Chats list (the older strict index reader treats an index with `project` entries as corrupt and starts over) and the opening of conversations saved with a project; the transcripts stay in the bucket until their 90 days. The project's name is the app's, checked only as a plain name (letters, digits, `.`, `_`, `-`) and used only to list chats; the model is told only the configured repos (at most 20, as many as `products` lists).

## Amendment (2026-12-11): deep links, tool groups, parallel reads

The owner: a chat should have its own URL; a long run of tool calls is noise; Ghost "stopped working" mid-search; reads are slow one by one; after filing an idea, offer to plan it.

1. **`#/chat/<id>`.** A conversation's route names it. The id must be the backend's exact shape (24 base64url characters, `routes.ts`); any other fragment is the plain chat and nothing is fetched. The URL follows the conversation on screen: a new chat's entry is replaced once it gets its id; opening another conversation (Chats, back, forward, a link) or starting a new chat adds an entry, so back and forward move between chats. Sheets still replace their entry, and dismissing one returns to `#/chat/<id>`; opening a chat from Chats first turns the sheet's entry back into the chat behind it. A link to a conversation the backend doesn't have shows "Chat not found" and Start a new chat. Reading it is the same authenticated `GET /api/ghost/conversations/:id` as before; nothing new is reachable without Access. While Ghost answers, a link doesn't switch chats (the URL goes back).
2. **Tool groups.** Consecutive tool calls (nothing of Ghost's or the owner's between) collapse to one line, by kind in the order first seen: "Read 6 files · searched code 3×", or "Ran 15 tools" past three kinds. Failures are counted on that line ("· 1 failed", in warn) and the group opens to the existing per-call lines, each opening to its result; a failed call's box is labelled "Why … didn't run or failed" and holds the reason. Saved conversations group the same way. No new sink: every line is text.
3. **Why read_file "refused or failed".** The turn had used its 12 tool calls (3 searches, 3 listings, 6 reads); the 13th was refused by the backend's per-turn cap before reaching the MCP server, so only the MCP calls were logged, and the model, told only to answer, ended the turn without a word. Now the cap is 20 (amends ADR-0024 §8), the model is told the limit and to answer from what it read and say what it didn't check, every refused call is logged at info with a reason code (`tool_cap`, `bad_args`, `briefing`, `one_write`, `unknown_repo`, …; never the text), and a turn that hit the cap ends with a notice: "Ask it to go on".
4. **Parallel reads.** Managed Agents delivers a step's tool calls as separate `agent.custom_tool_use` events, then one idle `requires_action` naming their ids; each result goes back by its `custom_tool_use_id`. The backend now runs a step's read-only calls (the MCP reads and `memory_read`) together, at most 4 at once, and sends their results, to the app and the session, in the order asked. Local tools, then writes, follow one at a time after every read has been noted, so the taint rule sees all of them; still one write per step, behind Confirm. The ghost role's prompt asks for independent reads together.
5. **Plan it.** Under a `file_idea` the owner confirmed and the factory answered "Opened issue owner/repo#n", the live chat shows "Plan it" and "Open issue". Plan it runs the item screen's own `plan` action: its confirm sheet, then the app's MCP call; nothing plans on Ghost's say-so. Open issue opens the issue's Details sheet. The repo and number are checked against the MCP server's patterns; saved conversations don't show the buttons.

Nothing here adds an origin, a sink or a paid resource: the CSP, Trusted Types and Permissions-Policy are unchanged. The backend part needs a new `globalhost-ghost` image (its prompt change makes a new agent version); the app part works with the old one.
