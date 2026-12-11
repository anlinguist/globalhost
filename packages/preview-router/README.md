# @globalhost/preview-router

Cloudflare Worker that serves PR previews on `*.globalhost.ai` (ADR-0007, ARCHITECTURE §2.6). It runs on the route `*.globalhost.ai/*` behind one Cloudflare Access application, so by the time a request reaches it, Access has already authenticated the caller and added `Cf-Access-Jwt-Assertion`. The Worker only routes. The `access-guard` sidecar on Cloud Run checks that JWT again, so the `*.run.app` URL is not a way around Access.

`pnpm build` emits one import-free ES module, `dist/index.js`. The Pulumi Cloudflare provider uploads that file as the Worker script (module syntax, `export default { fetch, scheduled }`). Crypto is Web Crypto only.

Guest hosts (`-share`, ADR-0026) are the exception to "only routes": there the Worker decides who gets in. See [Guest hosts](#guest-hosts-adr-0026).

## Routing

Only one label under `globalhost.ai` is served (Universal SSL covers one wildcard level):

| Public host | Origin |
|---|---|
| `<product>-<part>-pr-<n>.globalhost.ai` | `https://pr-<n>---<base host>` (the Cloud Run tagged revision) |
| `<product>-<part>-dev.globalhost.ai` | `https://dev---<base host>` (reserved for a dev tag) |
| `<product>-<part>-pr-<n>-share.globalhost.ai` | `https://pr-<n>---<base host>`, only for a guest with a verified share (below) |
| `share-eval.globalhost.ai` | the External Evaluation endpoint (below), not proxied |
| anything else: apex, `app.`, deeper levels, other shapes | 404 |

- `product` is `[a-z][a-z0-9-]*`, `part` is `[a-z][a-z0-9]*` (part names have no hyphens, per `factory.yaml`), and `n` is 1 to 7 digits without a leading zero.
- Because products can contain hyphens, the label is parsed from the right: `^(.+)-([a-z][a-z0-9]*)-pr-([1-9][0-9]{0,6})$`. `numu-know-web-pr-12` becomes product `numu-know`, part `web`, PR 12.
- Uppercase, punycode (`xn--`), any `--`, labels over 63 characters and trailing dots are rejected.
- `-dev-share` and any other label ending in `-share` that isn't `-pr-<n>-share` is rejected.

The request is proxied with its method, streamed body and headers. The Worker then:

- sets `X-Forwarded-Host` to the public host and `X-Forwarded-Proto: https`. Apps that need their public origin read these, or a per-preview `PUBLIC_ORIGIN`;
- forwards `Cf-Access-Jwt-Assertion` unchanged for `access-guard`, which validates it and strips it before the app sees the request;
- removes the Access session cookies (`CF_Authorization`, `CF_AppSession`, `CF_Binding`) from `Cookie`, because preview code is untrusted and must never see a reusable owner credential. Other cookies pass through;
- deletes Access service-token credentials (`Cf-Access-Client-Id`, `Cf-Access-Client-Secret`, `Cf-Access-Token`) for the same reason;
- strips client-supplied `X-Globalhost-*` (clients can't inject factory headers), `Host`, `Forwarded`, every `X-Forwarded-*` (before setting its own), `X-Real-IP` and `Cf-Access-Authenticated-User-Email`;
- makes every response `Set-Cookie` host-only by dropping its `Domain=` attribute, so one preview can't toss cookies onto sibling previews or other `*.globalhost.ai` hosts. It drops any Access session cookie (`CF_Authorization`, `CF_AppSession`, `CF_Binding`) the origin tries to set. `__Host-`/`__Secure-` cookies keep their other attributes;
- uses `redirect: "manual"` and rewrites any `Location` on the tagged origin host back to the public host;
- passes origin cache headers through but tells Cloudflare not to cache the subrequest (`cf.cacheTtlByStatus` of `-1`);
- adds `X-Robots-Tag: noindex` when the origin didn't set one;
- returns WebSocket upgrades (101) untouched, so the socket passes through.

When Cloud Run has no such tag (the preview isn't deployed yet, or was torn down), its 404 is passed through as-is. An unreachable origin gives a 502.

### Other hosts on the zone

The Worker route `*.globalhost.ai/*` catches every host, and the Worker 404s anything that isn't a preview. When a non-preview host lands (e.g. the PWA at `app.globalhost.ai`), carve it out with a more specific route: one with no Worker, or one to that host's own Worker. A Workers custom domain alone is not enough; the wildcard route still wins (`mcp.globalhost.ai` needed `mcp.globalhost.ai/*`). Otherwise this router will shadow it.

The previews' Access application covers `*.globalhost.ai`, so a non-preview host also needs its own, more specific Access application. `mcp.globalhost.ai` has one with a bypass policy, because the MCP server authenticates callers itself (`infra/factory/src/previews.ts`). `ship.globalhost.ai` is a DNS-only CNAME to GitHub Pages, so neither Access nor this Worker sees it.

The public landing page (`packages/site`) is on the apex, which neither this Worker's route nor the previews' Access application matches (`*.globalhost.ai` doesn't include `globalhost.ai`). `www.globalhost.ai` does match both, so the site Worker takes it with the route `www.globalhost.ai/*` and a bypass Access application (Pulumi flag `site`, `infra/factory/src/site.ts`), and only redirects it to the apex.

`app.globalhost.ai` gets its own Cloudflare Access application, with a separate AUD (`ghostApp`, `infra/factory/src/ghost-app.ts`, ADR-0030), and its Worker's route `app.globalhost.ai/*` (`packages/app/wrangler.jsonc`). A preview-application JWT travels to Cloud Run next to untrusted code, so it must never be accepted by anything else: a separate AUD means a replayed preview JWT fails there.

## The service map

Routes come from one plain-text Worker variable, `PREVIEW_SERVICES`, set by Pulumi:

```json
{ "numu-know-web": "numu-know-web-preview-414694776649.us-central1.run.app" }
```

The key is `<product>-<part>`. The value is the base host of that part's `<part>-preview` Cloud Run service, in either form:

- new deterministic URL: `^[a-z0-9-]+\.[a-z0-9-]+\.run\.app$` (`<service>-<project-number>.<region>.run.app`)
- old URL: `^[a-z0-9-]+-[a-z0-9]+\.a\.run\.app$`

Values that already contain a `---` tag are rejected. Invalid entries are dropped. If the variable is missing or isn't a JSON object, the map is empty and every request 404s, so a bad value fails closed. The map is parsed once per isolate into a `Map` of the JSON's own keys that match `<product>-<part>`, so a key like `__proto__` or `constructor` can't resolve to an inherited value.

### Why routing needs no KV

Tagged revision URLs are fixed once you know the service's base host. So the Worker can work out the origin for any PR from a static map that changes only when a product or part is added. The preview workflow doesn't write any routes, which keeps a Cloudflare API token out of product CI. Teardown is just removing the Cloud Run tag: after that, the same URL gets Cloud Run's 404. (The guest path reads share records from KV, but never routes from them.)

### Why the origin is validated

The Worker sits behind Access on a wildcard route, so anything it fetches is reachable by an authenticated session with the owner's credentials attached (cookies, the Access JWT). If it followed an arbitrary host, it would become an open proxy, and a bad map value could send the owner's Access JWT to a third party. So the origin host is built only from:

1. a public hostname that matched the strict pattern, and
2. a base host that is provably a `*.run.app` Cloud Run URL.

No path, port, userinfo or scheme ever comes from configuration.

## Worker previews (ADR-0035)

A part listed in `PREVIEW_WORKERS` is previewed as a Cloudflare Worker Preview, not a Cloud Run revision.
`<product>-<part>-pr-<n>.globalhost.ai` goes to `pr-<n>-<worker>-preview.<subdomain>.workers.dev`: the PR number from
the host, the rest from the binding, each matched against a closed pattern. There is no `-dev` host for such a part.

That origin has no `access-guard` behind it, so the router is the check:

- on the owner host it verifies the `Cf-Access-Jwt-Assertion` header against the team's keys and the owner
  application's AUD (`OWNER_ACCESS_AUD`), and answers 403 without sending anything otherwise;
- on the guest host it decides as for any other guest host (Access JWT, then a share record), without a hop header,
  which only the guard reads.

Then it removes every `Cf-Access-*` header and the Access cookies, and adds the service token for that Worker's
previews. The preview's own Access application admits that token and nothing else, so the `workers.dev` address
answers nobody directly. Access takes the token's headers off before the preview's code runs and puts its own JWT and
session cookie in their place; that session opens only previews of the same Worker, and the router drops the cookie
from the response. The Worker needs the `global_fetch_strictly_public` compatibility flag to reach a `workers.dev`
address in its own account.

A part in both maps, a malformed entry, an entry without a secret, or a host that isn't a `-preview` Worker serves
nothing (404). WebSocket upgrades are refused (501): a 101 response can't be filtered, and Access's session cookie
for the preview application must not reach a visitor.

The hourly cleanup doesn't probe a Worker part's share records (there is no guard health path to ask), so such a
record lasts until it expires or is revoked, not until its PR closes. The preview workflow's teardown will remove
them.

## Guest hosts (ADR-0026)

A shared PR is also reachable at `<product>-<part>-pr-<n>-share.globalhost.ai`, behind its own static guest Access application (one-time PIN only). On such a host the Worker:

1. verifies the `Cf-Access-Jwt-Assertion` JWT itself: RS256 under the team's keys (`https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, cached 5 minutes per isolate; an unknown `kid` refetches at most every 30 s, and a failed fetch isn't retried for 10 s), `iss` `https://<ACCESS_TEAM_DOMAIN>`, an `aud` that includes `GUEST_ACCESS_AUD` (so the owner application's JWT is refused here), and `exp`/`nbf` with 60 s skew. The email comes from the JWT's `email` claim, never from a header: a non-ASCII email is refused, and only ASCII letters are lowercased (so the Kelvin sign U+212A can't fold to `k`);
2. reads `v1:<host>:<email>` from `SHARES` and verifies the record exactly as core's `verifyShareRecord` does (`packages/core/src/share.ts`; a test holds the two equal on shared vectors): the ship passkey's WebAuthn assertion (EC P-256 only, RP ID and origin `ship.globalhost.ai`, no frame, UP and UV) over the challenge recomputed from the record, the configured epoch, `exp` not passed, `iat` at most 5 minutes ahead, `exp − iat` ≤ 30 days (the cap on a share that otherwise lasts until its PR closes; owner, 2026-12-03), every host naming the record's PR and a product of the record's repo (`PREVIEW_REPOS`), the requested host among them, and the email equal to the JWT's. A verified result is cached per isolate for at most 60 s (never past `exp`); failures aren't cached;
3. with no valid share, answers `403` with fixed text. The email is never echoed or logged;
4. otherwise forwards exactly like an owner request to the same tagged origin, plus one header:

   ```
   x-globalhost-share: v1.<b64url(email)>.<exp>.<b64url(Ed25519 signature)>
   ```

   The signature is over `shareHopMessage(originHost, email, exp)`: the lines `globalhost-share-hop:v1`, the origin host (`pr-<n>---<service host>`), the email and `exp` (now + 60 s), joined by `\n` with no trailing newline. `access-guard` verifies it with the public half, so a guest JWT alone opens nothing on `*.run.app`, and an assertion for one revision fails on every other. Any client-sent `X-Globalhost-*` is stripped first, on every host.

Owner hosts are unchanged: no JWT check, no KV read, no hop header.

### Share records in KV

| Key | Value | Written by |
|---|---|---|
| `v1:<guest host>:<email>` | JSON share record (core's `ShareRecordSchema`): `{ v: 1, epoch, repo, pr, hosts, email, iat, exp, nonce, assertion: { credentialId, authenticatorData, clientDataJSON, signature } }`, KV expiry `exp` | the MCP Worker after the owner confirms on the share page (`ship.globalhost.ai/share/`, stage 3) |
| `e1:<email>` | JSON array of that email's guest hosts, KV expiry the latest `exp` | the MCP Worker, after writing the records; it must merge into the existing array, never overwrite it |

The `e1:` index exists only so the evaluator's login call can find an email's records without listing every key; it grants nothing by itself, because each listed host's record is verified in full.

### External Evaluation (`share-eval.globalhost.ai`)

The guest application's policy calls this endpoint (ADR-0026 §2, gate results). It needs a bypass Access application, like `mcp.globalhost.ai`.

- `GET /keys` returns `{ keys: [<public JWK>] }`: the RS256 key from `EVAL_SIGNING_KEY`, `kid` its RFC 7638 thumbprint. Without a usable key, `503`.
- `POST /` with `{ "token": "<Access's signed JWT>" }`: the token is verified against the team's keys (RS256, `exp`, `nbf`). An unverifiable token, or one without a string `nonce`, gets `400` and no answer. Otherwise the answer is `{ "token": <RS256 JWT { success, nonce, iat, exp: iat + 60 } with kid> }`, where `success` is true only if the call's `aud` includes `GUEST_ACCESS_AUD`, `identity.email` (lowercased) is a plain address, and:
  - `request_url` names the application's pattern `*-share.globalhost.ai` (the login call): some host listed in `e1:<email>` has a record that passes the full check;
  - `request_url` names a guest host (the host call): that host has a record for that email that passes the full check;
  - anything else: false.

### Hourly cleanup (`scheduled`)

1. Lists every `v1:` record (paging through KV) and deletes only records that can never verify again, whatever the config: a malformed key or record, a key whose host or email isn't the record's, `expired`, `bad-times`, `too-long`, `host-wrong-pr`, and `stale-epoch` only when the record's epoch is below the configured one (the owner raised it). A record that fails for a reason a deploy could cause (`unknown-credential`, `bad-signature`, `unsupported-key-type`, `host-wrong-repo`, a lowered epoch, `iat-in-future`, ...) is kept and counted as `unverified`. The router still refuses it, so a typo in `SHIP_PASSKEYS` or `PREVIEW_REPOS` locks guests out until it's fixed, but doesn't wipe their shares. For each valid record it asks `https://pr-<n>---<service host><GUARD_HEALTH_PATH>` (default `/__guard/healthz`, at most 35 probes a run, one per origin). Only an HTTP 404 (Cloud Run's answer for a removed tag) deletes the record; any other answer or error keeps it. A circuit breaker stops a wrong base host from emptying KV: if at least 3 tags are probed and more than half answer 404, no record is deleted for a probe that run. Then each `e1:` index loses the hosts whose record is gone (deleted this run, or absent). The index is written only when a host is dropped, and it is re-read just before the write, as is each dropped host's record, so a host the MCP Worker merged in meanwhile (record first, then index) survives.
2. With `SEAT_TOKEN`, lists every Zero Trust user (`GET /accounts/<ACCOUNT_ID>/access/users`, paged) and frees the seat (`PATCH /accounts/<ACCOUNT_ID>/access/seats`, `access_seat` and `gateway_seat` false) of each seated user whose lowercased email isn't in `OWNER_EMAILS` or `KEEP_EMAILS` and who has no verified share. It skips the whole step on any error, a partial KV or users listing, a total that changes between pages, a malformed `OWNER_EMAILS`/`KEEP_EMAILS`/`ACCOUNT_ID`, or when no owner email is among the users. `SEAT_CLEANUP` is `dry-run` unless it is exactly `apply`; a dry run reports how many it would free. `SEAT_CLEANUP` governs only this step: record and index deletion (step 1) always runs.

Without the record-verification bindings (`SHARES`, `SHARE_EPOCH`, `SHIP_PASSKEYS`, `PREVIEW_REPOS`) the cron deletes nothing and frees nothing. It logs one JSON line of counts, never an email or token.

### Bindings

All set by Pulumi. Only `PREVIEW_SERVICES` matters for owner hosts of Cloud Run parts. A missing or malformed guest binding closes the guest path: every guest host 403s and the evaluator answers false (or 503 without its key); owner hosts are unaffected.

| Binding | Kind | Value |
|---|---|---|
| `PREVIEW_SERVICES` | var | JSON `{ "<product>-<part>": "<base host>" }` |
| `SHARES` | KV | the `globalhost-preview-shares` namespace |
| `SHARE_HOP_KEY` | secret | Ed25519 private key, base64 of the PKCS#8 DER (`@pulumi/tls` `PrivateKey` `ED25519`: the PEM body of `privateKeyPemPkcs8` without its armor lines) |
| `GUEST_ACCESS_AUD` | var | the guest Access application's AUD tag |
| `ACCESS_TEAM_DOMAIN` | var | `<team>.cloudflareaccess.com` |
| `SHARE_EPOCH` | var | non-negative integer; raising it ends every share |
| `SHIP_PASSKEYS` | var | JSON array of `{ id, jwk }`, as core's `OwnerPasskeySchema` and the MCP Worker's `SHIP_PASSKEYS`; only EC P-256 keys verify |
| `PREVIEW_REPOS` | var | JSON `{ "<product>": "<owner>/<name>" }` |
| `EVAL_SIGNING_KEY` | secret | RS256 private key as a JWK (JSON) |
| `OWNER_EMAILS` | secret | JSON array of the owner's emails (secret only to keep them out of the dashboard; read like a var) |
| `KEEP_EMAILS` | secret | JSON array of other emails never to free (optional; secret like `OWNER_EMAILS`) |
| `SEAT_TOKEN` | secret | API token with exactly Access: Users Read and Zero Trust: Seats Write (optional) |
| `SEAT_CLEANUP` | var | `dry-run` (default) or `apply`; seat step only |
| `ACCOUNT_ID` | var | the Cloudflare account ID |
| `GUARD_HEALTH_PATH` | var | optional, default `/__guard/healthz` |
| `PREVIEW_WORKERS` | var | JSON `{ "<product>-<part>": { "host": "<worker>-preview.<subdomain>.workers.dev", "clientId": "<id>.access" } }` (Worker previews) |
| `PREVIEW_WORKER_SECRETS` | secret | JSON `{ "<product>-<part>": "<client secret>" }`, the service tokens' secrets |
| `OWNER_ACCESS_AUD` | var | the owner preview Access application's AUD tag (Worker previews) |

The cron trigger is hourly (`0 * * * *`).

## Develop

```
pnpm --filter @globalhost/preview-router build typecheck test
```

Tests run in Node with a fake `fetch` and a fake KV (`handle(request, env, fetchImpl, now)` and `runCleanup(env, fetchImpl, now)` are exported), with no miniflare. `test/core-parity.test.ts` holds the share logic equal to core's.
