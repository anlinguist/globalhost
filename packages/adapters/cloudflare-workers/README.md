# @globalhost/adapter-cloudflare-workers

The `cloudflare-workers` deploy adapter (ADR-0035): a Cloudflare Worker, with or without static assets.

```yaml
release:
  - adapter: cloudflare-workers
    config:
      worker: example-site                         # the script name in the Wrangler configuration
      healthUrl: https://example.com/api/health    # 200 {"commit":"<40-hex sha>"}, nothing else
      wranglerConfig: wrangler.jsonc               # default; relative to the part's path
```

What exists today (stage 1): config validation, the release execution set (the release workflow and every Wrangler
configuration file name in the configured file's directory), and the release observer's check, which polls `healthUrl`
for up to 5 minutes and uses no Cloudflare or GCP identity. The Worker must report the commit it was deployed from,
from a variable the deploy sets; the check trusts the Worker's code to report that variable honestly, as it does a VM's.

`healthUrl` must be a public DNS name (lowercase, no port, no IP address). `wranglerConfig` must be a tracked file at
most two directories below the part, never under `dist`, `build`, `out` or `node_modules`.

What doesn't exist yet: the release workflow that deploys the Worker (stage 2) and previews (stage 3). Until stage 2 the
adapter declares no release-safety guarantees, so `autonomy: L3` is refused.
