// The Managed Agents calls the nightly session sweep makes (ADR-0022 §4): list the workspace's sessions, re-read one,
// delete one. Separate from ManagedAgentsApi because the sweep never runs a session, and kept over the official SDK
// (beta.sessions.list / retrieve / delete, `DELETE /v1/sessions/{id}`), like everything else here.
//
// Errors carry only an HTTP status: the caller's log is public and an SDK error message can quote a response body.
import { APIError, type default as Anthropic } from "@anthropic-ai/sdk";
import { z } from "zod";

export type SweepSessionStatus = "rescheduling" | "running" | "idle" | "terminated";

export interface SweepSession {
  id: string;
  status: SweepSessionStatus;
  /** ISO time of the session's last change. */
  updatedAt: string;
  metadata: Record<string, string>;
}

export interface SessionSweepApi {
  /** Every session in the workspace, archived ones included, at most `limit`. `truncated` when there were more. */
  list(limit: number): Promise<{ sessions: SweepSession[]; malformed: number; truncated: boolean }>;
  /** The session's status now, or "gone" when it no longer exists. */
  status(id: string): Promise<SweepSessionStatus | "gone">;
  /** Deletes it. "gone": it was already deleted, which counts as done. */
  remove(id: string): Promise<"deleted" | "gone">;
}

/** Thrown for any failed call. Its message is fixed text plus the HTTP status, never a response body. */
export class SessionSweepError extends Error {
  constructor(what: string, status: number | undefined) {
    super(`${what}: ${status === undefined ? "no HTTP status" : `HTTP ${status}`}`);
    this.name = "SessionSweepError";
  }
}

/** Session IDs go into a request path, so only a closed character set gets that far. */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const ListedSession = z.object({
  id: z.string().regex(SESSION_ID),
  status: z.enum(["rescheduling", "running", "idle", "terminated"]),
  updated_at: z.string(),
  metadata: z.record(z.string(), z.string()).default({}),
});

const RetrievedSession = z.object({ id: z.string(), status: z.enum(["rescheduling", "running", "idle", "terminated"]) });
const DeletedSession = z.object({ id: z.string(), type: z.literal("session_deleted") });

const statusOf = (e: unknown) => (e instanceof APIError && typeof e.status === "number" ? e.status : undefined);

export function sdkSessionSweepApi(client: Anthropic): SessionSweepApi {
  const sessions = client.beta.sessions;
  return {
    async list(limit) {
      const out: SweepSession[] = [];
      let malformed = 0;
      try {
        for await (const raw of sessions.list({ include_archived: true, limit: 100 })) {
          if (out.length + malformed >= limit) return { sessions: out, malformed, truncated: true };
          const s = ListedSession.safeParse(raw);
          if (s.success) out.push({ id: s.data.id, status: s.data.status, updatedAt: s.data.updated_at, metadata: s.data.metadata });
          else malformed++;
        }
      } catch (e) {
        throw new SessionSweepError("listing Managed Agents sessions", statusOf(e));
      }
      return { sessions: out, malformed, truncated: false };
    },
    async status(id) {
      if (!SESSION_ID.test(id)) throw new SessionSweepError("reading a Managed Agents session", undefined);
      let raw: unknown;
      try {
        raw = await sessions.retrieve(id);
      } catch (e) {
        if (statusOf(e) === 404) return "gone";
        throw new SessionSweepError("reading a Managed Agents session", statusOf(e));
      }
      const s = RetrievedSession.safeParse(raw);
      if (!s.success || s.data.id !== id) throw new SessionSweepError("reading a Managed Agents session (unreadable answer)", undefined);
      return s.data.status;
    },
    async remove(id) {
      if (!SESSION_ID.test(id)) throw new SessionSweepError("deleting a Managed Agents session", undefined);
      let raw: unknown;
      try {
        raw = await sessions.delete(id);
      } catch (e) {
        if (statusOf(e) === 404) return "gone";
        throw new SessionSweepError("deleting a Managed Agents session", statusOf(e));
      }
      const d = DeletedSession.safeParse(raw);
      if (!d.success || d.data.id !== id) throw new SessionSweepError("deleting a Managed Agents session (unreadable answer)", undefined);
      return "deleted";
    },
  };
}

/**
 * What `globalhost kill` needs (ADR-0032): list the workspace's sessions and interrupt one. It never deletes: an
 * interrupted session keeps its events and cost for the ledger and the Console.
 */
export interface SessionKillApi {
  list: SessionSweepApi["list"];
  /** Sends `user.interrupt`. "gone": the session no longer exists, which counts as stopped. */
  interrupt(id: string): Promise<"interrupted" | "gone">;
}

export function sdkSessionKillApi(client: Anthropic): SessionKillApi {
  const sweep = sdkSessionSweepApi(client);
  return {
    list: (limit) => sweep.list(limit),
    async interrupt(id) {
      if (!SESSION_ID.test(id)) throw new SessionSweepError("interrupting a Managed Agents session", undefined);
      try {
        await client.beta.sessions.events.send(id, { events: [{ type: "user.interrupt" }] });
      } catch (e) {
        if (statusOf(e) === 404) return "gone";
        throw new SessionSweepError("interrupting a Managed Agents session", statusOf(e));
      }
      return "interrupted";
    },
  };
}
