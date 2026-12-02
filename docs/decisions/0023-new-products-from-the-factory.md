# ADR-0023: Starting a new product from the factory

- Status: proposed
- Date: 2026-12-01
- Relates to: ADR-0021 (MCP surface), ADR-0022 (private products), SDLC.md ("Starting a new product")

## Context

The family tree site was built by hand in Claude Code and then moved into the factory. The owner wants to start the next product from the factory instead. Starting one creates a GitHub repo, which CLAUDE.md lists as outward-facing and owner-approved, and needs permissions the MCP server's normal credential deliberately doesn't have.

## Decision

1. **Shaping happens in the owner's own chat.** The owner talks it through with Claude, or any MCP client. That conversation picks the name, visibility, profile, hosting and a first-build spec. The factory runs no planner for this step, and no idea text lands in the public `globalhost` repo.
2. **`create_product` is one confirmed tool call with step-up auth.**
   - Creating a repo needs GitHub's administration permission, which also allows deleting repos. So it isn't on `globalhost-owner` (ADR-0021).
   - The tool returns a sign-in link for a second App, `globalhost-bootstrap`, which has administration write and nothing else. The owner opens the link and approves.
   - The server uses that token once, inside the request, and discards it. It's never stored.
3. **What the tool does, in order:**
   - **Create the repo,** private by default, from `templates/products/<profile>`: a minimal app, `CLAUDE.md`, `factory.yaml`, CI and the installed factory workflows at the current pin.
   - **Add the repo to the `globalhost-ai` installation.** If GitHub refuses that from a user token, the tool returns the one-tap settings link instead.
   - **Open the first issue** with the spec from step 1, labelled `factory:plan`, as the owner.
4. **Cloud resources are separate.** A dev project, the release bucket and identities, and DNS are a Pulumi change in this repo, shown to the owner as a PR. They are applied the way factory infra is today. The tool never creates GCP projects or DNS records.
5. **Hosting defaults:** Cloud Run (`cloud-build-trigger` or a future `cloud-run` adapter) for stateless apps; `gce-vm-pull` (ADR-0022) when the app needs a local disk on a small budget. The choice is recorded in `factory.yaml` and needs no other ADR.

## Consequences

- A second App and a template set to maintain. Templates are factory code, reviewed like any other.
- Every new repo costs nothing until its first run. Its dev resources are visible in a Pulumi PR before they exist.
- Until this ships, new products start as they do now: a hand-made repo, then onboarding (ONBOARDING.md).
