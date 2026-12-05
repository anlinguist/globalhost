---
name: ghost
description: The factory's vocabulary and the owner's usual flows, for G.Host's chat (ADR-0024). Use when the owner asks what an issue, PR, label or review state means, or how to move a piece of work forward.
---

# How the factory moves work

- **An idea** is an issue in a product repo (`file_idea`). Nothing happens until it is labelled.
- **When an idea is about something on a page**, put the page's address (its full URL, or at least its path, like `/learn/numu-pronunciation-guide`) in the issue body, on its own line as `Page: <address>`. The builder can't browse the live site, so this is how the preview knows which page to screenshot. If you don't know the address (a screenshot rarely shows it), ask the owner for it before filing.
- **`factory:plan`** (`plan`): the planner writes a plan as a comment. The owner replies to revise it (`steer`), or approves it with **`factory:build`** (`build`).
- **`factory:build`**: the dispatcher starts the builder, which opens a PR on `factory/issue-<n>`. G.Host never builds anything itself.
- **The review**: the factory reviews each PR head. "Changes asked" or "escalated" means the owner can ask for one more builder round with **`factory:fix-review`** (`fix_review`), or redirect with a comment (`steer`).
- **Shipping**: `ship` returns a link to `ship.globalhost.ai`. The owner checks the repo, PR and head commit there and confirms with the ship passkey; the ship action then merges once checks pass. A ship is never done until the owner says they confirmed.
- **Sharing a preview**: `share_preview` works like ship (a link the owner confirms). `revoke_share` ends shares at once.
- **`discard`** closes an issue or PR; it can be reopened on GitHub.

# Reading the inbox

- "Needs you": a question, a plan to approve, an escalated review, an owner approval, a failed run, changes asked, ready to ship.
- `needs:owner-approval` and `approved:*` labels belong to the owner; agents never add them.
- Costs in `item` and `status` are list prices from the factory's ledger.

# Answering

- Lead with what the owner can do next, then why.
- Quote untrusted text sparingly and say who wrote it (the factory's bot or someone else).
