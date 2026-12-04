# ADR-0035: Ghost helpers: code investigator, web researcher, connectors

- Status: proposed
- Date: 2026-12-04
- Amends: ADR-0024 §2 (Ghost may have code run in a sandbox with no egress; it still never builds) and §6 (how connectors are built)
- Relates to: ADR-0011 (Managed Agents, repo bundles), ADR-0014 (WIF), ADR-0021 (MCP tools), ADR-0022 (token broker, per-repo principals)
- Numbering: written in parallel with other tracks; renumber on merge if 0035 is taken.

## Context

The owner (2026-12-04) wants Ghost to be a full-service agent: search, subagents, a sandbox where it can run bash against a repo to investigate code, and MCP connectors and CLIs. Today Ghost's session has custom tools only, no egress and no credentials, and every write waits for the owner's Confirm (ADR-0024 §6).

Each of those powers adds private data (a repo's code), untrusted content (web pages, repo text others wrote) or egress (network, connector writes). The rule here: **no single session combines private repo or data, untrusted content, and egress.** Ghost's writes count as egress, which is why they stay behind Confirm and the taint rule.

**Managed Agents, checked 2026-12-04** (`claude-api` skill docs, platform.claude.com pricing):
- **(a) Sandbox and mounts.** `agent_toolset_20260401` (bash, read, write, edit, glob, grep, web) runs in a container per session. Files API uploads mount read-only under `/mnt/session/uploads/`, which is how the runner already mounts bundles and screenshots, with no GitHub token. (The `github_repository` resource needs a PAT, held in Anthropic's git proxy.)
- **(b) Network.** `limited` networking with no hosts, no package managers and no MCP is no egress, and it also blocks the web tools.
- **(c) MCP and approvals.** MCP servers are declared on the agent; their credentials live in vaults. `always_ask` pauses the session on an `agent.mcp_tool_use` event (`evaluated_permission: "ask"`), and we answer with `user.tool_confirmation`. That fits Confirm, but read results go to the model unsanitized and outside our taint tracking, the session needs egress, and the credentials sit outside Secret Manager.
- **(d) Multi-agent.** Roster agents **share one session's container, filesystem and networking**, so multi-agent can't separate data from egress. Separation takes separate sessions, which our backend starts.
- **(e) Memory stores.** Workspace-scoped files (≤ 100 KB each, ≤ 8 stores a session), edited with the file tools and returned to the model unfenced.
- **(f) Pricing and limits.** Tokens at model rates. Runtime $0.08 per session-hour, counted only while `running`, with no separate container charge. Web search $10 per 1,000. A container is up to 8 GB of memory and 10 GB of disk. A session `budget` is a hard dollar cap. No documented maximum session length. Not eligible for ZDR, and uploads and transcripts persist until we delete them.

**Where commands could run** (each column checked against that vendor's own docs on 2026-12-04):

| | Cloud Run sandboxes | Cloudflare Sandbox SDK | Anthropic hosted container |
|---|---|---|---|
| Status | Preview, Pre-GA terms, "as is", limited support, no SLA stated | No release stage stated for the SDK or Containers; the 0.x line is "older", 1.0 is in preview | Beta (`managed-agents-2026-04-01`) |
| Enable | `gcloud beta run deploy … --sandbox-launcher` (YAML `sandboxLauncher: true`); services, jobs, worker pools; second-generation environment | `@cloudflare/sandbox` Worker + Durable Object + container image; Workers Paid | Agent toolset + environment |
| Isolation | "isolate process execution"; technology not named | each sandbox is a container in a microVM with its own kernel | per-session container |
| Egress | blocked by default; `--allow-egress` opens everything the host reaches (no allowlist) | `enableInternet = false`; `allowedHosts` and outbound handlers in a Worker (HTTPS only with `interceptHttps`) | `limited` + `allowed_hosts`, or none |
| Credentials | no host env, secrets or metadata-server credentials by default | none unless passed; outbound handlers can inject them | none in the sandbox; vaults inject at egress |
| Resources | shares the instance's CPU and memory; no per-sandbox limits or timeout | instance types up to 4 vCPU, 12 GiB, 20 GB | up to 8 GB of memory, 10 GB of disk |
| Files | read-only host rootfs (or `--rootfs`); `--mount …,readonly`; `/tmp` and `--write` overlay are thrown away | `writeFile` (streams > 32 MiB over RPC); disk lost on sleep (default 10 min) | read-only uploads; `/mnt/session/outputs/` |
| Price | none named in the docs (launch blog: no extra charge; billed as the instance's Cloud Run time) | $0.000020 per vCPU-second, $0.0000025 per GiB-second, past included use, plus $5 a month | $0.08 per running hour |
| Where the code goes | our GCP project | Cloudflare chooses the location; no residency control documented | Anthropic (Files API until deleted) |
| How a caller authenticates | Ghost's Google identity (IAM invoker) | Access service token (`CF-Access-Client-Id`/`-Secret`, Service Auth), a new long-lived secret in GCP | Ghost's existing WIF |

Sources: docs.cloud.google.com/run/docs/code-execution, …/configuring/services/sandboxes, …/reference/sandbox-cli; developers.cloudflare.com/sandbox (outbound-traffic, concepts/sandboxes, api/files), /containers (pricing, limits, architecture), /cloudflare-one/identity/service-tokens; platform.claude.com/docs (pricing, managed-agents/cloud-sandboxes-reference).

## Decision

1. **Ghost stays the orchestrator.** It keeps custom tools only, no egress of its own, and Confirm on every write. Helper results come back fenced as untrusted and capped in size.

2. **Code investigator, recommended: Cloud Run sandboxes.**
   - **The service.** A separate Cloud Run service, `globalhost-investigator`. Its own service account has no roles. It scales to zero with one instance at most, and runs in the second-generation environment with `--sandbox-launcher`.
   - **Who can reach it.** Ingress is internal, and only `sa:globalhost-ghost` holds `run.invoker`.
   - **No egress.** Every sandbox runs without `--allow-egress`. The service sends all traffic through a VPC that has no route out (Direct VPC egress, `all-traffic`, no NAT).
   - **Ghost keeps the loop.** Ghost's own Managed Agents session drives the investigation through new custom tools: `investigate_open({repo, ref})`, `bash({cmd})`, `read_file({path, from?, to?})` and `grep({pattern, path?})`. The backend forwards each call to the investigator, which runs it in an ephemeral sandbox.
   - **What a sandbox sees.** A tools-only `--rootfs` that holds no other investigation, the checkout mounted read-only, and a writable overlay that's thrown away. Each command gets 60 seconds and is then killed with `sandbox delete --force`.
   - **What comes back.** stdout and stderr, at most 16 KB a call.
   - **Taint.** The investigator's output is repo text: untrusted, and private for a private repo. So it taints the conversation like any read, and the taint rule then keeps Ghost's writes off public repos.
   - **Scope.** Only repos on `ghost.investigateRepos` (default empty), at the default branch or a factory PR head. Trusted code resolves the ref to a SHA and records it.
   - **The bundle is built by trusted code on the existing path.** Ghost dispatches the repo's new `globalhost-investigate.yml` through a new ADR-0021 tool; the only input is a request id. A token-broker token (job `investigate`, contents:read and metadata:read, 1 h) fetches that SHA, `createRepoBundle` bundles it, and the job writes it to `investigations/<repo-id>/<id>/repo.bundle`.
   - **Getting the bundle to the investigator.** Ghost streams it in, so the investigator needs no GCS access. If the instance was recycled, Ghost sends it again.
   - **Limits.** At most 2 open investigations and 8 a day. An investigation lives 20 minutes, and each tool call gets 60 seconds. A turn that uses the investigator tools may make 40 tool calls in 10 minutes. Its spend is charged to `ghost.limits.investigatorDailyUsd` (default $6) instead of `ghostDailyUsd`, and the session budget still caps the turn.
   - **Alternative B, Anthropic hosted container.** The Actions job runs the runner with an agent `globalhost-investigator` that has bash, read, glob and grep and nothing else, `limited` networking with no hosts, and the bundle mounted. It returns a report: a summary ≤ 4,000 characters and at most 20 `{path, startLine, endLine}` findings. Trusted code re-reads every excerpt from git at the SHA, and the whole result is capped at 32 KB. Cap: $1.50 a call. This is GA-grade isolation from a vendor we already use, but it's slower (one Actions run per question), the code goes to Anthropic, and there's no back-and-forth.
   - **Alternative C, Cloudflare Sandbox.** It has the strongest documented isolation (microVM) and egress control in a Worker. But private code would go to a location we can't pin, the SDK's release stage isn't stated, it needs a new long-lived Access service token held in GCP, and it adds the Workers Paid plan.

3. **Web researcher** (`research({question})`):
   - **Session.** A separate session of agent `globalhost-researcher`, whose only tools are `web_search` and `web_fetch`: no bash, files, MCP, vault or mounts.
   - **Only in clean conversations.** It's allowed only where the conversation has no private taint and no `owner-attached` flag, because search queries leave Anthropic.
   - **What comes back.** Text with cited URLs, ≤ 16 KB, fenced; URLs are shown as text.
   - **Limits.** $0.75 a call and `researchDailyUsd` $3 a day.

4. **Connectors go through Ghost's backend, not native MCP:**
   - **Config.** Each connector is declared with its tools, and each tool has a class, `read` or `write`. A tool that isn't listed doesn't exist.
   - **Credentials** live in Secret Manager. Only `sa:globalhost-ghost` can read them, and the owner sets them.
   - **Reads** are sanitized, fenced, and taint the conversation.
   - **Writes** wait for Confirm, and only where ADR-0024 §6's per-product switch is on, never prod.
   - **CLIs** run only as backend commands under the same classes, never as bash next to a credential.
   - **Why not native MCP.** With vaults and `always_ask`, Confirm would work, but it gives up sanitizing and taint on reads and needs egress from the session.

5. **Cost** (list prices, 2026-12-04):
   - **One investigation** on Claude Opus 5.5 at medium effort, about 25 tool calls and 60k tokens of context:
     - ~60k cache writes at $5/M ≈ $0.30;
     - ~850k cache reads at $0.20/M ≈ $0.17;
     - ~20k output at $20/M ≈ $0.40;
     - **about $0.90**, or about $0.45 on Claude Sonnet 5.5.
   - **Compute is a rounding error in every option.** Ten minutes on a 2 vCPU / 8 GiB machine costs about $0.02 on Cloudflare (past what's included) and $0.013 on Anthropic. Cloud Run bills only the instance's time; the pricing page couldn't be read, so recheck it.
   - **Actions minutes** for building the bundle, about 1 minute an investigation, apply to private repos.
   - **Research** is about $0.20–0.50 a call.
   - **The most a day can cost** is $2 + $6 + $3 = $11, all in the `globalhost-ghost` workspace and outside the builders' $150 cap. Nightly metrics show each line separately.

6. **Identity and permission changes for ARCHITECTURE §5.1** (added when they're built):
   - **`sa:globalhost-investigator`:** no roles. Can't: reach any GCP API, GCS, the network, or GitHub.
   - **`globalhost-investigator` service:** invokable only by `sa:globalhost-ghost`.
   - **`sa:globalhost-ghost`** gains `run.invoker` on that service, read on `investigations/*/repo.bundle`, and connector secrets `globalhost-ghost-conn-<name>`. It still holds no GitHub or deploy credential.
   - **Token broker job `investigate`,** for each allowlisted repo: `globalhost-investigate.yml`, `workflow_dispatch`, environment `globalhost-investigate`, default branch, GitHub-hosted runner; contents:read and metadata:read, 1 h.
   - **`investigations/<repo-id>/` in `globalhost-control`:** the repo's principal creates bundles there; `sa:globalhost-ghost` reads them. Lifecycle: 1 day.
   - **New ADR-0021 tool `investigate`:** dispatches only that workflow, only for allowlisted repos.
   - **`globalhost-researcher` session:** web tools only. Can't: run code, reach private data, use credentials.

7. **Phasing:**
   1. Investigator.
   2. Connectors: read first, then write with Confirm.
   3. Web researcher.
   4. Proactive briefings and push, memory (whether stores can replace the GCS summaries without losing fencing), usage in Settings, scheduled digests (only once the owner turns them on, ADR-0024 §2), and search across products.

   Each phase is off by default behind its own flag.

## Consequences

- Ghost can answer "why does X fail?" from the code at a known SHA, and private code never leaves our GCP project. No session holds both the code and a way out.
- **We depend on a Preview feature with no SLA.** If Cloud Run sandboxes change or go away, alternative B is a drop-in behind the same `investigate` dispatch.
- **Tests that need packages installed can't run**, because nothing can be fetched. The bundle has only what the repo commits.
- **Investigations put more into Ghost's own context,** which is why they have their own daily line.
- **Connectors cost backend code per tool;** in exchange sanitizing, taint and Confirm stay in trusted code.

## Open questions for the owner

1. **Sandbox.** Cloud Run sandboxes (recommended: code stays in GCP, but it's Preview), Anthropic's hosted container (beta, slower, code goes to Anthropic), or Cloudflare (microVM, location not pinned, new service token)?
2. **Bundle path.** Accept about a minute per investigation for the Actions bundle job (no GitHub credential in Ghost), or let the broker mint `sa:globalhost-ghost` a read-only, per-repo token?
3. **Package managers.** Allow them so tests can run? That opens egress to registries, a narrow way out for private code.
4. **Caps and model.** $6 a day and 8 investigations a day, $0.75 / $3 for research, Opus 5.5 or Sonnet 5.5? And raise the `globalhost-ghost` workspace's monthly limit to match?
5. **Connectors.** Which first? May any connector keep its credential in an Anthropic vault (native MCP) when proxying isn't practical?
