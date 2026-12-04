// The staged rollout (ADR-0033 §3-4): tagged no-traffic revision → synthetic health checks → traffic steps, each
// soaked and checked → 100%, or automatic rollback to the revision that served before. The rollout only ever changes
// the serving container's image and its GLOBALHOST_COMMIT env var, the revision name, one label and traffic; every
// other service setting (other env, secrets, service account, scaling, ingress) is the owner's and is sent back
// exactly as read.
//
// Invariants:
// - Nothing moves unless the service is fully on one ready revision (the "previous" one) when we start.
// - The new revision is created with 0% traffic; prod keeps serving the previous one until the health gate passes.
// - Any failure after the first write (a failed probe window, a 5xx ratio over the limit, an API error, a timeout,
//   someone else changing the service) puts 100% of traffic back on the previous revision, and checks that it did.
// - If even that fails, RollbackFailedError is thrown and the deploy step exits non-zero. The workflow's rollback step
//   (`rollbackIfNeeded`, also run on cancellation and on SIGINT/SIGTERM) tries again, and the observe job, which runs
//   whatever the deploy job's result, reports the state prod is left in on the PR and as a `deploy_failed` push.
// - The new revision carries the previous revision's name (PREVIOUS_LABEL), so a rollback started from outside the
//   rollout (a cancelled or timed-out job) knows where to go back to.
import { revisionId, revisionReady, servingRevision } from "@globalhost/adapter-cloud-build-trigger";
import type { CloudRunConfig } from "./config.js";
import { healthWindow, isRevisionUrl, type HealthDeps, type WindowResult } from "./health.js";
import { TRAFFIC_REVISION, type CloudRunApi, type RunService, type TrafficTarget } from "./run-api.js";

/** The revision label that records which commit a revision runs; the observer and the next deploy read it. */
export const COMMIT_LABEL = "globalhost-commit";
/** The revision label that records which revision served before this one: the rollback target. */
export const PREVIOUS_LABEL = "globalhost-previous";
/** The env var the serving container gets, so its health endpoint can report the commit. */
export const COMMIT_ENV = "GLOBALHOST_COMMIT";
export const ROLLBACK_ATTEMPTS = 3;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REVISION_PATTERN = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type RolloutStage = "precondition" | "create" | "pre-traffic" | `traffic-${number}` | "finalize";

export type RolloutResult =
  | { outcome: "promoted"; revision: string; previous: string; windows: WindowResult[] }
  /** Nothing was changed: the service wasn't in a state to deploy into, or the commit isn't a descendant. */
  | { outcome: "refused"; reason: string }
  | { outcome: "rolled-back"; stage: RolloutStage; reason: string; revision: string; previous: string; windows: WindowResult[] };

export class RollbackFailedError extends Error {
  constructor(
    readonly stage: RolloutStage,
    readonly previous: string,
    cause: unknown,
  ) {
    super(`rollback to ${previous} failed after a failure at ${stage}; prod may be serving the new revision. Owner action needed.`, { cause });
    this.name = "RollbackFailedError";
  }
}

export interface RolloutInput {
  sha: string;
  /** GITHUB_RUN_ATTEMPT: a re-run of the same commit gets a fresh revision name. */
  attempt: number;
  /** `<image>@sha256:…`, as pushed. */
  imageRef: string;
  config: CloudRunConfig;
}

export interface RolloutDeps {
  api: CloudRunApi;
  health: HealthDeps;
  log: (event: string, fields?: Record<string, unknown>) => void;
  /** True when `sha` descends from (or is) `previousCommit`. Absent: not checked. */
  isDescendant?: (previousCommit: string) => Promise<boolean>;
}

export const revisionName = (service: string, sha: string, attempt: number): string => {
  const name = `${service}-${sha.slice(0, 7)}-a${attempt}`;
  if (!/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new Error("revision name would be invalid");
  return name;
};
export const revisionTag = (sha: string): string => `c${sha.slice(0, 12)}`;

/** The container that serves requests: the one with ports, or the only one. */
export function ingressIndex(containers: ReadonlyArray<{ ports?: unknown[] | undefined }>): number {
  const withPorts = containers.flatMap((c, i) => ((c.ports?.length ?? 0) > 0 ? [i] : []));
  if (withPorts.length === 1) return withPorts[0]!;
  if (containers.length === 1) return 0;
  throw new Error("can't tell which container serves requests");
}

const split = (previous: string, revision: string, percent: number, tag: string | undefined): TrafficTarget[] => {
  const mine: TrafficTarget = { type: TRAFFIC_REVISION, revision, percent, ...(tag ? { tag } : {}) };
  return percent >= 100 ? [mine] : [{ type: TRAFFIC_REVISION, revision: previous, percent: 100 - percent }, mine];
};

/** What trafficStatuses actually routes, as revision → percent (zero-percent entries left out). */
function routed(svc: RunService): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of svc.trafficStatuses ?? []) {
    const id = revisionId(t.revision);
    if (id && (t.percent ?? 0) > 0) m.set(id, (m.get(id) ?? 0) + (t.percent ?? 0));
  }
  return m;
}

export async function runRollout(input: RolloutInput, deps: RolloutDeps): Promise<RolloutResult> {
  const { sha, config: cfg } = input;
  const { api, log } = deps;
  if (!SHA_PATTERN.test(sha)) throw new Error("sha must be 40 lowercase hex characters");
  if (!Number.isInteger(input.attempt) || input.attempt < 1 || input.attempt > 999) throw new Error("attempt must be 1-999");
  if (!/^[a-z0-9.-]+-docker\.pkg\.dev\/[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/.test(input.imageRef)) throw new Error("imageRef must be <image>@sha256:<digest>");
  const revision = revisionName(cfg.service, sha, input.attempt);
  const tag = revisionTag(sha);
  const windows: WindowResult[] = [];

  // ── Preconditions: read only; on refusal nothing has changed. ──
  const start = await api.getService();
  if (start.reconciling) return { outcome: "refused", reason: "the service is still reconciling a previous change" };
  const serving = servingRevision(start);
  if ("reason" in serving) return { outcome: "refused", reason: serving.reason === "split-traffic" ? "traffic is split; a previous rollout didn't finish" : "no revision serves 100% of traffic" };
  const previous = serving.revision;
  if (previous === revision) return { outcome: "refused", reason: "this revision already serves" };
  const prevRev = await api.getRevision(previous);
  if (!revisionReady(prevRev)) return { outcome: "refused", reason: "the serving revision isn't ready" };
  const prevCommit = prevRev.labels?.[COMMIT_LABEL];
  if (prevCommit !== undefined && deps.isDescendant) {
    if (!SHA_PATTERN.test(prevCommit)) return { outcome: "refused", reason: "the serving revision's commit label is malformed" };
    if (!(await deps.isDescendant(prevCommit))) return { outcome: "refused", reason: "this commit doesn't descend from the one prod serves" };
  }
  log("rollout.start", { previous, revision });

  let stage: RolloutStage = "create";
  const fail = async (reason: string): Promise<RolloutResult> => {
    log("rollout.rollback", { stage, reason });
    await rollback(api, previous, stage, log);
    return { outcome: "rolled-back", stage, reason, revision, previous, windows };
  };

  // Re-reads the service before each write: if anyone else changed its template, we stop and roll back.
  const writeTraffic = async (percent: number, keepTag: boolean) => {
    const svc = await api.getService();
    if (svc.template.revision !== revision) throw new ConcurrentChange();
    await api.updateService({ ...svc, traffic: split(previous, revision, percent, keepTag ? tag : undefined) });
    const after = routed(await api.getService());
    const want = new Map(split(previous, revision, percent, undefined).map((t) => [t.revision!, t.percent!]));
    if (after.size !== want.size || [...want].some(([r, p]) => after.get(r) !== p)) throw new Error("traffic didn't settle where it was set");
  };

  const gate = async (url: string, minProbes: number, durationMs: number): Promise<string | undefined> => {
    const windowStart = deps.health.now();
    const w = await healthWindow(url, sha, cfg.health, { minProbes, durationMs }, deps.health);
    windows.push(w);
    log("rollout.window", { stage, probes: w.probes, failures: w.failures, reasons: w.reasons, passed: w.passed });
    if (!w.passed) return `health checks failed (${w.failures}/${w.probes})`;
    const er = cfg.rollout.errorRate;
    if (er && api.requestCounts && stage.startsWith("traffic-")) {
      const counted = await api.requestCounts(revision, windowStart, deps.health.now());
      const { total, errors } = realTraffic(counted, w);
      log("rollout.error_rate", { stage, total, errors, probesSubtracted: w.responses });
      if (total >= er.minRequests && errors / total > er.maxRatio) return `5xx ratio ${errors}/${total} over ${er.maxRatio}`;
    }
    return undefined;
  };

  try {
    // ── Create the revision with no traffic, tagged so it can be probed directly. ──
    const svc = structuredClone(start);
    const containers = svc.template.containers;
    const idx = ingressIndex(containers);
    // The app reads its commit from GLOBALHOST_COMMIT for the health contract; the image itself stays commit-free.
    const env = (Array.isArray(containers[idx]!.env) ? (containers[idx]!.env as Array<{ name?: unknown }>) : []).filter((e) => e.name !== COMMIT_ENV);
    containers[idx] = { ...containers[idx], image: input.imageRef, env: [...env, { name: COMMIT_ENV, value: sha }] };
    svc.template = { ...svc.template, revision, labels: { ...(svc.template.labels ?? {}), [COMMIT_LABEL]: sha, [PREVIOUS_LABEL]: previous }, containers };
    svc.traffic = [{ type: TRAFFIC_REVISION, revision: previous, percent: 100 }, { type: TRAFFIC_REVISION, revision, percent: 0, tag }];
    await api.updateService(svc);

    const created = await api.getRevision(revision);
    if (!revisionReady(created)) return await fail("the new revision isn't ready");
    const ran = created.containers?.[ingressIndex(created.containers ?? [])]?.image;
    if (ran !== input.imageRef) return await fail("the new revision doesn't run the pushed digest");
    if (created.labels?.[COMMIT_LABEL] !== sha) return await fail("the new revision isn't labelled with this commit");
    const after = await api.getService();
    if ((routed(after).get(previous) ?? 0) !== 100) return await fail("creating the revision moved traffic");
    const url = after.trafficStatuses?.find((t) => t.tag === tag)?.uri;
    if (!url || !isRevisionUrl(url)) return await fail("the tagged revision has no usable URL");

    // ── Health gate before any user traffic. ──
    stage = "pre-traffic";
    const pre = await gate(url, cfg.health.probes, 0);
    if (pre) return await fail(pre);

    // ── Traffic steps; each soaks and is checked. The last is 100. ──
    for (const percent of cfg.rollout.steps) {
      stage = `traffic-${percent}`;
      await writeTraffic(percent, true);
      log("rollout.traffic", { percent });
      const g = await gate(url, cfg.health.probes, cfg.rollout.soakSeconds * 1000);
      if (g) return await fail(g);
    }

    // ── Drop the tag: the revision's private URL isn't needed once it serves everything. ──
    stage = "finalize";
    await writeTraffic(100, false);
    log("rollout.promoted", { revision });
    return { outcome: "promoted", revision, previous, windows };
  } catch (e) {
    if (e instanceof RollbackFailedError) throw e;
    return await fail(e instanceof ConcurrentChange ? "someone else changed the service during the rollout" : `deploy step failed: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
  }
}

class ConcurrentChange extends Error {}

/**
 * Real traffic only: Cloud Monitoring counts every request the revision served, the gate's own probes included, and
 * its labels can't tell them apart. So the window's probes that got an HTTP answer (and those of them that were 5xx) are
 * subtracted. The metric lags, so a probe can be subtracted before it's counted; clamping at zero keeps that from going
 * negative, and it can only make the gate see fewer requests (more often inconclusive), never hide a real error rate
 * above the probes' own.
 */
export function realTraffic(counted: { total: number; errors: number }, w: Pick<WindowResult, "responses" | "http5xx">): { total: number; errors: number } {
  const total = Math.max(0, counted.total - w.responses);
  const errors = Math.min(total, Math.max(0, counted.errors - w.http5xx));
  return { total, errors };
}

export type RollbackCheck =
  /** The service's template isn't this commit's: the rollout never got as far as creating a revision. */
  | "nothing-ours"
  /** 100% on one revision that isn't ours, no tag: already safe. */
  | "already-safe"
  /** 100% on our revision with the tag dropped: the rollout finished. */
  | "promoted"
  | "rolled-back";

/**
 * Idempotent clean-up for a rollout that may have been interrupted (job cancelled, timed out, killed). It reads only
 * Cloud Run: if this commit's revision exists and traffic is split, tagged, or on it without the finished state (100%,
 * no tag), it puts 100% back on the revision recorded in PREVIOUS_LABEL. Throws RollbackFailedError if that fails.
 */
export async function rollbackIfNeeded(api: CloudRunApi, sha: string, log: RolloutDeps["log"]): Promise<RollbackCheck> {
  if (!SHA_PATTERN.test(sha)) throw new Error("sha must be 40 lowercase hex characters");
  const svc = await api.getService();
  const now = routed(svc);
  const tagged = (svc.traffic ?? []).some((t) => t.tag) || (svc.trafficStatuses ?? []).some((t) => t.tag);
  const ours = svc.template.labels?.[COMMIT_LABEL] === sha ? svc.template.revision : undefined;
  const only = now.size === 1 && [...now.values()][0] === 100 ? [...now.keys()][0] : undefined;
  if (!ours) {
    log("rollout.recover", { result: "nothing-ours" });
    return "nothing-ours";
  }
  if (only !== undefined && !tagged) {
    const result = only === ours ? "promoted" : "already-safe";
    log("rollout.recover", { result });
    return result;
  }
  const previous = svc.template.labels?.[PREVIOUS_LABEL];
  if (!previous || !REVISION_PATTERN.test(previous) || previous === ours) {
    throw new RollbackFailedError("finalize", previous ?? "(unrecorded)", new Error("the previous revision isn't recorded on this commit's revision"));
  }
  log("rollout.recover", { result: "rolling-back", previous });
  await rollback(api, previous, "finalize", log);
  return "rolled-back";
}

/**
 * Puts 100% of traffic on `previous` and confirms it, retrying. Changes nothing but traffic (so no new revision is
 * created); the failed revision stays, with no traffic and no tag, for inspection.
 */
export async function rollback(api: CloudRunApi, previous: string, stage: RolloutStage, log: RolloutDeps["log"]): Promise<void> {
  let last: unknown;
  for (let i = 1; i <= ROLLBACK_ATTEMPTS; i++) {
    try {
      const svc = await api.getService();
      const now = routed(svc);
      if (!(now.size === 1 && now.get(previous) === 100 && !(svc.traffic ?? []).some((t) => t.tag))) {
        await api.updateService({ ...svc, traffic: [{ type: TRAFFIC_REVISION, revision: previous, percent: 100 }] });
      }
      const after = routed(await api.getService());
      if (after.size === 1 && after.get(previous) === 100) {
        log("rollout.rolled_back", { previous, attempt: i });
        return;
      }
      last = new Error("traffic didn't return to the previous revision");
    } catch (e) {
      last = e;
    }
    log("rollout.rollback_retry", { attempt: i, error: last instanceof Error ? last.message.slice(0, 200) : "unknown" });
  }
  throw new RollbackFailedError(stage, previous, last);
}
