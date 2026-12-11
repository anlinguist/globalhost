# packages/site: the globalhost.ai landing page

The public page at `https://globalhost.ai/` (the apex; ADR-0007: "the apex can be a landing page"). It says what globalhost is, and has a contact form. A Cloudflare Worker (`globalhost-site`) serves static files and one endpoint:

```
visitor ── globalhost.ai ──▶ site Worker ──▶ static assets (dist/public)
                               │  POST /api/contact
                               ├──▶ Turnstile siteverify (spam check)
                               └──▶ Cloudflare Email Service ──▶ the owner's inbox
```

The Worker holds no factory credential and reaches nothing else of the factory: no GitHub token, no MCP grant, no service binding. It stores nothing.

| Request | Answer |
|---|---|
| `www.globalhost.ai/*`, or plain http | 301 to `https://globalhost.ai` (same path and query) |
| `GET /` | `index.html`; or `index.md` for a client whose `Accept` lists `text/markdown` and not `text/html` |
| `GET /index.md`, `/llms.txt`, `/robots.txt`, `/sitemap.xml` | the text copies and crawler files |
| `GET /api/contact` | `{ "sitekey": … }` for the form, or `null` until the form is configured |
| `POST /api/contact` | takes a message (below) |
| `GET /api/health` | `200 {"commit":"<sha>"}` when the deploy set `GLOBALHOST_RELEASE_COMMIT` (the factory's release job will, ADR-0035); `503` otherwise, so a hand deploy that doesn't set that variable never looks like a factory release |

Brand: Ghost's mark, palette and type (`docs/BRAND.md`), with "globalhost" as the name the page is about. The images (`og.png`, the icons, the two marks) are rendered from `docs/brand/` at build time.

## Written to be found and quoted

The page is one static HTML file with no script needed to read it. What it does for search engines, answer engines and AI agents, with the structural ones held by tests in `test/page.test.ts`:

- One `h1` and an opening sentence that define globalhost; section headings phrased as the questions people ask ("What is globalhost?", "How is globalhost different from localhost?"), each answered in its first sentence.
- A comparison table and a numbered list, which answer engines lift cleanly.
- JSON-LD (`Organization`, `WebSite`, `SoftwareApplication`, `WebPage` + `FAQPage`). Every FAQ answer in it is word for word the visible answer.
- A Markdown copy (`/index.md`, also served at `/` by content negotiation) and `/llms.txt`. Both send a `Link: rel="canonical"` header naming the page.
- `robots.txt` allows every crawler (with `Content-Signal: search=yes, ai-input=yes, ai-train=yes`) and names the sitemap. The zone's bot settings must stay as they are for this to matter: AI-bot blocking and the managed robots.txt are off.
- No web fonts and no third-party requests on load (Turnstile loads only when a visitor reaches for the form). The page, its styles and its script are under 40 KB together.

**When you edit the page's words**, edit `public/index.html`, its JSON-LD, and `public/index.md` together (the tests fail if they disagree), and move `dateModified` and the sitemap's `lastmod` to the day of the edit.

## The contact form

`POST /api/contact` takes JSON `{ name, email, message, token }` from the page's own origin only. In order: the `Origin` must be `https://globalhost.ai`; the body is at most 16 KB of JSON with exactly those fields; `email` must match a strict ASCII pattern (it becomes `Reply-To`); `name` and `message` go through `packages/sanitize`; the Turnstile token must verify and must have been issued to `globalhost.ai`; then one plain-text email goes to `CONTACT_TO` from `contact@globalhost.ai`.

A visitor's text is untrusted (CLAUDE.md non-negotiable #4). It reaches only the email's body, subject (one sanitized line, the sender's name) and `Reply-To`; the email ends with a line saying so. The Worker's log lines carry an outcome and an Email Service error code, never a name, address or message. Cloudflare's own Email Service activity log keeps each message's metadata, the subject included.

There is no hidden honeypot field: autofill can fill one in, and a real message would be dropped while the page said it was sent. A request either sends or fails out loud.

There is no rate limit beyond Turnstile (one solved challenge per message) and Email Service's own per-zone limits.

Every request, static files included, runs the Worker (`run_worker_first`, so the headers are always set), and counts toward the account's Workers Free daily request allowance, which the preview router, MCP and app Workers share.

## Owner setup and deploy

Everything here is free on the Workers Free plan: Email Service delivers to the account's verified destination addresses at no charge.

1. **Access bypass for www.** Set `globalhost-factory:site: on` in `infra/factory/Pulumi.prod.yaml` by PR, then `pulumi up` (`infra/factory/README.md`). Skip it and the apex still works; `www` keeps showing the previews' Access login.
2. **Email sending.** `npx wrangler@4.162.0 email sending enable globalhost.ai` (adds the sending DNS records to the zone). The address messages go to must be a verified destination address of the account (Email Routing → Destination addresses).
3. **Turnstile.** Create a widget for the hostname `globalhost.ai` (dashboard → Turnstile; mode Managed). Put its sitekey in `TURNSTILE_SITEKEY` in `wrangler.jsonc` (public, commit it).
4. **Secrets.** From this directory:
   ```sh
   npx wrangler@4.162.0 secret put TURNSTILE_SECRET   # the widget's secret key
   npx wrangler@4.162.0 secret put CONTACT_TO         # where messages go; kept out of this public repo
   ```
5. **Deploy.** `pnpm build` at the repo root, then `npx wrangler@4.162.0 deploy` here. Wrangler creates the `globalhost.ai` and `www.globalhost.ai` custom domains (DNS records and certificates) and the `www.globalhost.ai/*` route.
6. **Check.** `curl -sI https://globalhost.ai/` is 200 with the CSP; `curl -sI https://www.globalhost.ai/x` is a 301 to the apex; `curl -s -H 'accept: text/markdown' https://globalhost.ai/` is Markdown; send yourself a message.
7. **Tell the search engines.** Add `globalhost.ai` as a domain property in Google Search Console and Bing Webmaster Tools and submit `https://globalhost.ai/sitemap.xml`.

Until steps 2–4 are done the page works and the form says it isn't switched on (`POST` answers 503).

To retire the page: `npx wrangler@4.162.0 delete`, then `site: off` and `pulumi up`.

## Develop

```
pnpm --filter @globalhost/site build
pnpm --filter @globalhost/site typecheck
pnpm --filter @globalhost/site test
```

The Worker redirects every host but `globalhost.ai` to production, so `wrangler dev` can't show the page; open `dist/public` with any static file server instead.

Tests run in Node against `public/` with a fake assets binding, a fake email binding and a fake `fetch` for siteverify (`handle(request, env, deps)` is exported); no miniflare.
