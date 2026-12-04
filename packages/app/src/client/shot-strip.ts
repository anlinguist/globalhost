// A briefing's preview screenshots (ADR-0024, amendment 2026-12-04 "Screenshots in briefings"), built on the
// MiniDocument interface so tests run it against a fake DOM with no HTML sink. Kept apart from chat-blocks.ts, whose
// blocks set no attributes at all: this one sets only role, type, aria-label, and the image's src (always the app's own
// shot route, from fields parseShots checked), alt, loading and decoding.
import { shotUrl, type ChatEvent } from "./chat-model.js";
import type { MiniDocument, MiniElement } from "./render.js";

/**
 * A briefing's preview screenshots: a horizontal row of thumbnails, each a button over its image with the route under
 * it as plain text. The image source is only ever the app's own shot route, built from fields parseShots checked.
 */
export function shotStrip(doc: MiniDocument, set: Extract<ChatEvent, { type: "shots" }>, open: (index: number) => void): MiniElement {
  const box = doc.createElement("div");
  box.className = "shot-strip scroll-x";
  box.setAttribute("role", "list");
  box.setAttribute("aria-label", "Preview screenshots");
  set.shots.forEach((shot, i) => {
    const item = doc.createElement("div");
    item.className = "shot-item";
    item.setAttribute("role", "listitem");
    const b = doc.createElement("button");
    b.className = "shot";
    b.setAttribute("type", "button");
    b.setAttribute("aria-label", `Open the screenshot of ${shot.route}`);
    const img = doc.createElement("img");
    img.className = "shot-img";
    img.setAttribute("src", shotUrl(set, shot));
    img.setAttribute("alt", "");
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    b.append(img);
    b.addEventListener("click", () => open(i));
    const label = doc.createElement("span");
    label.className = "shot-label";
    label.textContent = shot.route;
    item.append(b, label);
    box.append(item);
  });
  return box;
}
