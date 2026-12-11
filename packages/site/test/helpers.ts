// Test doubles for the site Worker: a static-assets binding backed by public/, an Email Service binding that records
// what it was asked to send, and a fetch that plays Turnstile's siteverify.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LogEntry, SendEmailLike } from "../src/contact.js";
import { SITEVERIFY } from "../src/contact.js";
import type { AssetsLike, Deps, Env } from "../src/index.js";

export const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
export const read = (name: string): string => readFileSync(join(PUBLIC, name), "utf8");

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
};

/** Serves public/ the way the assets binding is configured: `/` is index.html, a miss is 404.html with status 404. */
export const assets: AssetsLike = {
  fetch(request) {
    const path = new URL(request.url).pathname;
    const name = path === "/" ? "index.html" : path.slice(1);
    const type = TYPES[name.split(".").pop() ?? ""];
    try {
      if (!type || name.includes("..")) throw new Error("miss");
      return Promise.resolve(new Response(read(name), { headers: { "content-type": type } }));
    } catch {
      return Promise.resolve(new Response(read("404.html"), { status: 404, headers: { "content-type": TYPES.html as string } }));
    }
  },
};

export type Sent = Parameters<SendEmailLike["send"]>[0];

export interface World {
  env: Env;
  deps: Deps;
  sent: Sent[];
  logs: LogEntry[];
  /** Every siteverify call's form body. */
  verifies: URLSearchParams[];
}

export interface WorldOptions {
  env?: Partial<Env>;
  /** What siteverify answers, or "throw" for a network failure. */
  siteverify?: unknown;
  /** Makes the email binding fail with this error. */
  sendError?: Error;
}

export const TO = "owner@example.com";
export const SECRET = "turnstile-secret-for-tests";
export const SITEKEY = "0x4AAAAAAAtestsitekey";

export function world(opts: WorldOptions = {}): World {
  const sent: Sent[] = [];
  const logs: LogEntry[] = [];
  const verifies: URLSearchParams[] = [];
  const answer = "siteverify" in opts ? opts.siteverify : { success: true, hostname: "globalhost.ai" };
  return {
    sent,
    logs,
    verifies,
    env: {
      ASSETS: assets,
      EMAIL: {
        send(message) {
          if (opts.sendError) return Promise.reject(opts.sendError);
          sent.push(message);
          return Promise.resolve({ messageId: "m-1" });
        },
      },
      CONTACT_TO: TO,
      TURNSTILE_SECRET: SECRET,
      TURNSTILE_SITEKEY: SITEKEY,
      ...opts.env,
    },
    deps: {
      log: (e) => logs.push(e),
      fetch(input, init) {
        if (input !== SITEVERIFY) throw new Error(`unexpected fetch ${input}`);
        verifies.push(new URLSearchParams(String(init.body)));
        if (answer === "throw") return Promise.reject(new Error("network"));
        return Promise.resolve(new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } }));
      },
    },
  };
}
