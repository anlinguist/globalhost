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

export interface ConfirmSummary {
  /** "Ship numu-know #58". */
  title: string;
  /** One line: what confirming does. */
  line: string;
}

/** "Ship numu-know #58": the repo's short name and the number. */
export function confirmTitle(kind: ConfirmKind, repo: string, number: number): string {
  return `${kind === "ship" ? "Ship" : "Share"} ${repo.slice(repo.indexOf("/") + 1)} #${number}`;
}

/**
 * The confirm sheet's words, built only from the checked link's own fields, and only when it names the repo and PR the
 * owner asked about (else null: the sheet shows the tool's text instead). No URL, no full SHA, no guest's email.
 */
export function confirmSummary(link: ConfirmLink, repo: string, number: number): ConfirmSummary | null {
  const f = new URLSearchParams(link.url.slice(link.url.indexOf("#") + 1));
  if ((f.get("repo") ?? "").toLowerCase() !== repo.toLowerCase() || f.get("pr") !== String(number)) return null;
  const title = confirmTitle(link.kind, repo, number);
  if (link.kind === "share") return { title, line: "Shares the preview with your guest after you confirm with your passkey on the share page." };
  const sha = f.get("sha") ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  return { title, line: `Merges commit ${sha.slice(0, 7)} after you confirm with your passkey on the ship page.` };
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
