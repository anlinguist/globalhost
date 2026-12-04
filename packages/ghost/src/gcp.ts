/**
 * Google Cloud, over REST with the service's own identity from the metadata server (sa:globalhost-ghost). No client
 * library: four small APIs, each wrapped behind an interface the rest of the backend uses, so tests run on fakes.
 *
 * - ObjectStore: GCS objects in the control bucket (memory summaries, chat transcripts, the usage ledger, the refresh
 *   lease), with generation preconditions for compare-and-swap. BlobStore: chat attachments' bytes, create-only.
 * - GrantVault: the owner's MCP grant, sealed with Cloud KMS (only this identity may use the key) and kept as the
 *   newest version of one Secret Manager secret (ADR-0024 §4). Older versions are destroyed after each write.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";
const TIMEOUT_MS = 10_000;

export class GcpError extends Error {
  override name = "GcpError";
  constructor(
    readonly what: string,
    readonly status: number,
  ) {
    super(`${what}: HTTP ${status}`);
  }
}

/** Access tokens for this service's identity, cached until a minute before they expire. */
export class MetadataCredentials {
  #token: { value: string; exp: number } | undefined;
  constructor(
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
    private readonly now: () => number = Date.now,
  ) {}

  async accessToken(): Promise<string> {
    if (this.#token && this.#token.exp - 60_000 > this.now()) return this.#token.value;
    const r = await this.fetchImpl(`${METADATA}/token`, { headers: { "metadata-flavor": "Google" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new GcpError("metadata token", r.status);
    const body = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || typeof body.expires_in !== "number") throw new GcpError("metadata token shape", 200);
    this.#token = { value: body.access_token, exp: this.now() + body.expires_in * 1000 };
    return body.access_token;
  }

  /** A Google identity token for `audience` with the email claim (ADR-0014's rule matches `sub` and `email`). */
  async identityToken(audience: string): Promise<string> {
    const q = new URLSearchParams({ audience, format: "full" });
    const r = await this.fetchImpl(`${METADATA}/identity?${q}`, { headers: { "metadata-flavor": "Google" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new GcpError("metadata identity", r.status);
    return (await r.text()).trim();
  }
}

// ---- objects ------------------------------------------------------------------------------------------------------

export interface StoredObject {
  body: string;
  generation: string;
}

export interface ObjectStore {
  /** `maxBytes` (default 256 KiB) refuses anything larger. */
  read(name: string, maxBytes?: number): Promise<StoredObject | null>;
  /** `ifGenerationMatch` "0" creates only. "conflict" when the precondition fails. */
  write(name: string, body: string, ifGenerationMatch?: string): Promise<"ok" | "conflict">;
  /** Deletes; a missing object or a failed precondition is not an error. */
  delete(name: string, ifGenerationMatch?: string): Promise<void>;
}

/** Binary objects (chat attachments). Kept apart from ObjectStore, whose bodies are small JSON text. */
export interface BlobStore {
  /** Creates only (an id names one upload, never replaced). "conflict" when the name exists. */
  putBlob(name: string, bytes: Uint8Array, contentType: string): Promise<"ok" | "conflict">;
  /** null when missing; throws when larger than `maxBytes`. */
  getBlob(name: string, maxBytes: number): Promise<Uint8Array | null>;
}

const DEFAULT_READ_MAX = 256 * 1024;

export function gcsStore(bucket: string, creds: MetadataCredentials, fetchImpl: FetchLike = (u, i) => fetch(u, i)): ObjectStore & BlobStore {
  const auth = async (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${await creds.accessToken()}`, ...extra });
  const base = (name: string) => `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}`;
  return {
    async read(name, maxBytes = DEFAULT_READ_MAX) {
      const meta = await fetchImpl(base(name), { headers: await auth(), signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (meta.status === 404) return null;
      if (!meta.ok) throw new GcpError("gcs read", meta.status);
      const { generation, size } = (await meta.json()) as { generation: string; size?: string };
      if (Number(size ?? 0) > maxBytes) throw new GcpError("gcs read too large", 200);
      const data = await fetchImpl(`${base(name)}?alt=media&generation=${encodeURIComponent(generation)}`, { headers: await auth(), signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (data.status === 404) return null;
      if (!data.ok) throw new GcpError("gcs read", data.status);
      const body = await data.text();
      if (Buffer.byteLength(body) > maxBytes) throw new GcpError("gcs read too large", 200);
      return { body, generation };
    },
    async putBlob(name, bytes, contentType) {
      const params = new URLSearchParams({ uploadType: "media", name, ifGenerationMatch: "0" });
      const r = await fetchImpl(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?${params}`, {
        method: "POST",
        headers: await auth({ "content-type": contentType }),
        body: bytes,
        signal: AbortSignal.timeout(60_000),
      });
      if (r.status === 412) return "conflict";
      if (!r.ok) throw new GcpError("gcs put", r.status);
      return "ok";
    },
    async getBlob(name, maxBytes) {
      const meta = await fetchImpl(base(name), { headers: await auth(), signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (meta.status === 404) return null;
      if (!meta.ok) throw new GcpError("gcs get", meta.status);
      const { generation, size } = (await meta.json()) as { generation: string; size?: string };
      if (Number(size ?? 0) > maxBytes) throw new GcpError("gcs get too large", 200);
      const data = await fetchImpl(`${base(name)}?alt=media&generation=${encodeURIComponent(generation)}`, { headers: await auth(), signal: AbortSignal.timeout(60_000) });
      if (data.status === 404) return null;
      if (!data.ok) throw new GcpError("gcs get", data.status);
      const bytes = new Uint8Array(await data.arrayBuffer());
      if (bytes.byteLength > maxBytes) throw new GcpError("gcs get too large", 200);
      return bytes;
    },
    async write(name, body, ifGenerationMatch) {
      const params = new URLSearchParams({ uploadType: "media", name });
      if (ifGenerationMatch !== undefined) params.set("ifGenerationMatch", ifGenerationMatch);
      const r = await fetchImpl(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?${params}`, {
        method: "POST",
        headers: await auth({ "content-type": "application/json" }),
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (r.status === 412) return "conflict";
      if (!r.ok) throw new GcpError("gcs write", r.status);
      return "ok";
    },
    async delete(name, ifGenerationMatch) {
      const q = ifGenerationMatch === undefined ? "" : `?ifGenerationMatch=${encodeURIComponent(ifGenerationMatch)}`;
      const r = await fetchImpl(`${base(name)}${q}`, { method: "DELETE", headers: await auth(), signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (r.status === 404 || r.status === 412 || r.ok) return;
      throw new GcpError("gcs delete", r.status);
    },
  };
}

// ---- the sealed grant -----------------------------------------------------------------------------------------------

/** Stores one small JSON value sealed under KMS. `load` returns null when nothing (or a cleared value) is stored. */
export interface GrantVault {
  load(): Promise<string | null>;
  /** null clears it. */
  save(value: string | null): Promise<void>;
}

/** Associated data bound into every KMS ciphertext, so a ciphertext from another use of the key can't be swapped in. */
export const GRANT_AAD = "globalhost-ghost:mcp-grant:v1";
const CLEARED = "cleared";

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");

export function kmsSecretVault(o: { secret: string; kmsKey: string; creds: MetadataCredentials; fetchImpl?: FetchLike }): GrantVault {
  const fetchImpl = o.fetchImpl ?? ((u, i) => fetch(u, i));
  const call = async (what: string, url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = { authorization: `Bearer ${await o.creds.accessToken()}`, "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) };
    return fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) }).then((r) => {
      if (!r.ok && r.status !== 404) throw new GcpError(what, r.status);
      return r;
    });
  };
  const sm = "https://secretmanager.googleapis.com/v1";
  const kms = "https://cloudkms.googleapis.com/v1";
  const aad = b64(GRANT_AAD);

  async function seal(plaintext: string): Promise<string> {
    const r = await call("kms encrypt", `${kms}/${o.kmsKey}:encrypt`, { method: "POST", body: JSON.stringify({ plaintext: b64(plaintext), additionalAuthenticatedData: aad }) });
    const body = (await r.json()) as { ciphertext?: unknown };
    if (typeof body.ciphertext !== "string") throw new GcpError("kms encrypt shape", 200);
    return body.ciphertext;
  }
  async function open(ciphertext: string): Promise<string> {
    const r = await call("kms decrypt", `${kms}/${o.kmsKey}:decrypt`, { method: "POST", body: JSON.stringify({ ciphertext, additionalAuthenticatedData: aad }) });
    const body = (await r.json()) as { plaintext?: unknown };
    if (typeof body.plaintext !== "string") throw new GcpError("kms decrypt shape", 200);
    return Buffer.from(body.plaintext, "base64").toString("utf8");
  }

  return {
    async load() {
      const r = await call("secret access", `${sm}/${o.secret}/versions/latest:access`);
      if (r.status === 404) return null;
      const body = (await r.json()) as { payload?: { data?: unknown } };
      if (typeof body.payload?.data !== "string") throw new GcpError("secret access shape", 200);
      const plaintext = await open(Buffer.from(body.payload.data, "base64").toString("utf8"));
      return plaintext === CLEARED ? null : plaintext;
    },
    async save(value) {
      const ciphertext = await seal(value ?? CLEARED);
      const added = await call("secret add", `${sm}/${o.secret}:addVersion`, { method: "POST", body: JSON.stringify({ payload: { data: b64(ciphertext) } }) });
      const { name } = (await added.json()) as { name?: unknown };
      // Older versions go: only the newest grant is ever usable, and each enabled version is billed.
      const list = await call("secret list", `${sm}/${o.secret}/versions?filter=${encodeURIComponent("state:ENABLED")}&pageSize=50`);
      const versions = ((await list.json()) as { versions?: { name?: unknown }[] }).versions ?? [];
      for (const v of versions) {
        if (typeof v.name !== "string" || v.name === name) continue;
        await call("secret destroy", `${sm}/${v.name}:destroy`, { method: "POST", body: "{}" }).catch(() => undefined);
      }
    },
  };
}

// ---- in-memory fakes (tests, and local runs without GCP) --------------------------------------------------------------

export class MemoryStore implements ObjectStore, BlobStore {
  readonly objects = new Map<string, StoredObject>();
  readonly blobs = new Map<string, { bytes: Uint8Array; contentType: string }>();
  #gen = 0;
  async read(name: string, maxBytes = DEFAULT_READ_MAX) {
    const o = this.objects.get(name) ?? null;
    if (o && Buffer.byteLength(o.body) > maxBytes) throw new GcpError("gcs read too large", 200);
    return o;
  }
  async putBlob(name: string, bytes: Uint8Array, contentType: string) {
    if (this.blobs.has(name)) return "conflict" as const;
    this.blobs.set(name, { bytes: Uint8Array.from(bytes), contentType });
    return "ok" as const;
  }
  async getBlob(name: string, maxBytes: number) {
    const b = this.blobs.get(name);
    if (!b) return null;
    if (b.bytes.byteLength > maxBytes) throw new GcpError("gcs get too large", 200);
    return b.bytes;
  }
  async write(name: string, body: string, ifGenerationMatch?: string) {
    const cur = this.objects.get(name);
    if (ifGenerationMatch !== undefined && (cur?.generation ?? "0") !== ifGenerationMatch) return "conflict" as const;
    this.objects.set(name, { body, generation: String(++this.#gen) });
    return "ok" as const;
  }
  async delete(name: string, ifGenerationMatch?: string) {
    if (ifGenerationMatch === undefined) this.blobs.delete(name);
    const cur = this.objects.get(name);
    if (cur && (ifGenerationMatch === undefined || cur.generation === ifGenerationMatch)) this.objects.delete(name);
  }
}

export class MemoryVault implements GrantVault {
  value: string | null = null;
  saves = 0;
  failNextSave = false;
  async load() {
    return this.value;
  }
  async save(v: string | null) {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new GcpError("secret add", 503);
    }
    this.saves++;
    this.value = v;
  }
}
