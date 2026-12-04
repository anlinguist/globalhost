// A fake GitHub for the ship step (P2-04), one scenario object per test, plus a software passkey that makes real
// ES256 WebAuthn assertions over the ship challenge.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { renderShipAttestationMarker, shipChallenge, type ShipAttestation } from "@globalhost/core";
import type { OwnerPasskey } from "../src/ship-attestation.js";

export const REPO = "anlinguist/numu-know";
export const HEAD = "a".repeat(40);
export const OLD = "b".repeat(40);
export const OWNER = { login: "anlinguist", id: 47403803, type: "User" };
export const STRANGER = { login: "mallory", id: 666, type: "User" };
export const BOT = { login: "globalhost-ai[bot]", id: 9000, type: "Bot" };
export const MERGE_BOT = { login: "globalhost-merge[bot]", id: 9100, type: "Bot" };
export const PUSHED_AT = "2026-12-02T10:00:00Z";
export const LABEL_AT = "2026-12-02T11:00:00Z";
export const LABEL_S = Date.parse(LABEL_AT) / 1000;
export const BROKER = "https://globalhost-token-broker-abc-uc.a.run.app";
export const OIDC_URL = "https://pipelines.actions.githubusercontent.com/oidc/token?api-version=2.0";
export const PAUSE_URL = "https://storage.googleapis.com/globalhost-public/pause.json";
/** The ship page's RP ID (ADR-0025 §4); the MCP Worker's own (`mcp.globalhost.ai`) is refused. */
export const RP_ID = "ship.globalhost.ai";

// ---- the software passkey --------------------------------------------------------------------------------------------

export class SoftPasskey {
  readonly id = randomBytes(32).toString("base64url");
  private readonly priv: KeyObject;
  readonly jwk: OwnerPasskey["jwk"];
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.priv = privateKey;
    const j = publicKey.export({ format: "jwk" });
    this.jwk = { kty: "EC", crv: "P-256", x: j.x!, y: j.y! };
  }

  get config(): OwnerPasskey {
    return { id: this.id, jwk: this.jwk };
  }

  /** An attestation for `binding`; `tamper` breaks one piece of it. */
  async attest(
    binding: { repo?: string; pr?: number; sha?: string; iat?: number; nonce?: string },
    tamper: { origin?: string; type?: string; flags?: number; rpId?: string; challenge?: string; signWith?: KeyObject; crossOrigin?: boolean; topOrigin?: string } = {},
  ): Promise<ShipAttestation> {
    const b = { repo: REPO, pr: 12, sha: HEAD, iat: LABEL_S - 30, nonce: randomBytes(24).toString("base64url"), ...binding };
    const challenge = tamper.challenge ?? (await shipChallenge(b));
    const clientData = Buffer.from(
      JSON.stringify({ type: tamper.type ?? "webauthn.get", challenge, origin: tamper.origin ?? `https://${RP_ID}`, crossOrigin: tamper.crossOrigin ?? false, ...(tamper.topOrigin ? { topOrigin: tamper.topOrigin } : {}) }),
    );
    const authData = Buffer.concat([createHash("sha256").update(tamper.rpId ?? RP_ID).digest(), Buffer.from([tamper.flags ?? 0x05]), Buffer.from([0, 0, 0, 1])]);
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    const signature = sign("sha256", signed, tamper.signWith ?? this.priv);
    return {
      v: 1,
      ...b,
      credentialId: this.id,
      authenticatorData: authData.toString("base64url"),
      clientDataJSON: clientData.toString("base64url"),
      signature: signature.toString("base64url"),
    };
  }
}

export const attestationComment = (a: ShipAttestation, user: { login: string; id: number; type: string } = OWNER) => ({
  user,
  body: `Ship confirmed with the owner's passkey.\n${renderShipAttestationMarker(a)}`,
  performed_via_github_app: { slug: "globalhost-owner" },
});

// ---- the fake ----------------------------------------------------------------------------------------------------------

export interface Scenario {
  pr: number;
  state: string;
  merged: boolean;
  draft: boolean;
  /** GitHub's answer to markPullRequestReadyForReview; default: ready, head unchanged. */
  readyAnswer?: { status: number; body: unknown };
  mergeable: boolean | null;
  mergeableState: string;
  headSha: string;
  headRef: string;
  headRepo: string | null;
  author: { login: string; id: number; type: string };
  labels: string[];
  activity: Array<{ after: string; ref: string; timestamp: string; activity_type: string }>;
  prEvents: unknown[];
  issue: { user: { login: string; id: number; type: string } };
  issueEvents: unknown[];
  comments: unknown[];
  reviews: unknown[];
  checkRuns: Array<{ id: number; name: string; status: string; conclusion: string | null; app: { slug: string; id?: number } | null; details_url?: string | null }>;
  statuses: Array<{ context: string; state: string }>;
  /** `GET …/actions/runs/{id}` answers by run ID; a number is an HTTP error status. Unlisted: 404. */
  workflowRuns?: Record<string, unknown>;
  rules: unknown[];
  pause: { status: number; body: string };
  labelled: number[];
  mergeStatus: number;
  /** HTTP status for PATCHing a check run; unset: success. */
  patchCheckStatus?: number;
  /** What the last look before merging sees, if different from `labels`. */
  labelsAtMerge?: string[];
  /** The merge policy's own reads (ADR-0034): comments on the factory issue (#7), issues labelled factory:demoted. */
  issueComments?: unknown[];
  demoted?: unknown[];
  /** Issues the release observer (github-actions[bot]) opened, labelled or not. */
  observerIssues?: unknown[];
  /** Events of a demotion issue, by number. */
  demotedEvents?: Record<number, unknown[]>;
  /** The head as a second read sees it (a push mid-decision). */
  headShaOnReread?: string;
}

export function scenario(over: Partial<Scenario> = {}): Scenario {
  return {
    pr: 12,
    state: "open",
    merged: false,
    draft: false,
    mergeable: true,
    mergeableState: "blocked",
    headSha: HEAD,
    headRef: "factory/issue-7",
    headRepo: REPO,
    author: BOT,
    labels: ["factory:ship"],
    activity: [{ after: HEAD, ref: "refs/heads/factory/issue-7", timestamp: PUSHED_AT, activity_type: "push" }],
    prEvents: [{ event: "labeled", actor: OWNER, created_at: LABEL_AT, label: { name: "factory:ship" }, performed_via_github_app: null }],
    issue: { user: OWNER },
    issueEvents: [{ event: "labeled", actor: OWNER, created_at: "2026-12-01T09:00:00Z", label: { name: "factory:build" }, performed_via_github_app: null }],
    comments: [],
    reviews: [],
    checkRuns: [{ id: 1, name: "globalhost-ci", status: "completed", conclusion: "success", app: { slug: "github-actions" } }],
    statuses: [],
    rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "globalhost-ci" }, { context: "globalhost/merge-policy" }] } }],
    pause: { status: 200, body: '{"paused":false}' },
    labelled: [12],
    mergeStatus: 200,
    ...over,
  };
}

export interface Call {
  method: string;
  path: string;
  body?: unknown;
  auth: string | null;
}

export function fakeGitHub(s: Scenario) {
  const calls: Call[] = [];
  let checkId = 100;
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const auth = new Headers(init.headers).get("authorization");
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.href === OIDC_URL || url.href.startsWith("https://pipelines.actions.githubusercontent.com/")) return json({ value: "oidc.jwt" });
    if (url.href === `${BROKER}/token`) {
      calls.push({ method, path: "broker", body, auth });
      return json({
        token: "ghs_merge",
        expires_at: "2027-01-15T08:00:00Z",
        permissions: { contents: "write", pull_requests: "write", checks: "write", issues: "read", statuses: "read", metadata: "read", actions: "read" },
        repository_id: "338675328",
        job: "merge",
      });
    }
    if (url.href === PAUSE_URL) return new Response(s.pause.body, { status: s.pause.status });
    const path = `${url.pathname}${url.search}`;
    calls.push({ method, path, body, auth });
    const r = `/repos/${REPO}`;
    const n = s.pr;
    const page = Number(url.searchParams.get("page") ?? "1");
    const paged = (items: unknown[]) => items.slice((page - 1) * 100, page * 100);
    if (method === "GET") {
      if (path === r) return json({ default_branch: "main" });
      if (url.pathname === "/users/globalhost-ai[bot]" || url.pathname === "/users/globalhost-ai%5Bbot%5D") return json({ id: BOT.id, type: "Bot" });
      if (url.pathname === "/users/globalhost-merge[bot]" || url.pathname === "/users/globalhost-merge%5Bbot%5D") return json({ id: MERGE_BOT.id, type: "Bot" });
      if (url.pathname === `${r}/issues` && url.searchParams.get("labels") === "factory:ship") return json(s.labelled.map((x) => ({ number: x, pull_request: { url: "x" } })));
      const pullReads = calls.filter((c) => c.method === "GET" && c.path === `${r}/pulls/${n}`).length;
      if (url.pathname === `${r}/pulls`)
        return json([
          {
            number: n,
            state: s.state,
            user: s.author,
            labels: s.labels.map((name) => ({ name })),
            head: { ref: s.headRef, sha: s.headSha, repo: s.headRepo ? { full_name: s.headRepo } : null },
            base: { ref: "main", repo: { full_name: REPO } },
          },
        ]);
      if (url.pathname === `${r}/issues/7/comments`) return json(paged(s.issueComments ?? []));
      if (url.pathname === `${r}/issues` && url.searchParams.get("labels") === "factory:demoted") return json(paged(s.demoted ?? []));
      if (url.pathname === `${r}/issues` && url.searchParams.get("creator") === "github-actions[bot]") return json(paged(s.observerIssues ?? []));
      const demotedEvents = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/events$/.exec(url.pathname);
      if (demotedEvents && s.demotedEvents?.[Number(demotedEvents[1])]) return json(paged(s.demotedEvents[Number(demotedEvents[1])]!));
      if (url.pathname === `${r}/pulls/${n}`)
        return json({
          title: "Add a thing",
          body: "Refs #7.",
          number: n,
          node_id: `PR_node_${n}`,
          state: s.state,
          merged: s.merged,
          draft: s.draft,
          mergeable: s.mergeable,
          mergeable_state: s.mergeableState,
          user: s.author,
          labels: s.labels.map((name) => ({ name })),
          head: { ref: s.headRef, sha: pullReads > 1 && s.headShaOnReread ? s.headShaOnReread : s.headSha, repo: s.headRepo ? { full_name: s.headRepo } : null },
          base: { ref: "main", repo: { full_name: REPO } },
        });
      if (url.pathname === `${r}/activity`) return json(s.activity);
      if (url.pathname === `${r}/issues/${n}/events`) return json(paged(s.prEvents));
      if (url.pathname === `${r}/issues/7`) return json({ user: s.issue.user });
      if (url.pathname === `${r}/issues/7/events`) return json(paged(s.issueEvents));
      if (url.pathname === `${r}/issues/${n}/comments`) return json(paged(s.comments));
      if (url.pathname === `${r}/pulls/${n}/reviews`) return json(s.reviews);
      if (url.pathname === `${r}/issues/${n}/labels`) return json((s.labelsAtMerge ?? s.labels).map((name) => ({ name })));
      if (url.pathname === `${r}/commits/${s.headSha}/check-runs`) return json(page === 1 ? { total_count: s.checkRuns.length, check_runs: s.checkRuns } : { total_count: 0, check_runs: [] });
      if (url.pathname === `${r}/commits/${s.headSha}/status`) return json({ statuses: s.statuses });
      if (url.pathname === `${r}/rules/branches/main`) return json(s.rules);
      const wr = new RegExp(`^${r}/actions/runs/(\\d+)$`).exec(url.pathname);
      if (wr) {
        const a = s.workflowRuns?.[wr[1]!];
        return a === undefined ? json({ message: "Not Found" }, 404) : typeof a === "number" ? json({ message: "error" }, a) : json(a);
      }
    }
    if (method === "POST" && path === `${r}/check-runs`) return json({ id: ++checkId });
    if (method === "POST" && path === "/graphql") {
      const a = s.readyAnswer ?? { status: 200, body: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: s.headSha } } } } };
      if (a.status === 200 && (a.body as { data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } } }).data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false) s.draft = false;
      return json(a.body, a.status);
    }
    if (method === "PATCH" && url.pathname.startsWith(`${r}/check-runs/`)) {
      return s.patchCheckStatus ? json({ message: "no" }, s.patchCheckStatus) : json({ id: Number(url.pathname.split("/").pop()) });
    }
    if (method === "DELETE" && url.pathname === `${r}/issues/${n}/labels/factory%3Aship`) {
      s.labels = s.labels.filter((l) => l !== "factory:ship");
      return json([]);
    }
    if (method === "POST" && path === `${r}/issues/${n}/comments`) return json({ id: 1 });
    if (method === "PUT" && path === `${r}/pulls/${n}/update-branch`) return json({ message: "Updating pull request branch." }, 202);
    if (method === "PUT" && path === `${r}/pulls/${n}/merge`) return s.mergeStatus === 200 ? json({ merged: true, sha: "c".repeat(40) }) : json({ message: "no" }, s.mergeStatus);
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** The merge-policy check runs posted, as [status, conclusion] per create/update (not the merge-decision records). */
export const checkWrites = (calls: Call[]) =>
  calls.filter((c) => c.path.includes("/check-runs") && (c.method === "POST" || c.method === "PATCH") && (c.body as { name?: string }).name !== "globalhost/merge-decision").map((c) => {
    const b = c.body as { status: string; conclusion?: string; name?: string; head_sha?: string };
    return [b.status, b.conclusion ?? null];
  });
