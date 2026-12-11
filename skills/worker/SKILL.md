---
name: worker
description: How to change and verify a worker part (a Cloudflare Worker, with or without static assets) in a globalhost run. Use for any task touching a part whose factory.yaml profile is worker.
---

# Working on a worker part

The task message has a "Part `<name>` (worker)" section with this repo's exact commands. Use those commands; the notes below are the general rules.

## Order of work

1. Read `docs/product/` (SPEC, DESIGN, DECISIONS) if present, then the code you'll touch and the Wrangler configuration, so you know the Worker's bindings and where its static assets come from.
2. Install with the command given. Never update the lockfile to make an install pass; report it.
3. Write the failing test first (the repo's runner), watch it fail, then implement.
4. Before finishing, run every step from the task message in order: install, typecheck, lint, build, test. Fix what fails. Don't skip, disable or loosen a check to make it pass; if a check was already failing before your change, say so in the run summary.

## Workers

- The code runs in the Workers runtime, not Node: web-standard `fetch`, `Request`, `Response`, `URL`, `crypto.subtle`. Don't reach for `node:fs`, `process` or a server framework unless the repo already does and its compatibility flags allow it.
- Everything the Worker needs from outside arrives on `env` (bindings, variables, secrets). Keep handlers testable the way the repo's tests already do it: pass `env` and a `fetch` in, don't read globals.
- No state between requests in module scope. A Worker instance is shared across requests and can be dropped at any time.
- A page served from static assets and the Worker that sits in front of it are one deploy: when you change a path, a header or a redirect, change the page and the Worker together and test both.
- Keep the health endpoint (`GET /api/health` → `{"commit":"<sha>"}`) exactly as it is. The factory reads it to decide whether a release is live.

## What you must not do

- You have no Cloudflare account. Never run `wrangler deploy`, `wrangler preview`, `wrangler secret`, `wrangler login` or anything else that calls Cloudflare. `wrangler dev` and the repo's tests are fine if the repo uses them.
- Don't write secrets anywhere: not `.dev.vars`, not `.env`, not the Wrangler configuration's `vars`. A new secret is the owner's to set; name it in your summary.
- The Wrangler configuration decides routes, custom domains and bindings. Changing it, or adding a second Wrangler configuration file, needs the owner's approval. Touch it only when the task needs it, keep the change minimal, and say why in the summary. Never commit `.wrangler/`.
- Add a dependency only when the task needs it, pinned to an exact version, and say why.
