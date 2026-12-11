// The Chat screen's text blocks (ADR-0024; ADR-0030 amendment 2026-12-04 "Markdown in text blocks"), built on the
// MiniDocument interface so tests run them against a fake DOM with no HTML sink.
//   - G.Host's text: the app's markdown subset. It makes no links, buttons or headings, so a URL stays text.
//   - A tool's result: inside one labelled box, never outside it. Fenced runs (other people's words) get their own
//     "Not written by you" box within it. Same subset, same rule: nothing in it is a link or a control.
//   - The confirm card's arguments: every key and its exact value, as text.
import { argRows, revealInvisible } from "./chat-model.js";
import { renderMarkdown } from "./markdown.js";
import { parseToolText, type MiniDocument, type MiniElement } from "./render.js";

export function assistantText(doc: MiniDocument, text: string): MiniElement {
  return renderMarkdown(doc, text, "md chat-text");
}

export function toolResult(doc: MiniDocument, name: string, text: string, isError = false): MiniElement {
  const box = doc.createElement("div");
  box.className = "chat-result";
  const label = doc.createElement("p");
  label.className = "chat-result-label";
  // A refused or failed call's text is the reason (the backend's own words, or the factory's error).
  label.textContent = isError ? `Why ${name} didn't run or failed. It can quote other people.` : `What ${name} returned. It can quote other people.`;
  box.append(label);
  for (const s of parseToolText(text)) {
    if (s.kind === "trusted") {
      if (s.text.trim()) box.append(renderMarkdown(doc, s.text.trim()));
      continue;
    }
    const fenced = doc.createElement("div");
    fenced.className = "untrusted";
    const who = doc.createElement("p");
    who.className = "untrusted-label";
    who.textContent = `Not written by you: ${s.source}${s.author ? `, ${s.author}` : ""}`;
    fenced.append(who, renderMarkdown(doc, s.text.trim()));
    box.append(fenced);
  }
  return box;
}

export function argList(doc: MiniDocument, tool: string, args: Record<string, unknown>): MiniElement {
  const dl = doc.createElement("dl");
  dl.className = "chat-args";
  const row = (k: string, v: string, cls?: string) => {
    const dt = doc.createElement("dt");
    dt.textContent = k;
    const dd = doc.createElement("dd");
    if (cls) dd.className = cls;
    dd.textContent = v;
    dl.append(dt, dd);
  };
  row("action", revealInvisible(tool), "chat-arg-action");
  for (const { key, value } of argRows(args)) row(key, value);
  return dl;
}
