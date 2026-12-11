# @globalhost/ghost

G.Host's chat backend (ADR-0024): the Cloud Run service `globalhost-ghost`. The G.Host app's Chat screen talks to it
through the app Worker (`/api/ghost/*`). Each conversation is one Managed Agents session of the `ghost` role
(`packages/roles` `prompts/ghost.md`, with `skills/ghost` inlined into the system prompt). The session holds no credential: its only tools are custom
tools that come back here, and this service calls the ADR-0021 MCP tools with the owner's grant.

Built and tested, **off by default**. Nothing is created or deployed until the owner does the steps below.

## What it does, and what it won't

- **Reads** (`products`, `inbox`, `item`, `status`, the code reads, its own memory) run when the model asks. Their text goes back to the
  model fenced as untrusted (`packages/sanitize`), and to the owner as plain text. Reads the model asks for in one step
  run together, at most 4 at once, and their results go back in the order asked (ADR-0030 amendment 2026-12-11).
- **Tool-call cap:** 20 calls per owner message (`GHOST_TOOL_CALLS_PER_TURN`). A call past it isn't run: the model is told
  why and to answer from what it has, the log gets `tool` `refused` `reason=tool_cap`, and the turn ends with a notice
  ("Ask it to go on"). Every refused call is logged at info with a reason code (`bad_args`, `briefing`, `one_write`,
  `unknown_repo`, `tool_cap`, …), never its text.
- **Writes** (`file_idea`, `plan`, `build`, `steer`, `discard`, `fix_review`, `ship`, `share_preview`, `revoke_share`)
  wait for the owner's **Confirm** in the app, one at a time. Ship and share then open the ship page, where the ship
  passkey confirms them, as everywhere else.
- **Never:** create products, build, run code, merge or deploy. There is no tool for any of that.
- **Taint rule:** once a conversation has read a private product's data, it can write only to that product's repo.
- **Memory:** `gs://globalhost-control/ghost/<repo-id>/summary.json`, a cache rebuilt from GitHub. A preference is kept
  only when the owner taps Keep on the diff.
- **History:** each conversation's transcript (what you saw, secrets masked, plus which private products it read) is
  kept at `gs://globalhost-control/ghost/conversations/<id>/transcript.json` for 90 days after its last turn. Opening an
  old conversation and writing in it starts a new session seeded with its newest 40 items; its private reads still
  limit where it may write, and a write that was waiting for Confirm has expired.
- **Current project:** a new chat started in the app with a project picked carries it (`project: { label, repos }` on
  `POST /api/ghost/chat`, configured repos only). The backend tells each session once, in its own block marked as the
  app's setting (never mixed into your text): which repos "this project" means, and where `file_idea` goes when you
  don't name a repo. It authorizes nothing. The transcript and the conversation list keep it (a briefing's conversation
  is listed under its repo), so the app's Chats can filter by project.
- **Attachments:** images (PNG, JPEG, WebP, GIF, ≤ 5 MB), PDFs (≤ 10 MB and 30 pages, with a readable page count) and text, Markdown, CSV or JSON (≤ 1 MB), at
  most 5 per message, checked by their bytes as well as their type, kept under `ghost/attachments/` for 90 days and
  deleted with their conversation. An attachment belongs to the conversation it was first sent in. What's inside a file
  is data to G.Host: it never authorizes a write. After an attachment, G.Host writes to a public repo only if you named
  that repo yourself in this chat, and the Confirm card says so.
- **Budget:** `ghost.limits.ghostDailyUsd` (default $2/day), $0.75, 20 messages and 600k tokens per conversation, 15
  minutes idle ends it. The Console workspace's monthly limit is the hard cap.
- **Connectors** beyond GitHub (Cloudflare, GCP, Sentry, PostHog) are **stubbed**: `ghost.connectors.<name>: read`
  only offers a `connector_read` tool that answers "not available yet".

## Owner steps, in order

Each is outward-facing; none is done by an agent.

1. **Anthropic Console workspace.** Create the workspace `globalhost-ghost` and set its monthly spend limit (suggested:
   $30, about 15 days at the daily cap). Note its ID (`wrkspc_…`).
2. **Pulumi, first pass** (`infra/factory`, stack `prod`). Needs `ghostApp: on` (already on) and the `cloudflare`
   secret config.
   ```sh
   pulumi config set --path ghost.enabled on
   pulumi config set --secret ghostPrivate '{"repos":[{"name":"owner/repo","id":"<GitHub repo id>","visibility":"public|private"}],"anthropic":{"organizationId":"…","federationRuleId":"PENDING","serviceAccountId":"PENDING","workspaceId":"wrkspc_…"}}'
   pulumi up
   ```
   This creates `sa:globalhost-ghost`, the KMS key ring `globalhost-ghost` (key `mcp-grant`), the secret
   `globalhost-ghost-mcp-grant` and the bucket grants, and no service yet. Note the outputs `ghostServiceAccount` and
   `ghostServiceAccountUniqueId`. List every product G.Host may act on in `repos`; one not listed is never read or
   written. A key ring can't be deleted once made.
3. **Anthropic federation rule** (ADR-0014's "G.Host chat backend" row). In the Console, under the organization's
   workload identity federation: issuer `https://accounts.google.com`, match `sub` = the `ghostServiceAccountUniqueId`
   output **and** `email` = the `ghostServiceAccount` output, audience `https://api.anthropic.com`. Bind it to a new
   Console service account scoped to the `globalhost-ghost` workspace only. Put the rule's and service account's IDs into
   `ghostPrivate.anthropic` (`federationRuleId`, `serviceAccountId`).
4. **MCP client.** Add to `MCP_CLIENTS` in `packages/mcp/wrangler.jsonc`, by PR, then deploy the MCP Worker:
   ```json
   "globalhost-ghost": { "name": "G.Host chat", "redirect_uris": ["https://app.globalhost.ai/api/ghost/oauth/callback"] }
   ```
   No `max_grant_s` (ADR-0024's 2026-12-03 note: no 8-hour reconnect) and no `push_devices`.
5. **Image.** `pulumi up` once so the `globalhost-images` provider lets `ghost-image.yml` publish (its
   `job_workflow_ref` pin, `infra/factory/src/previews.ts`). Then run the `ghost-image` workflow on main
   (`workflow_dispatch`; later pushes to main that touch the image's sources run it too); its summary prints the
   digest-pinned name. Set `ghost.image` to it (`…/globalhost-images/ghost@sha256:…`) by PR, then `pulumi up`. Note the
   output `ghostServiceUrl`.
6. **App Worker.** In `packages/app/wrangler.jsonc` set `GHOST_BACKEND_URL` to `ghostServiceUrl` and `GHOST_CHAT` to
   `"on"`, and `GHOST_SHOT_BUCKETS` to the `ghostShotBuckets` output, by PR; then `pnpm build` and `npx wrangler@4.162.0 deploy` from `packages/app`.
7. **Connect.** Open G.Host, tap **Chat** in the header, then **Connect G.Host**, and approve with the passkey on
   `mcp.globalhost.ai`.

To turn it off: `GHOST_CHAT: "off"` (the app stops forwarding at once); Disconnect in the Chat screen revokes the grant;
`ghost.enabled: off` removes everything Pulumi made except the key ring.

## Cost

Opus 5.5 at list price ($4 in / $20 out per million tokens): a typical turn of 10–30k input tokens and a few hundred
output costs about $0.05–0.15, so a short conversation is $0.10–0.50 and the daily cap allows roughly 15–40 turns.
An attached image adds up to a few thousand input tokens (about $0.01–0.03), a PDF about 1.5–3k a page; a turn whose
attachments are estimated (conservatively) to cost more than the turn may spend is refused before anything is sent.
Resuming an old conversation re-reads up to 60k characters of it (about $0.08 at most).
Fixed: the KMS key version and one active secret version, about $0.12/month; Cloud Run scales to zero (one instance at
most) and a few hundred requests a day is within the free tier; GCS objects are a few KB.

## Configuration

Environment variables, set by Pulumi (`infra/factory/src/ghost.ts`) and checked at startup (`src/config.ts`):
`GHOST_APP_ORIGIN`, `GHOST_MCP_ORIGIN`, `GHOST_OAUTH_CLIENT_ID`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `OWNER_EMAILS`,
`GHOST_PROJECT`, `GHOST_GRANT_SECRET`, `GHOST_KMS_KEY`, `GHOST_CONTROL_BUCKET`, `GHOST_DAILY_USD`, `GHOST_REPOS`,
`GHOST_CONNECTORS`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`,
`ANTHROPIC_WORKSPACE_ID`; optional caps `GHOST_SESSION_USD`, `GHOST_SESSION_MAX_TURNS`, `GHOST_SESSION_MAX_TOKENS`,
`GHOST_IDLE_MINUTES`, `GHOST_TOOL_CALLS_PER_TURN`, `GHOST_TURN_SECONDS`, `GHOST_MAX_CONVERSATIONS`, `GHOST_MODEL`;
`GHOST_PREVIEW_BUCKETS` (repo id to preview bucket, JSON, from Pulumi; screenshots in briefings).
None of them is a secret.
