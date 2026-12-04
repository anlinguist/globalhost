/**
 * Preview screenshots in briefings (ADR-0024, amendment 2026-12-04 "Screenshots in briefings").
 *
 * When the briefed item is a PR, the backend looks for the screenshots the product's preview workflow took of its head
 * commit: `gs://<bucket>/pr-<n>/<sha12>/results.json` and the PNGs it lists. Everything that picks the objects comes from
 * trusted state, never from the model or from text on the item:
 *   - the bucket, from the backend's own config (`GHOST_PREVIEW_BUCKETS`, set by Pulumi from the `previews` config),
 *     keyed by the repository's immutable ID;
 *   - the PR number and head commit, from the item's structured copy the backend read itself;
 *   - the file names, from results.json, which the workflow checked after the browser ran (route, viewport, a plain
 *     PNG name) and which is checked again here.
 * The bucket is public-read by object (not listable), which is how the PR comment shows the same images, so reading it
 * needs no credential. Up to four are picked: one per route, mobile preferred, routes the builder named first.
 *
 * The images are still pictures of PR code: anything written in them is data, like any other untrusted text.
 */
import { z } from "zod";

export const MAX_SHOTS = 4;
/** What the app's shot route and this reader accept, per image. */
export const MAX_SHOT_BYTES = 8 * 1024 * 1024;
/** What goes to the model: the API's per-image limits (5 MB as base64, 8000 px a side), with room to spare. */
export const MODEL_MAX_BYTES = 3_750_000;
export const MODEL_MAX_SIDE = 8000;
const RESULTS_MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;

const ROUTE = /^\/[A-Za-z0-9/_.~-]{0,100}$/;
export const isShotRoute = (s: string): boolean => ROUTE.test(s) && !s.includes("..") && !s.includes("//");
export const SHOT_FILE = /^(desktop|mobile)-[A-Za-z0-9-]{1,120}\.png$/;
export const BUCKET = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
export const REPO_ID = /^[1-9][0-9]{0,19}$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** One screenshot as the app and the transcript know it: enough to build `/api/ghost/shot/…`, and its route label. */
export interface Shot {
  route: string;
  vp: "mobile" | "desktop";
  file: string;
  targeted: boolean;
}

/** The screenshots picked for one PR head. */
export interface ShotSet {
  repoId: string;
  pr: number;
  sha12: string;
  shots: Shot[];
}

export interface LoadedShot extends Shot {
  bytes: Uint8Array;
  width: number;
  height: number;
}

const ResultSchema = z.object({
  route: z.string().max(101),
  vp: z.enum(["desktop", "mobile"]),
  status: z.number().int().min(0).max(999),
  file: z.string().max(140),
  targeted: z.boolean().optional(),
});
const ResultsSchema = z.array(z.unknown()).max(40);

/** The dimensions in a PNG's IHDR, or null if `bytes` isn't a PNG. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24 || PNG_MAGIC.some((b, i) => bytes[i] !== b)) return null;
  // The first chunk must be IHDR.
  if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * The shots to show from a results.json body: entries that check out (route, viewport, file name matching the viewport,
 * a 2xx/3xx page), one per route (mobile if there is one), routes the builder named first, at most four.
 */
export function pickShots(raw: unknown): Shot[] {
  const list = ResultsSchema.safeParse(raw);
  if (!list.success) return [];
  const ok: Shot[] = [];
  for (const entry of list.data) {
    const r = ResultSchema.safeParse(entry);
    if (!r.success) continue;
    const e = r.data;
    if (!isShotRoute(e.route) || !SHOT_FILE.test(e.file) || !e.file.startsWith(`${e.vp}-`) || e.status < 200 || e.status >= 400) continue;
    ok.push({ route: e.route, vp: e.vp, file: e.file, targeted: e.targeted === true });
  }
  const byRoute = new Map<string, Shot>();
  for (const s of ok) {
    const had = byRoute.get(s.route);
    if (!had || (had.vp === "desktop" && s.vp === "mobile")) byRoute.set(s.route, { ...s, targeted: s.targeted || had?.targeted === true });
  }
  const all = [...byRoute.values()];
  return [...all.filter((s) => s.targeted), ...all.filter((s) => !s.targeted)].slice(0, MAX_SHOTS);
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Reads a response body up to `max` bytes; null past it. */
async function readCapped(resp: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(resp.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export const objectUrl = (bucket: string, pr: number, sha12: string, file: string): string =>
  `https://storage.googleapis.com/${bucket}/pr-${pr}/${sha12}/${file}`;

/** Reads preview screenshots from the products' public screenshot buckets. */
export class PreviewShots {
  constructor(
    /** Repository ID → its screenshot bucket (trusted config). */
    private readonly buckets: ReadonlyMap<string, string>,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
  ) {}

  private async get(url: string, max: number): Promise<Uint8Array | null> {
    try {
      const resp = await this.fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (resp.status !== 200) return null;
      return await readCapped(resp, max);
    } catch {
      return null;
    }
  }

  /**
   * The screenshots to show for a PR head, or null when there are none (no bucket for this repo, a bad head, no
   * results.json yet, or nothing in it that checks out).
   */
  async find(repoId: string, pr: number, headSha: unknown): Promise<ShotSet | null> {
    const bucket = this.buckets.get(repoId);
    if (!bucket || !BUCKET.test(bucket) || !REPO_ID.test(repoId)) return null;
    if (!Number.isInteger(pr) || pr < 1 || pr > 9_999_999) return null;
    // The MCP server's structured item carries the head's first 12 hex (the bucket path's own sha12); a full SHA works too.
    if (typeof headSha !== "string" || !/^(?:[0-9a-f]{12}|[0-9a-f]{40})$/.test(headSha)) return null;
    const sha12 = headSha.slice(0, 12);
    const body = await this.get(objectUrl(bucket, pr, sha12, "results.json"), RESULTS_MAX_BYTES);
    if (!body) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return null;
    }
    const shots = pickShots(raw);
    return shots.length ? { repoId, pr, sha12, shots } : null;
  }

  /** The images themselves, each a PNG within the size cap; any other is left out. */
  async load(set: ShotSet): Promise<LoadedShot[]> {
    const bucket = this.buckets.get(set.repoId);
    if (!bucket) return [];
    const got = await Promise.all(
      set.shots.map(async (s): Promise<LoadedShot | null> => {
        if (!SHOT_FILE.test(s.file)) return null;
        const bytes = await this.get(objectUrl(bucket, set.pr, set.sha12, s.file), MAX_SHOT_BYTES);
        const size = bytes ? pngSize(bytes) : null;
        return bytes && size ? { ...s, bytes, ...size } : null;
      }),
    );
    return got.filter((s): s is LoadedShot => s !== null);
  }
}

/** Whether an image may go to the model as it is (the API refuses bigger ones; the strip still shows them). */
export const fitsModel = (s: LoadedShot): boolean => s.bytes.byteLength <= MODEL_MAX_BYTES && s.width <= MODEL_MAX_SIDE && s.height <= MODEL_MAX_SIDE;

/** `GHOST_PREVIEW_BUCKETS`: `{"<repo id>": "<bucket>"}`. */
export const PreviewBucketsSchema = z
  .record(z.string().regex(REPO_ID), z.string().regex(BUCKET))
  .refine((r) => Object.keys(r).length <= 50);
