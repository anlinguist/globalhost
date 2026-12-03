# ADR-0023: Starting a new product from the factory

- Status: proposed; implementation notes 2026-12-03 (P25-07, below)
- Date: 2026-12-01
- Relates to: ADR-0021 (MCP surface), ADR-0022 (private products), SDLC.md ("Starting a new product")

## Context

The family tree site was built by hand in Claude Code and then moved into the factory. The owner wants to start the next product from the factory instead.

Starting one creates a GitHub repo, which CLAUDE.md lists as outward-facing and owner-approved. A credential that can create repos can also delete them or make a private repo public, and GitHub re-authorizes Apps silently, so a stored or one-tap credential is not a real check. Neither factory App can write workflow files, and a product repo needs them.

## Decision

1. **Shaping happens in the owner's own chat.** The owner talks it through with Claude, or any MCP client. That conversation picks the name, visibility, profile, hosting and a first-build spec. No idea text lands in the public `globalhost` repo.
2. **The owner creates the repo with GitHub's own button, so the factory never holds an administration credential.**
   - The factory keeps one template repo per profile: `anlinguist/globalhost-template-<profile>`. Each is public, holds no secrets, and is built from `templates/` in this repo, so it's reviewed like factory code.
   - Templates are a supply-chain root for every new product. They aren't in the `globalhost-ai` installation and carry the same ruleset as the factory repo: PRs only, owner bypass, no force-push.
   - A template holds a minimal app, `CLAUDE.md`, `factory.yaml` and CI, plus the installed factory workflows at the current pin.
   - The MCP tool `new_product` returns two links: GitHub's "Use this template" page with name and visibility filled in (private by default), and the one-tap pages that add the new repo to the `globalhost-ai` and `globalhost-owner` installations.
   - The owner taps Create on GitHub and approves both installations. Because the owner creates the repo, its workflow files come from the template under their own authority.
3. **Then `new_product` continues as the owner, through ADR-0021's normal permissions.** It checks that the repo exists and is installed, then opens the first issue with the spec from step 1, labelled `factory:plan`.
4. **Cloud resources are separate.** A dev project, release bucket and identities, and DNS are a Pulumi change in this repo, shown to the owner as a PR and applied as factory infra is today. A private product also needs ADR-0022 §1–4 in place first, which happens once and isn't per product.
5. **Hosting defaults:** Cloud Run for stateless apps; `gce-vm-pull` (ADR-0022) when the app needs a local disk on a small budget. The choice is recorded in `factory.yaml` and needs no other ADR.

## Consequences

- No factory component ever holds administration or workflow-write permission. Creating, deleting or exposing a repo stays a deliberate owner tap in GitHub.
- Templates need upkeep: a pin bump updates each template repo. They are factory code, and changes reach them by PR.
- A new repo costs nothing until its first run. Its dev resources are visible in a Pulumi PR before they exist.
- Until this ships, new products start as they do now: a hand-made repo, then onboarding (ONBOARDING.md).

## Implementation notes (2026-12-03, P25-07)

These refine §2–3 without changing the decision:

- **Two tools, not one.** `new_product` only builds the links and steps (no GitHub call, nothing created). The continuation in §3 is a separate write tool, `start_product(repo, spec)`, because the owner's taps on GitHub happen between the two calls. It acts only on a repo under the new-product account made from a `globalhost-template-<profile>` (GitHub's `template_repository`), in the `globalhost-owner` installation, whose `factory.yaml` names it, and that has no issues or PRs yet. Details: `packages/mcp/README.md`, "New products".
- **The owner names the product in `factory.yaml`.** A template is copied as-is, and no factory identity can write contents, so the template's `factory.yaml` carries an invalid placeholder (`product: SET-ME-TO-THE-REPO-NAME`) and `new_product` links to its edit page. Nothing acts on the repo until it's named.
- **The App install pages can't preselect the new repo** (GitHub needs its ID, which doesn't exist before the owner taps Create), so the owner adds it on each page.
- **Per-repo factory setup remains an owner step off the phone:** `dispatchRepos`, the `globalhost` environment and the repo variables (`packages/dispatch/README.md`, "Product-repo setup"). Templates can't carry environments or variables, and the factory holds no administration credential to set them. Until something automates this (`globalhost install` doesn't exist yet), "created from the phone" covers the repo, its naming, installation and first issue, not that setup.
- **Protection is an owner step too.** Rulesets and security settings aren't copied from a template repo, so a new repo's default branch starts unprotected. `new_product` asks for the ADR-0006 ruleset (PR, `verify`, no force-push, restricted pushes, owner-only bypass) plus secret scanning and push protection on a public repo; a free private repo doesn't enforce rulesets (ADR-0006).
- **CI stays owner-only.** The template's `globalhost-ci.yml` is under `.github/**`, which agents never change, so the first build proposes its stack's CI steps in its PR description and the owner commits them.
- **Hosted previews start off** in the template's `factory.yaml`, since they need the dev project from the §4 Pulumi change.
- Templates live in `templates/new-product/<profile>/`, with the installed workflows held byte-identical to `templates/.github/workflows/` by a test; `web-app` is the first.
