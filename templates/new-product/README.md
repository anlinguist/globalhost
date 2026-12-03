# New-product templates (ADR-0023)

Each directory here is the full contents of one template repo, `anlinguist/globalhost-template-<profile>`. The owner creates a product repo from it with GitHub's "Use this template" button, which the MCP tool `new_product` links to, so the factory never holds an administration credential. Because the owner creates the repo, its workflow files come from the template under their own authority.

| Directory | Template repo | Profile |
|---|---|---|
| `web-app/` | `anlinguist/globalhost-template-web-app` | `web-app` |

Other profiles get a template when they're needed; until then `new_product` refuses them.

## What a template holds

- `factory.yaml` with `product: SET-ME-TO-THE-REPO-NAME`. The placeholder is invalid on purpose, so nothing in the factory acts on a new repo until the owner names the product (`new_product`'s second step links to the edit page). `start_product` refuses while it's there. Hosted previews are off until the product's dev project exists (ADR-0023 §4).
- A minimal app, `CLAUDE.md`, `README.md`, `CODEOWNERS` and its own CI (`globalhost-ci.yml`, job `verify`). CI is owner-only like the rest of `.github/**`: the first build proposes the CI steps its stack needs in its PR description, and the owner commits them.
- The installed factory workflows, `globalhost.yml`, `globalhost-review.yml` and `globalhost-ship.yml`. They are byte-identical copies of `templates/.github/workflows/`, with the placeholder action SHA, and a test (`packages/cli/test/new-product-template.test.ts`) keeps them so. That test also checks that the template's `factory.yaml` validates once the product is named, and that every action it uses is pinned by commit SHA. CI's zizmor and actionlint check these files like the other templates.

## Publishing a template repo (owner)

Creating the template repo is outward-facing, so the owner does it, once per profile. Changes reach it later by PR, like factory code.

1. Create `anlinguist/globalhost-template-<profile>`: public, no secrets, not in the `globalhost-ai` or `globalhost-owner` installations. Settings → General → tick "Template repository".
2. Give it the factory repo's ruleset: PRs only, owner bypass, no force-push.
3. Copy this directory's contents into it, then set the pins (from the template repo's root):
   - every `anlinguist/globalhost/packages/action@0000000000000000000000000000000000000000` in `.github/workflows/` becomes the `globalhost` commit on `main` the products are installed at;
   - `owner-passkeys: ""` in `globalhost-ship.yml` becomes the ship passkey JSON, the same value as `SHIP_PASSKEYS` in `packages/mcp/wrangler.jsonc`.
4. Commit and merge through a PR. A pin bump later is another PR to each template repo.

## After the owner creates a product from it

`new_product`'s steps cover these. The ones that can't be done from the phone yet are marked.

1. Name the product in `factory.yaml` (`product: <repo name>`).
2. Add the repo to the `globalhost-owner` and `globalhost-ai` installations.
3. Protect it. Rulesets aren't copied from a template repo, so a new repo starts with an unprotected default branch and `CODEOWNERS` has no effect. A public repo gets the factory ruleset (ADR-0006: require a PR, require the `verify` check, block force-push and deletion, restrict pushes to the default branch, the owner as the only bypass) and secret scanning with push protection. A free private repo doesn't enforce rulesets; add both before it becomes public.
4. Factory setup (not from the phone yet): the repo in `infra/factory` `dispatchRepos` (a Pulumi PR), the `globalhost` environment and the repo variables (`packages/dispatch/README.md`, "Product-repo setup"). Review and ship setup follow the same section when the product needs them.
5. `start_product` opens the first issue with the spec and adds `factory:plan`.
