// The confirmation links `ship` and `share_preview` return (ADR-0025 §4, ADR-0026 §3): the app never confirms anything
// itself. It finds the link in the tool's trusted text and offers to open it on ship.globalhost.ai, where the owner
// checks what it shows and uses the ship passkey. The app origin has passkeys turned off (Permissions-Policy), and the
// page refuses to run inside a frame, so the sheet opens it as a top-level page (an in-app browser sheet on iOS).
import { parseToolText } from "./render.js";

export const SHIP_ORIGIN = "https://ship.globalhost.ai";

export type ConfirmKind = "ship" | "share";

export interface ConfirmLink {
  kind: ConfirmKind;
  url: string;
}

const CANDIDATE = /https:\/\/ship\.globalhost\.ai[^\s<>"'`]*/g;

/** Strictly a ship page link: exactly the ship origin, path `/` (ship) or `/share/` (share), a `v=1` fragment, nothing else. */
export function parseConfirmLink(raw: string): ConfirmLink | null {
  const trimmed = raw.replace(/[.,;:!?)]+$/, "");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.origin !== SHIP_ORIGIN || u.username || u.password || u.search) return null;
  const kind: ConfirmKind | null = u.pathname === "/" ? "ship" : u.pathname === "/share/" ? "share" : null;
  if (!kind) return null;
  // The fragment carries the challenge inputs; the page itself validates every field.
  // URLSearchParams output: letters, digits, `*-._`, `%XX`, `+` for a space, `=` and `&`.
  if (!/^#v=1&[A-Za-z0-9*._%+=&-]{1,2000}$/.test(u.hash)) return null;
  return { kind, url: u.toString() };
}

/** The one confirmation link in a tool's trusted text, or null (none, or more than one). Fenced text is never searched. */
export function findConfirmLink(text: string, expected: ConfirmKind): ConfirmLink | null {
  const found: ConfirmLink[] = [];
  for (const s of parseToolText(text)) {
    if (s.kind !== "trusted") continue;
    for (const m of s.text.matchAll(CANDIDATE)) {
      const link = parseConfirmLink(m[0]);
      if (link && link.kind === expected && !found.some((f) => f.url === link.url)) found.push(link);
    }
  }
  return found.length === 1 ? found[0]! : null;
}
