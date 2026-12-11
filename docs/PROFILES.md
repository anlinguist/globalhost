# globalhost — Profiles

> Status: draft for approval (2026-10-27).

> **Profiles describe the shape of a deliverable, not its stack** (ADR-0010). They define how a part is verified, what its preview gives the owner, and how it reaches users. Database, auth, email, analytics and other vendor choices belong to the product (`docs/product/STACK.md`) and to integrations. Any facet below can be overridden per part in `factory.yaml`, and `profile: custom` lets a repo supply its own `verify`/`preview`/`release` commands.

A **part** is a deployable unit in a product repo (`apps/web`, `apps/extension`, `apps/api`, or the whole repo for adopted single-app repos). Every part has exactly one **profile**. A profile packages everything type-specific so the core never branches on project type.

## 1. Profile interface

Profiles are npm packages under `packages/profiles/<id>` exporting a `Profile` object. The core discovers them by id from `factory.yaml`.

```ts
// packages/core/src/profile.ts (abridged; the file is authoritative)
export interface RepoSnapshot {
  readonly files: readonly string[];                   // repo-relative file paths at one commit
  readFile(path: string): Promise<string | undefined>;
}
export interface Detection<Cfg> { confidence: number; evidence: string[]; suggestedConfig: Cfg }
export interface PartCtx<Cfg, D> { name: string; path: string; config: Cfg; detection: D }

export interface Profile<Cfg = unknown, D extends Detection<Cfg> = Detection<Cfg>> extends ProfileDescriptor {
  id: string;                         // "web-app", "chrome-extension", "service", "npm-package", ...
  version: string;
  configSchema: z.ZodType<Cfg>;       // validates parts[].config in factory.yaml (synchronous)

  /** Assessment: how confident is it that this path is this kind of part? */
  detect(repo: RepoSnapshot, path: string): Promise<D>;  // profiles may extend Detection with typed facts

  /** Files rendered into the product repo by `globalhost install` (and new-project template). */
  scaffold: {
    template?: TemplateRef;           // full template for new projects
    install: FileTemplate[];          // CI workflow fragments, test harness config, Renovate rules
  };

  /** Mounted into every agent run touching this part. */
  skills: SkillRef[];                 // e.g. { name: "web-app", path: "skills/web-app" }

  /** The `limited` network environment agent runs use (ADR-0011); package registries are always allowed. */
  environment: { name: string; allowedHosts: string[] };

  /** Repo-specific text for the run's task message: commands to install, verify and smoke-test.
   *  Built from owner-authored config and fixed strings only, never repo content. */
  guidance(part: PartCtx<Cfg, D>): string;

  /** Optional. Tool versions the part asks for (e.g. node from .nvmrc), read from a snapshot of the run's BASE
   *  commit (a review's base branch tip), as core's generic Toolchain: tool id → canonical range + source file + check/install commands. */
  toolchain?(repo: RepoSnapshot, part: { name: string; path: string }): Promise<Toolchain>;

  /** Verification contributed to CI; fails closed. */
  verify: {
    steps(part: PartCtx<Cfg, D>): VerifyStep[];  // {id, run, env?, needs?, artifacts?, image?}
    localSubset: string[];            // step ids the runner executes before publishing
  };

  /** Optional. The acceptance-tests-first check (P2-02, ADR-0029): part-relative test-file globs, the install and
   *  test commands, and repo-relative `runnerFiles` globs (everything that decides what those commands run; must be
   *  unchanged at the PR head). Built from config and detection at the PR's base commit; undefined = no test command. */
  testsFirst?(part: PartCtx<Cfg, D>): { testGlobs: string[]; install: string; test: string; runnerFiles: string[]; binDirs?: string[]; env?: Record<string, string> } | undefined;

  /** What the owner receives on the PR. */
  preview: PreviewContract<Cfg>;

  /** How it reaches users. Adapter is chosen per part in factory.yaml. */
  release: {
    defaultAdapter: string;
    allowedAdapters: string[];
  };

  guardrails: {
    immutable: string[];              // part-relative globs agents can never change; the validator scopes them to the part
    checks: Guardrail[];              // evaluated checks below; Phase 2, empty until then
  };

  // Later: infra?: { component: string; inputs: (cfg: Cfg, env: Env) => Record<string, unknown> };
}

export interface PreviewContract<Cfg> {
  kinds: Array<"url" | "artifact" | "screenshots" | "gif" | "api-docs">;
  /** Output names other parts can bind to (composite previews), e.g. ["url"] */
  outputs: string[];
  /** Input names this part accepts as bindings, e.g. ["API_URL"]; factory.yaml may bind only these */
  inputs: string[];
  /** false when hosted previews run outside the product's `environments` (worker, ADR-0035); default true */
  needsEnvironments?: boolean;
  build(ctx: PreviewCtx<Cfg>): Promise<PreviewResult>;   // runs in PR workflow
  teardown(ctx: PreviewCtx<Cfg>): Promise<void>;
}

export interface Guardrail {
  id: string;                          // "manifest-permissions", "openapi-breaking", ...
  paths: string[];                     // globs that trigger evaluation
  evaluate(diff: DiffCtx): Promise<GuardrailResult>; // pass | needsApproval(reason, subjects?) | fail(reason, subjects?)
  approvalLabel: string;               // e.g. "approved:permissions"
}
```

**How the runner uses a profile for a run** (P1-06): build the registry the same way the CLI does (`createRegistry<Profile, DeployAdapter>([webApp, ...], [...])`), take the part from the validated `factory.yaml`, then `profile = registry.profile(part.profile)`, `detection = await profile.detect(snapshot, part.path)`, and `profile.guidance({ name, path, config: part.config, detection })` → `startRun({ guidance })`. The session's environment is `profile.environment`, and `profile.skills` are mounted. Detection facts that reach guidance come from fixed sets (framework, package manager), so the guidance carries no untrusted repo text.

**Toolchain versions** (P2-01): the dispatcher passes the parts' `profile.toolchain` hooks to the runner as one resolver (`profileToolchain`, parts merged in `factory.yaml` order; the first part wins a disagreement, with a note). The runner calls it on a snapshot of the run's base commit read from the object store (`gitSnapshot`: regular files only, 512 KiB cap, UTF-8): the builder's start commit, a resumed builder's stored base, and for a review the base branch tip (the PR's pull_request CI runs on the merge ref, base tip + head, so that's the config it used, and the head can't steer it by choosing an old branch point). Never a PR head, so a PR can't change the versions it is built or reviewed with. Range syntaxes are converted into core's canonical grammar (`packages/core/src/toolchain.ts`: `20`, `>=20 <23`, `20 || 22`); anything else (aliases like `lts/*`, expressions, junk, ranges no version satisfies such as `^20 ^21`) is skipped with a fixed-text note. The task message states each version, how to check it and how to get it in the sandbox (registry-only installs); the agent reports what it used in `report.json` `toolchain`, and the harness records `run.json` `toolchain` and a problem line per mismatch (a note only: no escalation). Shared detectors live in `packages/profiles/toolchains` (`@globalhost/profile-toolchains`, not a profile): `detectNode`, which follows what the product's CI runs: `actions/setup-node` `node-version` in `globalhost-ci.yml` when it is a version (exact or partial, not a range) → that step's `node-version-file` (its path is repo content, so it's named only as the workflow in the source and notes) → `.nvmrc`/`.node-version` in the part dir then parents → `package.json` `engines.node`, `detectBun` (`packageManager: bun@x.y.z` → `engines.bun`), `detectPython` (`.python-version` → `pyproject.toml` `requires-python`) and `detectUv` (`[tool.uv] required-version` → `uv.toml`). `web-app` uses node, plus bun when the part's package manager is bun; a Python profile adds python and uv. Version sources the harness doesn't read (`volta.node`, `.tool-versions`) are noted. `service` uses python and uv for Python parts. `uv python install` downloads from GitHub releases (not a package registry), which its environment doesn't allow, so a part needing a Python the sandbox (Ubuntu 24.04, Python 3.12) lacks is reported, not fixed (§4.3).

**Acceptance tests first** (P2-02, ADR-0029): the installed `globalhost-tests-first.yml` job (check `globalhost/tests-first`; no secrets, `contents: read`, a token only checkout gets) runs `globalhost dispatch tests-first`. It reads `factory.yaml` and each part's `testsFirst` at the PR's base commit, takes the PR's first commit (oldest on the head's first-parent chain that the base can't reach) and requires that every file it changes matches the test globs of the most specific part containing it (files of parts without `testsFirst` are out of scope) and that it adds or changes at least one, that the head still has those tests, and that the part's `runnerFiles` are identical at the merge base and the head (`runner-changed` otherwise, so a head can't rewrite the runner to pass). Then, for each part whose tests changed, it runs install + the base's test command on the PR's merge base with only the first commit's test changes applied (must fail), on the plain merge base (must pass, or the failure proves nothing) and on the PR head (must pass). Reports are fixed text per code (core `tests-first.ts`) plus `safePath`'d paths. It reports and doesn't block. The test runner and globs are the profile's; core names neither.

Rules:
- **Core never imports a profile.** Enforced by a lint rule (`no-restricted-imports`) in `packages/core`.
- Verify steps are rendered into a profile-specific reusable CI job; the core CI job (`typecheck`, `lint`, `test`, `guardrails`) is identical for all repos.
- Guardrails run as a single `globalhost/guardrails` check. `needsApproval` adds `needs:owner-approval` and fails the check until the owner applies the guardrail's `approved:*` label on the current head SHA (approval is invalidated by new pushes).
- The engine (`packages/core/src/guardrails.ts`) fails closed: a guardrail that throws, hangs, returns something invalid or has a bad definition is `fail`, and no label clears a `fail`. Each guardrail needs its own approval label, since a label clears only its own guardrail. Keep `reason` fixed prose and put anything quoted from the repo in `subjects`; the engine strips one and encodes the other, so results are safe to post.
- Adding a profile = adding a package + registering its id. No core change. Example future profiles: `npm-package` (release: `npm` adapter with provenance), `cli`, `mobile-expo` (Bibliacra RN), `static-site`.

## 2. Preview contract & composite repos

Each part declares preview inputs/outputs. The PR preview workflow builds a DAG from `factory.yaml` `dependsOn` and resolves bindings:

```yaml
parts:
  api:       { path: apps/api, profile: service }
  extension:
    path: apps/extension
    profile: chrome-extension
    dependsOn: [api]
    preview:
      bindings: { API_URL: "${parts.api.preview.url}" }
```

Order: `api` preview deploys first → its `url` output is injected as `API_URL` when building the extension zip → the PR gets one comment with the API URL, the API reference, the extension zip, and screenshots of the extension running against *that* API.

A binding is exactly one `${parts.<part>.preview.<output>}` reference. Its key must be one of the consumer profile's `inputs`, the referenced part must be in `dependsOn`, and the output must be declared by the provider's profile (FACTORY-YAML.md §3.5.1). Validation uses the profile's descriptor fields (`configSchema`, `preview.kinds/outputs/inputs/needsEnvironments`, `release.allowedAdapters`), which `Profile` extends.

Only parts whose paths (or dependencies' paths) changed are rebuilt; unchanged providers reuse the dev deployment's outputs.

Artifact hosting for previews:
- **URLs**: `https://<product>-<part>-pr-<n>.globalhost.ai` behind Cloudflare Access (ADR-0007).
- **Screenshots/GIFs**: committed to an orphan branch `globalhost-artifacts` under `pr-<n>/` and linked in the PR comment (renders in GitHub for anyone with repo access; pruned on PR close). Seed data only, so public repos are fine.
- **Build artifacts (zips)**: GitHub Actions artifact (link in comment), retention 14 days.

## 3. Deploy adapters

Release and hosted-preview mechanics are adapters, so a part can keep its existing target.

```ts
export interface DeployAdapter<Cfg = unknown> extends AdapterDescriptor {
  id: string;
  configSchema: z.ZodType<Cfg>;
  capabilities: { preview: boolean; canary: boolean; rollback: boolean; asyncGate: boolean };
  preview?(ctx: PreviewCtx, cfg: Cfg): Promise<PreviewResult>;
  release(ctx: ReleaseCtx, cfg: Cfg): Promise<ReleaseHandle>;
  status(handle: ReleaseHandle): Promise<ReleaseStatus>;   // polled by watcher for async gates
  rollback?(handle: ReleaseHandle): Promise<void>;
  // What the deploy runs with prod credentials (ADR-0015 §9), as repo-relative globs. A prod part whose adapter leaves
  // this out, throws or returns no globs trips a trigger on every PR. The set covers what runs with those credentials;
  // an adapter whose build and deploy aren't split (ADR-0015 §9) can't vouch for code that runs during its build.
  releaseExecutionSet?(part: { name: string; path: string }, cfg: Cfg): { globs: string[] };
}
// ReleaseHandle = { adapter, sha, data: Record<string, string> }: plain JSON recorded on GitHub, no credentials.
// ReleaseStatus = { state: pending | running | succeeded | failed | cancelled | unknown, detail, url? }.
```

Adapters that call cloud APIs take their credentials as an injected provider (`createXAdapter({ accessToken })`); the instance the CLI registers for validation has none.

| Adapter | Use | Notes |
|---|---|---|
| `cloud-run` | factory-managed Cloud Run service (Pulumi component) | canary via traffic split, auto-rollback (P4) |
| `cloud-run-existing` | existing service not in Pulumi | `gcloud run deploy` with the release SA |
| `cloud-build-trigger` | existing Cloud Build trigger on push (numu-know today) | observe-only: waits for build, reports status; zero change to deploy. `globalhost dispatch observe` (ARCHITECTURE §2.7) comments ✅/❌ on the PR and issue and closes the issue once the merged commit is confirmed live on the configured `cloudRun` service, not merely built (ADR-0019; App-opened factory PRs only; only the pushed head commit's PR; polling up to 30 min uses Actions minutes on private repos) |
| `gce-vm-pull` | an app on a small GCE VM with a local disk (`related`; ADR-0022 §8–12, `packages/adapters/gce-vm-pull`) | renders its own `globalhost-release.yml` and `deploy/`. Jobs: `verify` (owner merge), `build` (no identity or secrets; packs the build output and runtime `node_modules`), `publish` (environment `release`; runs no product code; signs `{repo, sha, sha256, seq, previous}` with two Cloud KMS keys, P-256 and SLH-DSA, as `<product>-release`, refuses a commit that isn't a descendant of the last release, uploads `releases/<sha>/` create-only, then moves `current.json` against its generation), `observe` (polls the public `GET /api/health` → `{"commit":"<sha>"}` until it reports the merged commit; fails after 15 min). The VM's puller (`deploy/globalhost-pull.mjs`, systemd timer, every minute) verifies both signatures (it needs Node 24 LTS for SLH-DSA), the repo, SHA, tarball hash and a rising `seq`. It then switches `current` and restarts the app. If health doesn't report the new commit within 60 s it rolls back once and lists the SHA in `bad-releases`. Release set: the workflow and `deploy/**`. The VM side needs the app to report `GLOBALHOST_RELEASE_COMMIT` from its health endpoint |
| `cloud-run` | a containerized app on Cloud Run (ADR-0033, `packages/adapters/cloud-run`; numu-know's target, not adopted yet) | renders its own `globalhost-release.yml`. Jobs: `verify` (owner merge), `build` (no identity, secrets, variables or environment; docker buildx with a digest-pinned BuildKit exports a single-platform OCI layout and its digest), `deploy` (environment `release`; runs no product code; verifies the layout against the digest, pushes exactly those bytes to Artifact Registry as `<product>-deploy`, creates a tagged 0% revision, probes `health.path` for `{"commit":"<sha>"}`, moves traffic through `rollout.steps` with a soak and probes at each, and on any failure puts 100% back on the previous revision; refuses a commit that isn't a descendant of the serving one), `observe` (read-only: 100% on a ready revision labelled with the commit, running a digest of `image`). Release set: the workflow. Declares all three ADR-0015 §9 guarantees unless `rollout.steps` is `[100]` |
| `cloud-run-job` | jobs/workers (+ Cloud Scheduler) | |
| `cloudflare-workers` | a Cloudflare Worker, with or without static assets (ADR-0035, `packages/adapters/cloudflare-workers`) | renders its own `globalhost-release.yml`. Jobs: `verify` (owner merge), `build` (no identity or secrets: npm build, then the product's Wrangler as a dry run that bundles the Worker), `deploy` (environment `release`, as `<product>-worker-release`; runs no product code: rebuilds the Wrangler configuration from an allowlist of keys, refuses a build output that could steer Wrangler, reads a token scoped to that one Worker from Secret Manager, uploads a version with the factory's pinned Wrangler and deploys it; the previous version goes back if the Worker doesn't report the commit), `observe` (polls the public `GET /api/health` → `{"commit":"<sha>"}` for up to 5 min, no cloud identity). The token can't change routes or custom domains; the owner applies those by hand. Release set: the workflow and every Wrangler configuration name in the part's directory. Split and auto-rollback, no staged rollout, so no L3. Previews (stage 3) don't exist yet |
| `chrome-web-store` | CWS item | upload → trusted testers → publish with staged rollout %; async gate |
| `edge-addons` | Edge Add-ons API | async gate |
| `firefox-amo` | AMO via `web-ext sign` | async gate; listed/unlisted |
| `safari-manual` | Xcode/App Store | produces checklist + artifacts; owner completes |
| `npm` | packages/CLIs | provenance, `next` dist-tag then promote |
| `manual` | anything else | posts a release checklist issue |

**Owner-merge check for any adapter (ADR-0022 §1).** An adapter whose release job signs or deploys runs `packages/action` with `step: verify-owner-merge` and `owner-ids` (the owners' GitHub user IDs, written in the workflow file) first, with a `GITHUB_TOKEN` that has `contents: read` and `pull-requests: read`. It fails the job unless the pushed commit is the merge commit of a PR an owner merged into the default branch (ARCHITECTURE §2.7). It's the only thing between a direct push to a free private repo's default branch and prod. It runs only on a `push` event. Run it in its own job, and make the signing or deploying job `needs:` it and be the first job to check out or build. Hard-code `owner-ids` in the workflow file, never `${{ vars.* }}`: a repo variable can change without a reviewed PR, a workflow file can't. It doesn't stop a rollback to an older owner-merged commit; the adapter has to refuse a commit that isn't a descendant of its last release. `gce-vm-pull` runs it as the release workflow's first job, which both build and publish `needs:`. Its signer and VM puller refuse a commit that isn't a descendant of the last release. `cloud-build-trigger` only observes a deploy it doesn't control, so numu-know's release path doesn't change.

A part may list several release targets (e.g. an extension shipping to Chrome, Edge, Firefox). The owner changes targets by telling the factory ("also ship to Firefox"), which results in a PR to `factory.yaml` — never a silent change.

## 4. Initial profiles

### 4.1 `web-app`

| Facet | Definition |
|---|---|
| Detect | `next`, `vite`, `remix`, `astro` deps; `app/`/`pages/`/`src/` with HTML entry; Dockerfile serving HTTP |
| Skill | `skills/web-app`: routing conventions, accessibility checklist, design-system doc usage, how to write Playwright acceptance tests first |
| Verify | `typecheck`, `lint`, unit tests; Playwright e2e against the preview URL (or local `next start` in CI); `toHaveScreenshot` visual regression with baselines in repo, generated in the pinned Playwright container for determinism |
| Preview | `url` + `screenshots` (key routes from config, desktop + mobile viewport) |
| Release | default `cloud-run` (canary: 10% tagged revision → watch error rate 10 min → 100%, else roll back); adopted repos: `cloud-build-trigger` / `cloud-run-existing` |
| Guardrails | `visual-baseline` (baseline image changes need `approved:visual`), `dependency-change` (`approved:deps`; shared in `packages/profiles/toolchains`), `env-surface` (new `NEXT_PUBLIC_*`/public env vars need approval), `auth-config` (changes to auth/middleware paths) |
| Data | previews use the dev project's DB/Firestore with seed data |
| Config | `routes` to screenshot (the builder may add up to 6 per PR with `targetRoutes` in its report: plain paths matching `^/[A-Za-z0-9/_.~-]{0,100}$`, no `..` or `//`; 10 shot in all), `port`, `previewEnv` (non-secret build/runtime env), `seed` command, `install` (overrides the lockfile-derived install, e.g. `npm ci --legacy-peer-deps` for numu-know); `buildArgs` later |

**v0 (P1-03)** implements detect, the skill, verify (install, typecheck, lint, test, build, Playwright smoke with screenshots), guidance and the preview contract's shape. `preview.build`/`teardown` throw until P1-11. Release allows only `cloud-build-trigger` until `cloud-run` exists. Guardrails: `immutable` (files or directories named `.env` or `.envrc` with at most one more character, or starting `.env.`, `.env-`, `.env_` or `.envrc.`, at any depth in the part, `.env.example` included); `visual-baseline` and `dependency-change` are in `checks` since P2-03, and the others above arrive in Phase 2. Tests-first (P2-02) runs the part's `test` script text as read at the base (not `<pm> run test`, so the head can't redefine it), with the part's and its ancestors' `node_modules/.bin` first on PATH, after the usual install; test files are `*.test.*`, `*.spec.*`, `__tests__/`, `__mocks__/`, `__snapshots__/`, `test/`, `tests/` and `e2e/` at any depth. A part without a `test` script (numu-know today) isn't checked, and Playwright smoke tests aren't run, so acceptance tests that only the smoke step runs read as passing on the base.

### 4.2 `chrome-extension` (MV3; multi-store capable)

| Facet | Definition |
|---|---|
| Detect | `manifest.json` with `manifest_version: 3` (or build script emitting one); `chrome/`, `edge/`, `firefox/`, `safari/` build outputs (Readefine) |
| Skill | `skills/chrome-extension`: MV3 service-worker lifecycle, message passing, CSP, storage, cross-browser differences, privacy rules |
| Verify | build per target; Playwright (Chromium, persistent context with `--load-extension`) against `targetSites` from config — live sites read-only, plus locally served fixture snapshots for determinism; bundle secret scan; size budget |
| Preview | `artifact` (zip per target, with API URL bound from composite preview) + `screenshots`/`gif` of the extension on each target site |
| Release | per target adapter: `chrome-web-store` (upload → trusted testers → owner approves → publish with staged rollout %), `edge-addons`, `firefox-amo`, `safari-manual`. Store review is an async gate tracked by the watcher; result notifies owner |
| Guardrails | **`manifest-permissions` (hard):** any diff to `permissions`, `optional_permissions`, `host_permissions`, `optional_host_permissions`, `content_scripts[].matches`, `externally_connectable`, `content_security_policy`, `web_accessible_resources` → `needs:owner-approval` (`approved:permissions`), never auto-merge at any level. **`no-secrets-in-bundle` (fail):** scan built zip for keys/tokens/high-entropy strings; sensitive calls go through a backend part. **`identity-stable` (fail):** `key`, `browser_specific_settings.gecko.id`, store item IDs must not change. **`privacy-telemetry`:** error reporting must be opt-in/scrubbed, use an allowed endpoint, and fit the CSP |
| Config | `targets` (browsers), `targetSites`, `storeItems` (ids per store; non-secret), `rollout` |

### 4.3 `service` (APIs, jobs, workers)

| Facet | Definition |
|---|---|
| Detect | `express`, `@nestjs/core`, `hono`, `fastify`; Dockerfile exposing a port; `openapi.(yaml|json)` |
| Skill | `skills/service`: contract-first changes, expand/contract migrations, idempotent jobs, structured logging + OTel |
| Verify | unit; contract tests against the OpenAPI spec (spec generated or hand-written; responses validated); integration tests against an **ephemeral database** (Neon branch per CI run, or Firestore emulator for Firestore services — ADR-0002) |
| Preview | `url` behind Access + `api-docs` (rendered reference from the PR's spec, e.g. Scalar/Redoc static page served by the preview) |
| Release | `cloud-run` canary; jobs via `cloud-run-job` + Cloud Scheduler; adopted: `cloud-build-trigger`/`cloud-run-existing` |
| Guardrails | **`openapi-breaking`:** `oasdiff breaking` on every PR; breaking → `needs:owner-approval` and the PR must include a "Versioning plan" section (new version path or expand/contract schedule). **`migration-safety`:** destructive DDL (drop/rename/type narrowing) requires approval and a contract phase. **`dependency-change`** |
| Config | `openapi` path, `db` (neon/firestore/none), `jobs[]` with schedules, `healthPath` |

**v0 (P2-07, `packages/profiles/service`)** is the slice three products need now: detect, the skill, verify, guidance, tests-first and toolchain, for a Python uv service or a Node one. Nothing else in the table above is built yet.
- **Detect.** Python: `pyproject.toml` declaring an HTTP server (`fastapi`, `starlette`, `flask`, `django`, `aiohttp`, `uvicorn`, the MCP SDKs `mcp` and `fastmcp`, …) in a dependency array (`[project] dependencies`, optional dependencies, dependency groups or the older `[tool.uv] dev-dependencies`; other strings never count) (0.85), with `uv.lock` in the part or a parent (without one: −0.2). Node: `package.json` depending on `@nestjs/core`, `express`, `fastify`, `hono`, `koa`, … (0.8). Without a lockfile (Python or Node) the install step fails with a reason and tests-first skips the part until the owner sets `config.install` (and `config.test`); it never guesses `npm ci`. Package manager, scripts and TypeScript come from web-app's detection of the same directory, and a web framework dependency (Next, Vite, …) takes 0.5 off, so a frontend, or a web app with a custom server, stays web-app's. When both manifests are present, Python wins if it names a server.
- **Verify**, in order: install (`uv sync --locked --all-extras --all-groups`, since a tool may be declared in any group; or the Node lockfile install), typecheck (`mypy` or `pyright` through `uv run --locked` when declared; Node: the `typecheck` script or `tsc --noEmit`), lint (`ruff check`; Node: the `lint` script), build (`config.build`; Node: the `build` script), test (`uv run --locked pytest` when pytest is declared; Node: the `test` script). Build comes before the tests, since a test may need it (a bundled frontend). `config.env` is passed to build and test.
- **Config:** `install`, `build`, `test` (single-line command overrides) and `env` (non-secret, e.g. a fake-data flag; names that change how commands or tools load are refused: `PATH`, `HOME`, `ENV`, `BASH_ENV`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHON*`, `PYTEST_*`, `UV_*`, `NPM_CONFIG_*`, `BUN_*`, `PIP_*`, `VIRTUAL_ENV`; the tests-first step also sets its own `PATH`, `HOME` and `CI` after a profile's env). For example, a Python service whose test serves a Vite build: `build: "cd web && bun install --frozen-lockfile && bun run build"`, `env: { APP_FAKE_DATA: "1" }`.
- **Tests-first:** the install and build, then the test command as read at the base (for Node, the script's text, as web-app). Test files are `test_*.py`, `*_test.py`, `test/`, `tests/` (Node: web-app's globs). Runner files are web-app's plus Python's (`pyproject.toml`, `uv.lock`, pytest (`pytest.toml` included) and uv config, `conftest.py`, `sitecustomize.py`, `.pth`, a tracked venv), so a first commit that adds a `conftest.py` fails closed.
- **Network:** package registries only, like web-app (`allow_package_managers` covers PyPI). The guidance installs uv from PyPI with pip if it's missing; Python itself is the sandbox's.
- **Release:** `cloud-build-trigger` (default), or `cloud-run`. Not `gce-vm-pull` yet: it packs `node_modules` and runs `node`, so it fits only some Node services. A service on a VM (Rabbit) has no adapter yet, so it has no `release` entry.
- **Guardrails:** web-app's immutable env files and `dependency-change` (which already treats `uv.lock` and `pyproject.toml` as opaque).
- **Not built:** previews. The preview pipeline (§2, ARCHITECTURE §2.6) is a per-product workflow deploying a tagged Cloud Run revision behind `access-guard`; a service needs its own image, port and health path in that workflow, and a VM-hosted one doesn't fit it at all. Also not built: OpenAPI contract tests, `openapi-breaking`, `migration-safety`, ephemeral databases, jobs.

### 4.4 `worker` (Cloudflare Workers)

**v0 (ADR-0035, `packages/profiles/worker`):** detect, the skill, verify, guidance, tests-first and toolchain for a Cloudflare Worker, with or without static assets.

- **Detect:** a `wrangler.json`, `wrangler.jsonc` or `wrangler.toml` beside a `package.json`. Only file names are read, never the configuration's contents. A Python manifest in the same directory is ignored. A web framework with a Wrangler configuration (Next.js, Astro) still scores higher as `web-app`.
- **Commands and config:** a Worker is a Node package, so these are the `service` profile's Node ones: lockfile install, `typecheck`, `lint`, `build`, `test` scripts, the same `install`/`build`/`test`/`env` overrides, and the same tests-first check.
- **Skill:** `skills/worker`. An agent has no Cloudflare account and never runs a Wrangler command that calls Cloudflare.
- **Guardrails:** env files, `.dev.vars` and `.wrangler/` are immutable; `dependency-change`; `wrangler-config` (any change to, or new, `wrangler.json`, `wrangler.jsonc` or `wrangler.toml` needs `approved:worker-config`). The Wrangler files in the part's directory are also in the `cloudflare-workers` adapter's release execution set, which no label clears.
- **Tests-first:** the service check, with the Wrangler configuration pinned as a runner file.
- **Toolchain:** Node, plus Bun when the part uses it.
- **Release:** `cloudflare-workers` only.
- **Preview:** declared (`url`, `screenshots`) with `needsEnvironments: false`, so a Workers-only product needs no GCP `environments`; not built until ADR-0035 stage 3.

## 5. Profile-agnostic pieces (core)

Every repo, regardless of profile, gets: `globalhost.yml` dispatcher, core CI (typecheck/lint/test/guardrails + zizmor/actionlint), Renovate (grouped, weekly; its PRs always reach the owner, ADR-0015), CodeQL + secret scanning where available, `docs/product/` memory (SPEC.md, DESIGN.md, DECISIONS.md), and seed-data convention (`pnpm seed` against dev only).
