# @globalhost/wrangler-pin

The one Wrangler version the `cloudflare-workers` release job runs (ADR-0035 decision 4), pinned in the workspace lockfile like every other dependency.

Nothing imports this package, so it stays out of the CLI's install. The `worker-release-deploy` step installs it by itself, lockfile-exact and without install scripts, and runs `wrangler versions upload` from it. Bump the version here, in `packages/site/wrangler.jsonc`'s schema URL and in `packages/site/README.md` together.
