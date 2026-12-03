// The static share page's own module (ship-page/share/share-core.js), loaded as-is (no bundler, no copy), typed for the
// tests, plus a fake Workers KV namespace for the MCP Worker's SHARES binding.
import { pathToFileURL } from "node:url";
import type { ShareFields, ShareLink, ShareLinkResult } from "@globalhost/core";
import type { SharesKv } from "../src/config.js";
import { SHIP_PAGE_DIR } from "./ship-page.js";

interface Credentials {
  get(o: { publicKey: { challenge: Uint8Array; rpId: string; userVerification: string; allowCredentials: Array<{ type: string; id: Uint8Array }>; timeout: number } }): Promise<unknown>;
}

export interface ShareCore {
  SHIP_ORIGIN: string;
  SHIP_RP_ID: string;
  SHARE_CONFIRM_ENDPOINT: string;
  LINK_MAX_AGE_S: number;
  SHARE_MAX_LIFETIME_S: number;
  SHARE_MAX_HOSTS: number;
  parseGuestHost(host: string): { product: string; part: string; key: string; pr: number } | null;
  isShareEmail(email: unknown): boolean;
  fragmentOf(hash: string): string;
  parseShareLink(raw: string): ShareLinkResult;
  freshness(iat: number, nowS: number): "ok" | "expired" | "future";
  shareChallengeMessage(f: ShareFields): string;
  shareChallengeBytes(f: ShareFields): Promise<Uint8Array>;
  shareChallenge(f: ShareFields): Promise<string>;
  splitEmail(email: string): { local: string; domain: string };
  lifetimeText(iat: number, exp: number): string;
  guestLinks(hosts: string[]): string[];
  b64url(b: ArrayBuffer | Uint8Array): string;
  confirmShare(deps: { link: ShareLink; nowS: number; credentials: Credentials; fetch: (url: string, init: RequestInit) => Promise<Response> }): Promise<{ status: number; done: boolean; message: string }>;
}

export const SHARE_DIR = `${SHIP_PAGE_DIR}share/`;
export const shareCore = (await import(pathToFileURL(`${SHARE_DIR}share-core.js`).href)) as ShareCore;

/** An in-memory KV namespace with expirations (Date.now, so fake timers move it), an op log and injectable failures. */
export class FakeKv implements SharesKv {
  readonly data = new Map<string, { value: string; expiration?: number }>();
  /** Shared with the GitHub write log in tests that check ordering. */
  constructor(readonly events: string[] = []) {}
  failPut: (key: string) => boolean = () => false;
  failDelete: (key: string) => boolean = () => false;

  private live(key: string) {
    const e = this.data.get(key);
    if (!e) return undefined;
    if (e.expiration !== undefined && e.expiration <= Date.now() / 1000) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }
  async get(key: string): Promise<string | null> {
    this.events.push(`kv:get:${key}`);
    return this.live(key)?.value ?? null;
  }
  async put(key: string, value: string, options?: { expiration?: number }): Promise<void> {
    this.events.push(`kv:put:${key}`);
    if (this.failPut(key)) throw new Error("kv put failed");
    if (options?.expiration !== undefined && options.expiration < Date.now() / 1000 + 60) throw new Error("expiration too soon");
    this.data.set(key, { value, ...(options?.expiration !== undefined ? { expiration: options.expiration } : {}) });
  }
  async delete(key: string): Promise<void> {
    this.events.push(`kv:delete:${key}`);
    if (this.failDelete(key)) throw new Error("kv delete failed");
    this.data.delete(key);
  }
  async list(options: { prefix: string; cursor?: string; limit?: number }) {
    const names = [...this.data.keys()].filter((k) => k.startsWith(options.prefix) && this.live(k)).sort();
    const start = options.cursor ? Number(options.cursor) : 0;
    const limit = Math.min(options.limit ?? 1000, 2); // small pages, so paging is exercised
    const page = names.slice(start, start + limit);
    const done = start + limit >= names.length;
    return {
      keys: page.map((name) => ({ name, ...(this.data.get(name)!.expiration !== undefined ? { expiration: this.data.get(name)!.expiration } : {}) })),
      list_complete: done,
      ...(done ? {} : { cursor: String(start + limit) }),
    };
  }
}
