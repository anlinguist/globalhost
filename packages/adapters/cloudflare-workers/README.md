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

What exists today (stage 1): config validation, the release execution set (the release workflow and the Wrangler
configuration), and the release observer's check, which polls `healthUrl` for up to 5 minutes and needs no Cloudflare or
GCP identity. The Worker must report the commit it was deployed from, e.g. from a variable the deploy sets.

What doesn't exist yet: the release workflow that deploys the Worker (stage 2) and previews (stage 3). Until stage 2 the
adapter declares no release-safety guarantees, so `autonomy: L3` is refused.
