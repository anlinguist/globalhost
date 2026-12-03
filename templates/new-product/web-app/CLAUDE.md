# CLAUDE.md

This repo is a globalhost product, started from the web-app template (ADR-0023 in the factory repo, `anlinguist/globalhost`). The factory plans and builds it from issues; the owner reviews and ships.

## Rules

- `factory.yaml`, `.github/**` and `CODEOWNERS` are owner-only: agents never change them. Ask in the PR if one needs to.
- Never commit secrets, keys or `.env` files. Non-secret preview config goes in `factory.yaml` `previewEnv`.
- Pin everything: exact dependency versions with the lockfile committed, container images by digest, Actions by commit SHA.
- Previews and tests use dev data only, never prod.
- Keep `npm test` green, and add tests with every change.

## Commands

```
npm ci
npm test
npm start      # http://localhost:8080
```

## Stack

A dependency-free Node 24 server (`src/server.js`) with `node --test`. The first build replaces it with the stack the product's spec asks for and updates this file and `README.md` to match. CI (`.github/workflows/globalhost-ci.yml`) is owner-only, so the build doesn't edit it: its PR description proposes the exact `verify` steps the new stack needs (typecheck, lint, build, a Playwright smoke test uploading a `smoke` artifact), and the owner commits them. Until then `verify` runs `npm ci` and `npm test`, so keep both working.
