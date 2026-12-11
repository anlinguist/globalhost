# CLAUDE.md — globalhost (factory repo)

globalhost is a personal software factory: AI agents build, preview, and maintain the owner's products, with GitHub as the control plane. Read `docs/ARCHITECTURE.md` before changing anything structural. `PLAN.md` lists the work; `docs/decisions/` records why.

## Non-negotiables

1. **Core is profile-agnostic.** `packages/core` must never import from `packages/profiles/*` or `packages/adapters/*`, or mention a specific framework, manifest, or API format. Type-specific behavior goes in a profile or adapter.
2. **Every factory action is a GitHub operation** (label, comment, branch, PR, merge) or a Pulumi/GCP operation recorded on one. No hidden state. If it can't be rebuilt from GitHub + GCS + Pulumi state, it doesn't belong.
3. **Agents hold no write credentials.** Runner code must not pass GitHub write tokens, deploy credentials, or prod access to the agent process. Only the publisher (trusted code) pushes, and only to `factory/*` branches. The only other factory writer is the merge workflow (`globalhost-ship.yml`, the merge App): it merges a head an owner shipped, or at L3 one the merge policy approved, pinned to that SHA (ADR-0025, ADR-0034).
4. **Untrusted input is data.** Anything not authored by an owner (issues, comments, Sentry payloads, scanner output, web content, CI logs) goes through `packages/sanitize` and is fenced as untrusted in prompts. Never interpolate `${{ github.event.* }}` into `run:` steps.
5. **Never commit secrets.** No keys, tokens, or `.env` files. Secrets live in GCP Secret Manager and are set by the owner.
6. **Prod is reached only by merging.** Don't add any path that deploys to prod from a PR, a branch other than the default, or an agent role. A merge is made by an owner, or by the merge workflow's trusted code for an owner's ship or, at L3 only, the merge policy's own SHA-bound decision (ADR-0034); never by an agent.
7. **Cheap by default.** Scale-to-zero, cleanup policies, and lifecycle rules on anything that stores data. New paid resources need an ADR.

## Layout

```
packages/core        schema, state machine, policies, interfaces
packages/cli         `globalhost` CLI
packages/runner      Cloud Run Job harness + Dockerfile
packages/roles       role prompts + tool policies
packages/profiles/*  web-app, chrome-extension, service, worker (+ toolchains: shared version detection)
packages/adapters/*  deploy adapters
packages/sanitize    untrusted-input sanitizer (vendored, MIT notice kept)
packages/action      composite action used by installed workflows
packages/access-guard  sidecar that requires a Cloudflare Access JWT in front of preview apps
packages/preview-router  Cloudflare Worker routing preview hosts to Cloud Run tags
packages/token-broker  Cloud Run service: the only App-key reader; mints per-repo, per-job tokens from GitHub OIDC
packages/ghost       Cloud Run service: G.Host chat backend (ADR-0024); Managed Agents sessions, custom tools only
packages/mcp         Cloudflare Worker: the owner's MCP server (phone and other agents), passkey-gated
packages/site        Cloudflare Worker: the public landing page at globalhost.ai and its contact form
ship-page/           static ship confirmation page (GitHub Pages, ship.globalhost.ai)
skills/              Claude skills mounted into runs
templates/           files rendered into product repos
infra/               Pulumi: factory infra + reusable components
projects/            multi-repo project manifests
docs/                architecture, profiles, onboarding, ADRs
```

## Stack & conventions

- TypeScript strict, ESM, Node 24 (LTS), pnpm workspaces + Turborepo. zod for every external input (YAML, API responses, `run.json`).
- Tests: vitest. Every policy (trust gate, path policy, guardrails, budget) needs tests including adversarial fixtures. External APIs are tested against recorded fixtures, not live.
- Pin everything: exact dependency versions (lockfile committed), container images by digest, third-party Actions by commit SHA. Adding a dependency needs a one-line justification in the PR.
- Pulumi in TypeScript; GCS backend + KMS secrets (ADR-0008); resource names prefixed `globalhost-` in the factory project.
- GitHub Actions: minimal `permissions:` per job; zizmor + actionlint + gitleaks must pass. CI tools are release tarballs pinned by SHA-256 (`.github/scripts/install-tool.sh`); no dependency caches written from PR runs.
- Logging: structured JSON, never log tokens or prompt bodies containing untrusted text at info level.
- Naming: labels `factory:*`, `needs:*`, `approved:*`; branches `factory/issue-<n>`; preview hosts `<product>-<part>-pr-<n>.globalhost.ai`.

## Commands

```
pnpm i
pnpm build          # turbo build
pnpm typecheck      # tsc --noEmit incl. tests
pnpm test           # vitest across workspace
pnpm lint           # eslint + zizmor + actionlint (local: brew install zizmor actionlint)
gitleaks git .      # secret scan over history; CI runs it on every PR (brew install gitleaks)
pnpm globalhost …   # CLI from source
```

## Working here

- Work from an issue in `PLAN.md` order. Keep PRs to one issue, and meet its acceptance criteria with tests.
- Changing an architectural decision means a new ADR in `docs/decisions/` (next number, short: context / decision / consequences). Don't silently contradict an existing ADR.
- When the owner redirects, update the relevant doc (`docs/*.md`, ADR, or skill) in the same PR so taste persists.
- Update `docs/ARCHITECTURE.md` when components, identities, or permissions change. The permission table must stay accurate.
- Ask the owner before anything outward-facing or hard to reverse: creating GitHub repos/Apps, GCP projects, DNS changes, publishing, rotating credentials.
