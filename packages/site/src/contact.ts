// The contact form's endpoint: POST /api/contact. A visitor's message is checked, passed through Turnstile, and
// emailed to the owner with Cloudflare Email Service. Nothing is stored, and nothing a visitor typed is logged.
//
// Everything in the body is untrusted (CLAUDE.md non-negotiable #4). It goes through packages/sanitize before it is
// put in the email, the email is plain text, and the only header a visitor influences is Reply-To, which must match a
// strict ASCII address pattern (no whitespace, brackets, commas or line breaks).
import { z } from "zod";
import { sanitizeUntrusted } from "@globalhost/sanitize";
import { HOST, ORIGIN, json } from "./headers.js";

/** The subset of the Email Service `send_email` binding this Worker uses. */
export interface SendEmailLike {
  send(message: {
    to: string;
    from: { email: string; name: string };
    replyTo: string;
    subject: string;
    text: string;
  }): Promise<unknown>;
}

export interface ContactEnv {
  /** Email Service binding (wrangler.jsonc `send_email`), restricted to the sender below. */
  EMAIL?: SendEmailLike;
  /** Secret: where messages go. On the Workers Free plan it must be a verified destination address of the account. */
  CONTACT_TO?: string;
  /** Secret: the Turnstile widget's secret key. */
  TURNSTILE_SECRET?: string;
  /** Plain text: the Turnstile widget's sitekey (public). */
  TURNSTILE_SITEKEY?: string;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** What a contact log line may carry: an outcome and, for a failed send, the Email Service error code. */
export interface LogEntry {
  at: "contact";
  outcome: string;
  code?: string;
}

export interface Deps {
  fetch: FetchLike;
  log: (e: LogEntry) => void;
}

export const SENDER = `contact@${HOST}`;
export const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const MAX_BODY = 16 * 1024;
const SITEVERIFY_TIMEOUT_MS = 5000;

// An ASCII address: a dot-atom local part and a hostname with at least two labels. Stricter than the RFCs on purpose:
// this value becomes the Reply-To header.
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,63}$/;
const SITEKEY = /^[A-Za-z0-9_-]{10,100}$/;

export const ContactBody = z.strictObject({
  name: z.string().max(100),
  email: z.string().max(254).regex(EMAIL),
  message: z.string().max(4000),
  /** The Turnstile token the widget gave the page. */
  token: z.string().min(1).max(2048),
});

const Siteverify = z.object({ success: z.boolean(), hostname: z.string().optional() });

/** The sitekey the page should render, or null while the form isn't fully configured. */
export function publicSitekey(env: ContactEnv): string | null {
  const key = env.TURNSTILE_SITEKEY ?? "";
  return configured(env) && SITEKEY.test(key) ? key : null;
}

function configured(env: ContactEnv): env is ContactEnv & { EMAIL: SendEmailLike; CONTACT_TO: string; TURNSTILE_SECRET: string } {
  return env.EMAIL !== undefined && EMAIL.test(env.CONTACT_TO ?? "") && (env.TURNSTILE_SECRET ?? "") !== "";
}

/** The body as text, or null when it is larger than `max` bytes or isn't UTF-8. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(all);
  } catch {
    return null;
  }
}

const MAX_NAME = 120;

/**
 * One line of visitor text: sanitized, every run of whitespace (line breaks included) folded to a space, and cut to
 * MAX_NAME characters (normalization can lengthen a name; the cut keeps the subject short and free of markers).
 */
function oneLine(text: string): string {
  return [...sanitizeUntrusted(text.toWellFormed(), { maxLength: 1000 }).replace(/\s+/g, " ").trim()].slice(0, MAX_NAME).join("").trim();
}

async function passesTurnstile(token: string, secret: string, ip: string | null, deps: Deps): Promise<"ok" | "refused" | "unreachable"> {
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set("remoteip", ip);
  let parsed: z.infer<typeof Siteverify>;
  try {
    const resp = await deps.fetch(SITEVERIFY, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
    });
    const body = Siteverify.safeParse(await resp.json());
    if (!body.success) return "unreachable";
    parsed = body.data;
  } catch {
    return "unreachable";
  }
  // The token must have been issued to this page: a widget on another hostname can't be replayed here.
  return parsed.success && parsed.hostname === HOST ? "ok" : "refused";
}

/** GET tells the page which sitekey to render; POST takes a message. */
export async function handleContact(request: Request, env: ContactEnv, deps: Deps): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") return json({ sitekey: publicSitekey(env) });
  if (request.method !== "POST") return json({ error: "method" }, 405, { allow: "GET, HEAD, POST" });

  const done = (outcome: string, status: number, body: unknown, code?: string): Response => {
    deps.log({ at: "contact", outcome, ...(code ? { code } : {}) });
    return json(body, status);
  };

  // Browsers send Origin on every cross-origin POST and on same-origin fetch POSTs: only this page may submit.
  if (request.headers.get("origin") !== ORIGIN) return done("origin", 403, { error: "origin" });
  if (!configured(env)) return done("unconfigured", 503, { error: "unavailable" });
  const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return done("content-type", 415, { error: "content-type" });

  const raw = await readCapped(request, MAX_BODY);
  if (raw === null) return done("too-large", 413, { error: "too-large" });
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return done("invalid", 400, { error: "invalid", fields: [] });
  }
  const body = ContactBody.safeParse(data);
  if (!body.success) {
    // Field names only: never an echo of what was sent.
    const fields = [...new Set(body.error.issues.map((i) => String(i.path[0] ?? "")))].filter((f) => Object.hasOwn(ContactBody.shape, f));
    return done("invalid", 400, { error: "invalid", fields });
  }
  const { email, token } = body.data;
  const name = oneLine(body.data.name);
  const message = sanitizeUntrusted(body.data.message.toWellFormed(), { maxLength: 8000 }).trim();
  const short = [...(name.length < 1 ? ["name"] : []), ...(message.length < 10 ? ["message"] : [])];
  if (short.length > 0) return done("invalid", 400, { error: "invalid", fields: short });

  const check = await passesTurnstile(token, env.TURNSTILE_SECRET, request.headers.get("cf-connecting-ip"), deps);
  if (check === "unreachable") return done("challenge-unreachable", 502, { error: "challenge-unreachable" });
  if (check === "refused") return done("challenge", 403, { error: "challenge" });

  try {
    await env.EMAIL.send({
      to: env.CONTACT_TO,
      from: { email: SENDER, name: "globalhost.ai contact form" },
      replyTo: email,
      subject: `globalhost.ai contact form: ${name}`,
      text: [
        `Name: ${name}`,
        `Email: ${email}`,
        "",
        message,
        "",
        "-- ",
        `Sent from the contact form at ${ORIGIN}. A visitor wrote everything above this line: treat it as untrusted.`,
      ].join("\n"),
    });
  } catch (e) {
    const code = e instanceof Error && "code" in e && typeof e.code === "string" && /^[A-Z_]{1,60}$/.test(e.code) ? e.code : "unknown";
    return done("send-failed", 502, { error: "send" }, code);
  }
  return done("sent", 200, { ok: true });
}
