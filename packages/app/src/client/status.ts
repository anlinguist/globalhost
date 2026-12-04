// The header's one line of connection state, as data (app.ts draws it). Empty while all is well; "Offline"; or, when
// the app's grant has lapsed (the 8-hour cap, a drop, a revoke), a Reconnect button that starts the connect flow. A
// screen loaded while connected stays on the page after the grant lapses: it then carries a note that it may be out of
// date, so it's never read as live.
import type { Session } from "./api.js";

export type HeaderStatus = { kind: "ok" } | { kind: "offline" } | { kind: "reconnect" };

export function headerStatus(s: Session | "access_expired" | "offline" | "error"): HeaderStatus {
  if (s === "offline") return { kind: "offline" };
  // An Access session that ended is a reload, not a reconnect; a failed read says nothing either way.
  if (typeof s === "string") return { kind: "ok" };
  return s.connected ? { kind: "ok" } : { kind: "reconnect" };
}

export const RECONNECT_LABEL = "Reconnect";
export const STALE_NOTE = "Not connected: this was loaded earlier and may be out of date. Reconnect to refresh it.";

/** Whether a screen showing factory data needs the stale note. */
export const needsStaleNote = (screenIsLive: boolean, status: HeaderStatus): boolean => screenIsLive && status.kind === "reconnect";
