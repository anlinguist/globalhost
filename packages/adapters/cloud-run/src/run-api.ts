// The Cloud Run Admin API v2 and Cloud Monitoring calls the rollout makes (ADR-0033 §3-4). Errors carry only HTTP and
// API status, never response bodies. A service update is read-modify-write with its etag, so a concurrent change
// (another deploy, a console edit) makes our write fail instead of silently overwriting it.
import { z } from "@globalhost/core";

export const CLOUD_RUN_API = "https://run.googleapis.com/v2";
export const MONITORING_API = "https://monitoring.googleapis.com/v3";
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * How long one service update may take to reconcile (a new revision starting included). Bounded so the release
 * workflow's job timeout can cover the worst case: every write timing out, then a full rollback (render.ts).
 */
export const OPERATION_TIMEOUT_MS = 5 * 60_000;
export const OPERATION_POLL_MS = 3000;

export const TRAFFIC_REVISION = "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION";

const container = z.looseObject({ image: z.string().optional(), ports: z.array(z.unknown()).optional() });
const trafficTarget = z.looseObject({
  type: z.string().optional(),
  revision: z.string().optional(),
  percent: z.number().int().min(0).max(100).optional(),
  tag: z.string().optional(),
});
/** A v2 Service. Loose: the update sends back everything it read, changing only what the rollout owns. */
export const runServiceSchema = z.looseObject({
  etag: z.string().optional(),
  reconciling: z.boolean().optional(),
  latestReadyRevision: z.string().optional(),
  template: z.looseObject({
    revision: z.string().optional(),
    labels: z.record(z.string(), z.string()).optional(),
    containers: z.array(container).min(1),
  }),
  traffic: z.array(trafficTarget).optional(),
  trafficStatuses: z.array(z.looseObject({ type: z.string().optional(), revision: z.string().optional(), percent: z.number().int().min(0).max(100).optional(), tag: z.string().optional(), uri: z.string().optional() })).optional(),
});
export type RunService = z.output<typeof runServiceSchema>;
export type TrafficTarget = z.output<typeof trafficTarget>;

export const runRevisionSchema = z.looseObject({
  reconciling: z.boolean().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  containers: z.array(container).optional(),
  conditions: z.array(z.object({ type: z.string().optional(), state: z.string().optional() })).optional(),
});
export type RunRevision = z.output<typeof runRevisionSchema>;

const operationSchema = z.object({ name: z.string().optional(), done: z.boolean().optional(), error: z.object({ code: z.number().optional() }).optional() });
const errorSchema = z.object({ error: z.object({ status: z.string().optional() }) });

/** Read-only output fields; not sent back on update. */
const OUTPUT_ONLY = ["uid", "generation", "createTime", "updateTime", "deleteTime", "expireTime", "creator", "lastModifier", "observedGeneration", "terminalCondition", "conditions", "latestReadyRevision", "latestCreatedRevision", "trafficStatuses", "uri", "urls", "reconciling", "satisfiesPzs"] as const;

export class RunApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly apiStatus: string | undefined,
    readonly what: string,
  ) {
    super(`Cloud Run API ${what}: HTTP ${httpStatus}${apiStatus ? ` ${apiStatus}` : ""}`);
    this.name = "RunApiError";
  }
}

/** What the rollout needs from Cloud Run and Monitoring; the tests implement it with a fake service. */
export interface CloudRunApi {
  getService(): Promise<RunService>;
  /** Writes the service (etag-guarded) and waits for the operation. Throws on conflict, error or timeout. */
  updateService(service: RunService): Promise<void>;
  getRevision(revision: string): Promise<RunRevision>;
  /** Requests served by `revision` in [startMs, endMs], and how many answered 5xx. */
  requestCounts?(revision: string, startMs: number, endMs: number): Promise<{ total: number; errors: number }>;
}

export interface RunApiDeps {
  project: string;
  region: string;
  service: string;
  accessToken(): Promise<string>;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  baseUrl?: string;
  monitoringUrl?: string;
}

export function createCloudRunApi(deps: RunApiDeps): CloudRunApi {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const base = deps.baseUrl ?? CLOUD_RUN_API;
  const name = `projects/${encodeURIComponent(deps.project)}/locations/${encodeURIComponent(deps.region)}/services/${encodeURIComponent(deps.service)}`;

  async function call<T>(url: string, schema: z.ZodType<T>, what: string, init: RequestInit = {}): Promise<T> {
    const token = await deps.accessToken();
    const res = await doFetch(url, {
      ...init,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const e = errorSchema.safeParse(body);
      throw new RunApiError(res.status, e.success ? e.data.error.status : undefined, what);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error(`Cloud Run API ${what}: unexpected response shape`);
    return parsed.data;
  }

  return {
    getService: () => call(`${base}/${name}`, runServiceSchema, "get service"),

    async updateService(service) {
      const out: Record<string, unknown> = { ...service };
      for (const k of OUTPUT_ONLY) delete out[k];
      let op = await call(`${base}/${name}`, operationSchema, "update service", { method: "PATCH", body: JSON.stringify(out) });
      const deadline = now() + OPERATION_TIMEOUT_MS;
      while (op.done !== true) {
        if (!op.name || !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/operations\/[A-Za-z0-9_-]+$/.test(op.name)) throw new Error("Cloud Run API update service: no operation to wait on");
        if (now() > deadline) throw new Error("Cloud Run API update service: timed out waiting for the operation");
        await sleep(OPERATION_POLL_MS);
        op = await call(`${base}/${op.name}`, operationSchema, "get operation");
      }
      if (op.error) throw new RunApiError(200, `operation error ${op.error.code ?? "?"}`, "update service");
    },

    getRevision: (revision) => call(`${base}/${name}/revisions/${encodeURIComponent(revision)}`, runRevisionSchema, "get revision"),

    async requestCounts(revision, startMs, endMs) {
      const url = new URL(`${deps.monitoringUrl ?? MONITORING_API}/projects/${encodeURIComponent(deps.project)}/timeSeries`);
      const q = url.searchParams;
      q.set(
        "filter",
        `metric.type="run.googleapis.com/request_count" AND resource.type="cloud_run_revision" AND resource.label.service_name="${deps.service}" AND resource.label.revision_name="${revision}"`,
      );
      q.set("interval.startTime", new Date(startMs).toISOString());
      q.set("interval.endTime", new Date(endMs).toISOString());
      q.set("aggregation.alignmentPeriod", `${Math.max(60, Math.ceil((endMs - startMs) / 1000))}s`);
      q.set("aggregation.perSeriesAligner", "ALIGN_DELTA");
      q.set("aggregation.crossSeriesReducer", "REDUCE_SUM");
      q.set("aggregation.groupByFields", "metric.label.response_code_class");
      const page = await call(
        url.toString(),
        z.object({
          timeSeries: z
            .array(z.object({ metric: z.object({ labels: z.record(z.string(), z.string()).optional() }), points: z.array(z.object({ value: z.object({ int64Value: z.string().regex(/^[0-9]{1,15}$/).optional() }) })).optional() }))
            .optional(),
        }),
        "list time series",
      );
      let total = 0;
      let errors = 0;
      for (const ts of page.timeSeries ?? []) {
        const n = (ts.points ?? []).reduce((sum, p) => sum + Number(p.value.int64Value ?? "0"), 0);
        total += n;
        if (ts.metric.labels?.response_code_class === "5xx") errors += n;
      }
      return { total, errors };
    },
  };
}
