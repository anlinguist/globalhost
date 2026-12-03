# @globalhost/access-guard

The ingress container of every Cloud Run preview service (ADR-0007, ARCHITECTURE §2.6). Cloudflare Access sits in front of `*.globalhost.ai`, and a Cloudflare Worker proxies to the Cloud Run tagged revision URL, forwarding the `Cf-Access-Jwt-Assertion` header. The guard rejects any request without a valid Access JWT, then streams the request to the app container on `127.0.0.1`. Apps need no changes.

## The threat it closes

A Cloud Run service is reachable at its public `*.run.app` URL (including each tagged revision's `pr-<n>---…run.app` URL). Without the guard, anyone who learns that URL skips Cloudflare Access entirely. The guard makes that URL useless without a token that Cloudflare signed for our Access application.

It also keeps the Access credential away from the app. A preview runs agent-written code, which is untrusted, and the Access JWT is valid on every `*.globalhost.ai` preview. A preview that saw the token could replay it against other previews. So the guard verifies the token and then removes it.

## What it checks

On every request except the health path:

- exactly one `Cf-Access-Jwt-Assertion` header, at most 8 KiB;
- compact JWS with header `alg` exactly `RS256`. `none`, `HS*` (including HMAC keyed with the RSA public key), `PS*`, `ES*` and anything else are rejected. The verifier is RSA-SHA256 whatever the token says. Tokens with a `crit` header are rejected;
- `kid` names a key from `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` (RSA, at least 2048 bits);
- RSA-SHA256 signature over the header and payload;
- `iss` equals `https://<ACCESS_TEAM_DOMAIN>` exactly;
- `aud` (string or array) contains one of `ACCESS_AUD`;
- `exp` is present and not passed, and `nbf` and `iat` (when present) are not in the future, each allowing 60 s of clock skew.

An `aud` naming an owner audience is the owner path, and nothing more is checked, even if the token also names the guest audience (that extra AUD can't let through a token the owner AUD wouldn't).

## Guest path (ADR-0026 §6)

Closed unless both `GUEST_ACCESS_AUD` and `SHARE_HOP_PUBLIC_KEY` are set; with neither, the guest AUD isn't accepted at all and the guard behaves exactly as above. When open, a token whose only matching `aud` is the guest application's (`*-share.globalhost.ai`) passes only if all of these hold:

- the token has a non-empty string `email` claim;
- exactly one `X-Globalhost-Share` header, exactly `v1.<base64url email>.<exp>.<base64url signature>`: canonical unpadded base64url, the email printable ASCII (at most 254 characters), `exp` decimal Unix seconds with no sign or leading zero, a 64-byte signature, nothing else;
- exactly one `Host`, a bare DNS name (no port: Cloud Run and the router send none), compared lowercased;
- `exp` hasn't passed (60 s skew, as for the JWT) and is at most 120 s ahead (the router signs now + 60; the margin is for router clock skew);
- the signature is Ed25519, under `SHARE_HOP_PUBLIC_KEY`, over the UTF-8 text `shareHopMessage(host, email, exp)`: the lines `globalhost-share-hop:v1`, the lowercased `Host`, the header's email and `exp`, joined by `\n` with no trailing newline. The preview router signs the same message for the `pr-<n>---<service host>` it calls, so a hop for one revision fails on every other (another PR, the untagged URL, another service). `packages/preview-router` keeps an import-free copy of `shareHopMessage` that must match;
- the header's email equals the token's, both lowercased (A-Z only, so no Unicode folding).

Rejections log `guest_no_email`, `guest_no_hop`, `guest_multiple_hops`, `guest_bad_hop`, `guest_bad_host`, `guest_hop_expired`, `guest_hop_too_far`, `guest_bad_hop_signature` (which includes a hop made for another host, since the header doesn't carry the host) or `guest_email_mismatch`, never the email, token or header. The header is removed before the app with every other `X-Globalhost-*` header.

## Failures

Failures get `403 Forbidden` with a fixed body. The reason never appears in the response. It goes to a structured JSON log line (`{"severity":"WARNING","message":"request rejected","reason":"bad_audience",...}`) that never includes the token.

**Signing keys** are cached for 10 minutes. An unknown `kid` triggers a refetch (key rotation), but at most once every 30 s, and concurrent requests share one fetch, so a flood of made-up kids can't hammer the endpoint. If the keys can't be fetched, or the cache expires and the refetch fails, every request is rejected (fail closed).

## What the app receives

- Method, path, query and body unchanged. Bodies stream both ways with no buffering.
- `Host` as received (the `*.run.app` host), plus `X-Forwarded-Host`: the incoming `X-Forwarded-Host` if the Worker set one, else `Host`. Apps that need their public origin use this or `PUBLIC_ORIGIN`.
- Removed from the request: hop-by-hop headers (`Connection`, `Keep-Alive`, `TE`, `Transfer-Encoding`, `Upgrade`, `Proxy-*`, and any header named in `Connection`, except `Host`, `Content-Length` and `Transfer-Encoding`, which `Connection` can't remove), every `X-Globalhost-*` header (a namespace reserved for the factory), every `Cf-Access-*` header (the JWT, service-token `Client-Id`/`Client-Secret`, `Cf-Access-Token`, and `Authenticated-User-Email`, which a direct caller could forge), and every `CF_*` cookie (`CF_Authorization`, `CF_AppSession`, `CF_Binding`, ...). Other cookies are kept, and a `Cookie` header left empty is dropped.
- **Framing:** `Content-Length` is forwarded as-is. A chunked body is forwarded as chunked (the guard sets `Transfer-Encoding: chunked` itself). A request with both `Transfer-Encoding` and `Content-Length`, or a transfer coding other than plain `chunked`, gets 400. This keeps a body from being read upstream as a second, smuggled request.

Apps get no identity from the guard. A preview that needs a user signs in through its own dev auth (e.g. Firebase test users).

## What the client receives

- The app's status code with Node's standard reason phrase (the app's own phrase is never forwarded). A status outside 200-599, an unsolicited `101`, or headers Node won't send get `502`; the guard keeps running.
- Response headers minus hop-by-hop ones. `Set-Cookie` loses any `Domain=` attribute (cookies stay host-only, so a preview can't set cookies for `globalhost.ai`), and `CF_*` cookies from the app are dropped.
- `504` if the app hasn't sent response headers within 60 s (Cloud Run's request timeout covers the rest).
- `400` and `403` responses carry `Connection: close`, and the connection is closed after the response, so unread or pipelined bytes are never processed.

Timeouts: request headers must arrive within 10 s and the whole request within 30 s.

## Health path

`HEALTH_PATH` (default `/__guard/healthz`) is answered by the guard with `200 ok`, with no token required, so Cloud Run startup and liveness probes work. It is never proxied, and it says nothing about the app. Only an exact match on the path before `?` counts: `/__guard/healthz/../x`, `//__guard/healthz`, `/__guard/%68ealthz` and other near misses need a token like any other path.

## Single token path: no cookie

Only the `Cf-Access-Jwt-Assertion` header is accepted, never the `CF_Authorization` cookie. The Worker always forwards the header, so the cookie is never needed. One input path means one thing to get right, and accepting cookies on a `*.run.app` origin would invite CSRF-style questions we don't need to answer. A request carrying only the cookie gets 403.

## Not supported

- **WebSocket and other `Upgrade` requests** get `501 Not Implemented` before any auth or upstream contact. Previews serve production builds, which don't need dev-server HMR sockets. If an app needs WebSockets later, add authenticated upgrade proxying with tests.
- Absolute-form (`GET http://host/…`) and `*` request targets get 400. Request headers over 16 KiB get 431.

## Configuration

Read from the environment at startup. A missing or malformed value logs one `ERROR` line naming the problem and exits 1, so the revision never becomes ready.

| Variable | Required | Meaning |
|---|---|---|
| `PORT` | no (8080) | Port the guard listens on (Cloud Run's ingress port). |
| `UPSTREAM_PORT` | yes | The app container's port on `127.0.0.1`. Must differ from `PORT`. |
| `ACCESS_TEAM_DOMAIN` | yes | Zero Trust team domain, a bare host like `broken-haze-4579.cloudflareaccess.com`. The issuer is `https://<domain>`. |
| `ACCESS_AUD` | yes | One or more comma-separated Access application AUD tags (64 hex characters). |
| `HEALTH_PATH` | no (`/__guard/healthz`) | Absolute path without dot segments, query or percent-encoding. |
| `GUEST_ACCESS_AUD` | no | The guest Access application's AUD tag. Set with `SHARE_HOP_PUBLIC_KEY` or not at all; must not appear in `ACCESS_AUD` (that would let any signed-in guest open every preview directly). |
| `SHARE_HOP_PUBLIC_KEY` | no | The router's hop key: an Ed25519 public key as one SPKI PEM block (`-----BEGIN PUBLIC KEY-----`, as `@pulumi/tls` `publicKeyPem` writes it). Base64 DER, private keys and other key types are refused at startup. |

On `SIGTERM` the guard stops accepting connections, lets in-flight requests finish for up to 8 s (Cloud Run allows 10 s), then closes what's left.

## Build and run

No runtime dependencies: it uses only `node:http`, `node:crypto` and `fetch`.

```
pnpm --filter @globalhost/access-guard build typecheck test
docker build -f packages/access-guard/Dockerfile -t access-guard .   # from the repo root
```

The image is distroless Node 24, runs as `nonroot`, and contains only the compiled JS. Base images are pinned by digest.
