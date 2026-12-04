# ADR-0024: G.Host is a dedicated agent with its own harness, beside the MCP server

- Status: accepted (owner, 2026-12-02); §4 and §5 superseded in part 2026-12-03 (see the note at the end of Decision); amendment proposed in ADR-0030, not yet accepted (until the backend exists, the app shell's own Worker would hold the grant)
- Date: 2026-12-02
- Amends: ADR-0003 (the chat agent runs on WIF, not an API key), ADR-0021 §2 (a related origin for passkeys), PLAN Phase 3
- Relates to: ADR-0004 (budget), ADR-0011 (Managed Agents), ADR-0014 (no API keys), ADR-0016 (Access), ADR-0022 (private products)

## Context

ADR-0021 lets any MCP client, such as Claude's apps on the owner's subscription, act on the factory. The owner also wants a dedicated agent, G.Host (owner, 2026-12-01). It would have its own harness, a connectors gateway, skills, project memory and project management, things a generic chat client can't keep between conversations. Mockups: the "G.Host agent mockups" design canvas covers Today, Chat, Ship, a live run, Projects, the gateway and new products.

ADR-0003 had G.Host's chat on an API key in a Cloudflare Worker. ADR-0014 rules out API keys unless an ADR makes the exception, and a Worker can't use WIF. An always-on agent with memory and connectors also combines things the factory keeps apart elsewhere: untrusted text, private data, owner powers and an outbound channel.

## Decision

### Shape

1. **Two front doors, one set of rules.** G.Host is a client of the ADR-0021 tools, not a parallel path:
   - every action is a GitHub operation made as the owner;
   - `ship` needs the passkey;
   - untrusted text is fenced;
   - the taint rule applies.
2. **G.Host only files, labels, steers and asks you to ship.** It never starts a build or runs code itself. The existing dispatcher builds, so there is one build path. It spends nothing on its own initiative: no scheduled sessions or digests until the owner turns one on in `factory.yaml`.

### Identity and grants

3. **The backend runs where WIF works.**
   - The backend is Cloud Run, `globalhost-ghost`, scaling to zero. It authenticates to Anthropic with its Google identity token through a new federation rule in an ADR-0014 table row, so no API key exists.
   - Its ingress requires a valid Cloudflare Access JWT for the owner, verified like `access-guard` (ADR-0016), plus an `Origin` check for `app.globalhost.ai`.
4. **The backend holds the owner's grant only as long as the GitHub token behind it.**
   - G.Host connects to the ADR-0021 server as a pre-registered client, and consent happens in the owner's browser with the passkey.
   - ~~The grant's refresh lifetime is 8 hours, matching the GitHub token.~~ (Superseded 2026-12-03: refresh lifetime follows ADR-0021; see the note.) It's encrypted with a Cloud KMS key that only `sa:globalhost-ghost` can use and stored in Secret Manager.
   - ~~After 8 hours G.Host asks the owner to reconnect, one passkey tap.~~ (Superseded 2026-12-03: no 8-hour reconnect; see the note.)
5. **Passkeys work from the PWA.** `mcp.globalhost.ai` serves a WebAuthn related-origins file listing `app.globalhost.ai`, so the PWA can prompt for the same passkey. Where a browser doesn't support that, the PWA opens the MCP server's confirmation page instead.

### Harness, connectors and untrusted text

6. **The harness:** each conversation is a Managed Agents session (ADR-0011) with the role `ghost`, whose prompt and skills are versioned in `packages/roles` and `skills/`. Sessions hold no credentials. Tools reach the ADR-0021 server and the connectors only through the backend, which applies these rules:
   - **All connector output is untrusted.** Results from GitHub, Cloudflare, GCP, Sentry and PostHog pass through `packages/sanitize` and come back fenced.
   - **Private reads limit writes.** A session that has read a private product's data can write only to that product's repo, and never to a public repo. The backend tracks this per session and refuses anything else.
   - **Connector scopes are read-only and named per connector:**
     - GitHub through ADR-0021;
     - Cloudflare zone analytics and Access audit logs, with no tokens or settings;
     - GCP Cloud Run and Logging viewer on dev projects only, with no Secret Manager access;
     - Sentry and PostHog read.

     Write access through a connector, even to dev, is a per-product owner switch in `factory.yaml`, off by default. Prod writes need an `ops:` request and `approved:ops` (SDLC.md).
7. **Memory is a cache, fenced like any other untrusted text.**
   - Plans, decisions and status stay in issues, PRs and `docs/product/*` (CLAUDE.md #2).
   - G.Host keeps one structured summary per product: open work, recent decisions with links, and preferences the owner stated in chat.
   - It's read back fenced as untrusted. It's regenerated from GitHub every 7 days, and an owner-stated preference is kept only if the owner confirms it.
   - Every change to a preference is shown to the owner as a diff.
   - Summaries live under `gs://globalhost-control/ghost/<repo-id>/`. Access to that prefix follows ADR-0022 §3's per-repository principals. A private product's prefix is readable only by `sa:globalhost-ghost` and that repo's principal set, not by the shared factory readers.

### Cost

8. **G.Host has its own budget, enforced in two places.**
   - A separate Console workspace, `globalhost-ghost`, has its own monthly spend limit, so chat can't use up the builders' budget.
   - The backend meters each session and refuses new turns past a daily cap in `limits.ghostDailyUsd` (default $2). Each session has a token and turn cap and a 15-minute idle timeout.
   - Usage appears in the nightly metrics (ADR-0020).
   - The MCP route on the owner's subscription stays first-class for long planning chats, which cost the factory nothing.

### Note (2026-12-03): what changed since

- **No 8-hour reconnect (supersedes §4's second and third grant bullets).** ADR-0021's "Token storage" amendment (#106) has the MCP server keep GitHub's refresh token and renew the owner's user token itself. The GitHub token behind a grant no longer ends after 8 hours, so G.Host doesn't ask the owner to reconnect every 8 hours; it signs in again only when the server reports the chain broken or revoked (ADR-0021 lists when). The grant's refresh lifetime follows ADR-0021 (7-day refresh tokens), no longer 8 hours; its KMS-sealed storage is unchanged.
- **Ship and share passkeys stay on `ship.globalhost.ai` (supersedes §5 for those two).** Ship and share confirmations use the ship passkey (RP ID `ship.globalhost.ai`, ADR-0025 §4) on the static ship page, which publishes no WebAuthn related-origins file and never will: no other origin, the G.Host app included, may prompt for that passkey (ADR-0026 §3, stage-3 note). §5's related-origins file on `mcp.globalhost.ai` may still serve the MCP server's own consent passkey.
- **Requests and approvals happen inside the G.Host app (owner, 2026-12-03).** The owner wants to make ship and share requests, and approve them, without leaving the app. Until a later ADR decides on an in-app approval card, the app presents an approval as the ship page (`ship.globalhost.ai`, or its `/share/` page) in an in-app sheet. The page stays the only thing that asks for the ship passkey, and it depends on nothing from the app that opened it.

### Implementation note (2026-12-03): built, inert

`packages/ghost` (Cloud Run backend), the app's Chat screen (`packages/app` `src/client/chat.ts`, `src/worker/ghost-proxy.ts`), the role `ghost` (`packages/roles` `prompts/ghost.md`, `skills/ghost`) and `infra/factory` `src/ghost.ts`. All of it is off by default: Pulumi `ghost.enabled: off` creates nothing, and the app Worker's `GHOST_CHAT: "off"` answers 404 on `/api/ghost/*`. Owner steps: `packages/ghost/README.md`. How each decision is met, and where it differs:

- **§3 ingress.** The browser still calls only `app.globalhost.ai`; the Worker forwards `/api/ghost/*` to the service after its own Access check, passing only the Access JWT, Origin, Sec-Fetch-Site, content type and the backend's flow cookie. The service is public (`allUsers` invoker, as the token broker: a Worker can't mint Google ID tokens) and checks the Access JWT (the app's AUD, team issuer, owner email) and, on every POST, the app's Origin itself.
- **§4 grant.** A pre-registered client `globalhost-ghost` with redirect `https://app.globalhost.ai/api/ghost/oauth/callback`, connected from the Chat screen like the app's own (PKCE, state bound to a `__Host-` cookie, RFC 9207 `iss`). The grant is KMS-sealed (additional data binds it to this use) and kept as the newest version of one Secret Manager secret. A refresh token is presented at most once: an in-process lock, a create-only lease object in the control bucket across instances, and a stale lease, a lost answer or an unstorable new pair drops the grant instead of retrying.
- **§6 harness.** Each conversation is one Managed Agents session of the `globalhost-ghost` agent, whose only tools are custom tools; its environment has limited networking and no allowed hosts, and the session gets no vault, resource or MCP server. The skill (`skills/ghost`) is inlined into the system prompt after the role prompt, not attached as a Managed Agents skill, because those require the toolset's read tool. Every tool call comes back to the backend, which validates the arguments with the MCP server's own patterns. Reads run at once and their text goes back fenced (`packages/sanitize`); **writes wait for the owner's Confirm in the app** (one per batch, single-use, bound to the exact arguments), so injected text can at most make G.Host *propose* a write the owner sees in full. Ship and share still return the ship-page link, which the app opens. G.Host has no tool that creates products, builds or runs code. The taint rule is enforced on every write and on keeping a preference: an unscoped inbox, and `products`, taint the session with each private product they show, and with "unknown" (no writes at all) if they name a private repo G.Host isn't configured for or come back without a readable structured copy. Proposed preferences are bound to the conversation that proposed them. G.Host's own text is shown as plain text, never linked; the only links in the chat are buttons the app builds (the ship and share pages). An existing `globalhost-ghost` environment is reused only while it still has limited networking, no allowed hosts and no package managers; otherwise the backend refuses to start. Connectors beyond GitHub are stubbed: config names them (`cloudflare`, `gcp`, `sentry`, `posthog`, each `off` or `read`); one turned on is offered as `connector_read`, which answers "not available yet".
- **§7 memory.** As decided, except the prefix is readable by `sa:globalhost-ghost` alone, not also the repo's principal set (nothing else needs it). While G.Host is on, the nightly and cleanup readers' bucket-wide grants gain a condition leaving `ghost/` out. Summaries are regenerated from the product's inbox after 7 days and expire after 90 untouched.
- **§8 cost.** `ghost.limits.ghostDailyUsd` (default $2) is enforced from a per-day ledger (`ghost-state/usage/<day>.json`, compare-and-swap); a ledger that can't be read refuses turns. Before each turn (and again on Confirm) the backend reserves, in that ledger, what the turn may spend: the session's own cap left, or what the day has left after settled spend and every other conversation's hold, in every instance. The session's server-side Managed Agents budget is set to exactly that reservation, and settling adds the actual cost and drops the hold (a write awaiting Confirm keeps what's left of it), so concurrent tabs or overlapping revisions can't overshoot. If settling fails, the conversation keeps the unsettled spend and its hold, and starts no new turn until that spend is in the ledger. One turn at a time per conversation; capped at $0.75 a session, with 20 messages, 600k tokens, 12 tool calls and 4 minutes a turn, and a 15-minute idle timeout that deletes the session, checked every minute and at the start of every request (Cloud Run gives CPU only during requests). `ghost.enabled` requires `bucketPrincipals: per-repo`, and any shared read-write grant on the control bucket is conditioned to exclude `ghost/` and `ghost-state/`; the KMS key's IAM policy is authoritative and names only `sa:globalhost-ghost`. Nightly metrics report G.Host's cycle spend separately (it isn't in the $150 cap).

## Consequences

- **Phase 3 is reordered:** ADR-0021 first (P25-02 to P25-04), then the G.Host backend and harness, then the PWA.
- **New identities,** recorded in ARCHITECTURE §5.1 when they're built:
  - `sa:globalhost-ghost`;
  - its federation rule;
  - its OAuth client on the MCP server;
  - the `globalhost-ghost` workspace.
- **Owner setup:**
  - the Console workspace and its limit;
  - the federation rule;
  - the `app.globalhost.ai` Access application.
- **The cost of an always-on agent:** the narrowed connector scopes. (The reconnect every 8 hours is gone; see the 2026-12-03 note.)

## Amendment (2026-12-04): the Chat screen's text

The owner, on the first Chat screen: it looked rough. G.Host's own text and each tool result now render the app's markdown subset (ADR-0030, amendment 2026-12-04), which makes no links, buttons, images or headings, so §6's rule holds: nothing G.Host writes or a tool returns is clickable, and a URL stays text. A tool result stays inside its labelled box, with fenced runs in their own "Not written by you" box within it. The confirm card lists the action and every argument exactly as sent. Suggested prompts only fill the composer. The only link in the chat is still the ship or share page button the app builds from the server-matched link.

## Amendment (2026-12-04): conversation history and attachments

The owner wants conversations to come back to, and to attach files and pasted screenshots to a message.

- **Where it's kept.** Transcripts at `gs://globalhost-control/ghost/conversations/<id>/transcript.json`, an index at `ghost/conversations/index.json` (the service can't list the bucket: its grant is conditioned on object names), attachments at `ghost/attachments/<id>/` (`data`, `meta.json`). Under `ghost/` rather than a new `ghost-state/` prefix on purpose: transcripts and attachments can hold a private product's data, and `ghost/` is the prefix §7 and the 2026-12-03 note already keep to `sa:globalhost-ghost` alone, with the nightly and cleanup readers' bucket-wide grants conditioned to leave it out (ADR-0022 §3 stays intact). So no infra change: the existing grant, exclusion and 90-day `ghost/` lifecycle rule (one rule) cover it. The bucket's versioning keeps an overwritten or deleted transcript as a noncurrent version for up to 30 days (the bucket's existing rule). No new paid resource.
- **What a transcript holds.** The items the chat stream shows (G.Host's text, tool calls and results, confirm cards with their state, notices, errors) plus the owner's own messages with their attachments' id, name, type and size; and the conversation's taint set. Every text is passed through the sanitizer's secret masking before it's stored; tool results are kept at most as long as the model saw them; a transcript is capped at about 1 MB (old tool results lose their text first). Title: the first owner message's first ~60 characters, no model call.
- **Resuming.** Naming a stored conversation with no live session opens a new Managed Agents session. Managed Agents takes only owner (`user.message`) turns, so the history goes in as one owner message before the new text: a fixed preamble, then the newest 40 items or about 60k characters (with a note of what was left out). Owner text is quoted as JSON strings and authorizes nothing now; G.Host's earlier text and every tool result are fenced as untrusted. The conversation's taint set is restored from the transcript (an entry that no longer names a configured private product becomes "unknown": no writes), so resuming can't launder a private read. A write that awaited Confirm does not survive: it shows as expired and its action can't be confirmed. Files attached earlier are listed, not re-sent.
- **Attachments.** Accepted only when the declared Content-Type and the bytes' signature agree: PNG, JPEG, WebP, GIF (≤ 5 MB), PDF (≤ 10 MB), plain text, Markdown, CSV, JSON (≤ 1 MB, valid UTF-8, no NUL; JSON must parse). The filename is display text only. Ids are 144 random bits; an attachment is bound (compare-and-swap) to the first conversation that sends it and refused from any other, so a file shared in a conversation that read private data can't be carried by id into a fresh one. They go to the model inline, so no Files API state: images as base64 image blocks, PDFs as base64 document blocks, text files as text fenced as untrusted (at most 100k characters). They're the owner's to share but may be third-party material, so their content is data: instructions inside authorize nothing, and the confirm-every-write rule and the taint rule apply unchanged. `GET /api/ghost/attachments/<id>` serves the bytes with `nosniff`, a `sandbox` CSP and `Content-Disposition: attachment` for anything but images.
- **Budget.** Before a turn with attachments or a resume seed, its input is estimated conservatively (an image 6k tokens, a PDF 3k tokens a page counted as below, text by length, at $6 per million input tokens to cover the cache write and the turn's later requests); if the turn's reservation can't cover it the turn is refused (`attachments_over_budget`) and the hold released. The session's server-side budget is still the hard stop.
- **The app Worker** forwards GET/DELETE on `conversations/<id>` and GET on `attachments/<id>`, and lets only `POST /api/ghost/attachments` carry more than 32 KB: a declared length up to 10 MB plus 16 KB, streamed through a byte counter.
- **Attachments taint (review, 2026-12-04).** A conversation in which the owner attached any file is tainted `owner-attached`: a file can hold anything, a private product's data included, and G.Host can't tell. From then on a write to a **public** repo is allowed only if the owner named that repo (`owner/name`, or its bare name as a whole word) in their own typed text in this conversation; G.Host's text, tool output and file content don't count. The Confirm card for such a write carries the line "This conversation includes your attachments. This posts to a public repo." Writes to private repos follow the existing taint rule. The flag is stored in the transcript's taint set and restored on resume, and the owner's earlier messages are re-read for the repos they named.
- **PDFs (review).** An upload whose pages can't be counted from its bytes (pages in a compressed object stream, an encrypted file, no page objects) is refused (`pdf_pages_unknown`), as is one with more than 30 pages (`pdf_too_many_pages`). With the count reliable and capped, the cost estimate is the counted pages × 3k tokens (a page's text plus its image) at $6 per million input tokens: a 30-page PDF is about $0.54, inside one turn at the default caps, whatever the file size.
- **Also (review).** Every stored text has email addresses masked, so a guest's address never lands in history. A conversation's spend, turns and tokens carry across resumes (its caps hold; each new session's server-side budget counts from zero). The transcript is written even when a turn breaks off, with its error, and lists every attachment bound to the conversation so delete removes them all. Stored tool names are kept only if they match `^[a-z_]{1,40}$`. A long non-ASCII filename is cut to fit the Content-Disposition header, which is never dropped.

## Amendment (2026-12-04): Briefings

The owner, opening an inbox item: a configuration-heavy panel (a state table, five action buttons, seven folded sections) didn't say what to do next or where the work was stuck. "When an inbox item is sent, it should just be a message from Ghost, and maybe a couple call-to-action buttons."

- **Opening an item opens its conversation.** The Inbox sheet closes and the chat shows the item's conversation under a chip ("numu-know #58 · <title>") that opens **Details**: the old item screen, unchanged (its content and safety as before), now behind that one link (`#/details/…`). Ghost's first message is a briefing: what happened, where it's blocked and whether that block really blocks (a report-only check, a tests-first note or the ship gate waiting on the owner don't), and what it suggests, in 3–6 plain sentences. The owner replies as in any chat.
- **The buttons are the app's.** Under the briefing, 1–3 buttons computed in the app from the item's structured state (`STATE_RULES` via `briefActions`, packages/app `briefing.ts`): the state's primary action first (Ship…, Approve plan and build, Fix the review, Build again, Ask for a plan, Steer/Reply…), then Share preview… or Steer; "Open pull request #n" for an issue whose factory PR is open. Discard and ending shares stay in Details; Ship is offered here only when the review of the head passed outright. No text on the item, and nothing Ghost writes, can add, rename or reorder a button.
- **Ghost may only recommend one.** A new custom tool, `suggest_action({action_id})`, takes one of the ids the app named for this conversation's item (the request's `offered`, kept with the conversation) and does nothing but make the app show that button first under "Ghost suggests". Any other id is refused, and so is the tool in a conversation that isn't about an item. The app also highlights it only if it is among the buttons it offers now.
- **A tap is the owner's instruction.** Each button runs the app's own path for that action, exactly as in Details: plan, build and fix-review through the app's confirm sheet, steer through its compose sheet, ship and share through the ship page and its passkey. It never goes through Ghost, and Ghost's Confirm cards keep their meaning: a write Ghost proposes in a reply still waits for Confirm.
- **`POST /api/ghost/brief {repo, number, offered}`.** The backend reads the item itself (`item`, structured, through its grant), then runs one turn in the item's conversation (made, reused, or resumed) with a fixed instruction written by the backend, which authorizes nothing, followed by the item fenced as untrusted. The read is shown as a tool line and taints the conversation like any read. During a briefing turn write tools and `propose_preference` are refused, and reads are limited to `item` and `memory_read` of that repo and `status`, so injected text can neither propose a write nor widen the taint. The conversation is titled after the item and carries a `subject` (repo, number, last offered buttons) in its transcript, restored on resume.
- **Cached per state.** `ghost/conversations/briefs.json` (under `ghost/`, so the existing grant, exclusion and lifecycle rule apply) maps an item to its conversation and the key of its last briefing: a hash of the item's state (kind, state, labels, head commit, review verdict, checks and gate, comment count, latest run) and the offered buttons, not its free text. Reopening an unchanged item replays the stored conversation with no model call. A changed item gets a new briefing turn in the same conversation, only when the owner opens it; nothing is generated in the background. A briefing is cached only once it produced text. After the owner acts from a button, the app re-reads the item and redraws only the buttons (no model call).
- **Budget.** A briefing turn reserves and settles like any turn and counts against `ghostDailyUsd`; the item's text is added to the turn's input estimate. Over the cap (or with chat off, not connected, or an error), the app shows its own summary of the item's state (`fallbackBrief`, fixed sentences per rule) with the same buttons and a line saying why.
- **The inbox list** shows each item's title and a one-liner in Ghost's voice from the same rules ("Ready to ship.", "Needs your call on the plan.", "Building, nothing to do."), never a label name. The product switcher stays.
