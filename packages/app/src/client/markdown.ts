// A restricted markdown subset for text blocks, the untrusted ones included (ADR-0030, amendment 2026-12-04, "Markdown in text blocks"). It is
// presentation only:
//   - paragraphs; headings, shown as a bold line (never a page heading); `-`/`*`/`+` and numbered lists, nested a few
//     levels; **bold** and `inline code`; fenced code blocks (language tag dropped, contents as plain preformatted
//     text); GFM pipe tables, capped in size;
//   - nothing else. No links or autolinks (a URL stays text), no images, no raw HTML (shown as text), no attributes
//     taken from the text, nothing interactive: the only elements made are the ones listed in BLOCK_TAGS below, each
//     filled through text nodes or `textContent`. No HTML parser, no HTML-string sink (Trusted Types would refuse one).
//   - linear time: the parser walks lines once and scans each line left to right with indexOf, never a regex that can
//     backtrack across a line. Past an element budget the rest of the text is shown as one plain preformatted block.
// The caller puts the result inside its labelled box; nothing here styles a status, a button or a page heading.
import type { MiniDocument, MiniElement } from "./render.js";

/** Caps, so a hostile block can't build a huge or deep tree. */
export const MD_LIMITS = { columns: 20, rows: 200, listDepth: 4, elements: 6000, cell: 2000 } as const;

type Tag = Parameters<MiniDocument["createElement"]>[0];

interface Ctx {
  doc: MiniDocument;
  /** Elements made so far, against MD_LIMITS.elements. */
  made: number;
}

function el(ctx: Ctx, tag: Tag, cls?: string): MiniElement {
  ctx.made++;
  const e = ctx.doc.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

/**
 * Inline content: `code` spans and **bold**, the rest text. Left to right with indexOf; once a marker has no closing
 * partner, no later one can have one either, so that marker is not searched for again (linear in the line).
 */
function appendInlineMd(ctx: Ctx, into: MiniElement, text: string): void {
  let pos = 0;
  let plain = 0;
  let noTick = false;
  let noStar = false;
  const flush = (end: number) => {
    if (end > plain) into.append(ctx.doc.createTextNode(text.slice(plain, end)));
  };
  while (pos < text.length) {
    // Over budget: the rest of the line stays text.
    if (ctx.made >= MD_LIMITS.elements) break;
    const c = text.charCodeAt(pos);
    if (c === 96 /* ` */ && !noTick) {
      const close = text.indexOf("`", pos + 1);
      if (close < 0) noTick = true;
      else if (close > pos + 1) {
        flush(pos);
        const code = el(ctx, "code");
        code.textContent = text.slice(pos + 1, close);
        into.append(code);
        pos = close + 1;
        plain = pos;
        continue;
      }
    } else if (c === 42 /* * */ && !noStar && text.charCodeAt(pos + 1) === 42) {
      const close = text.indexOf("**", pos + 2);
      if (close < 0) noStar = true;
      else if (close > pos + 2) {
        flush(pos);
        const b = el(ctx, "strong");
        // One level only: bold text is text, so emphasis can't nest.
        b.textContent = text.slice(pos + 2, close);
        into.append(b);
        pos = close + 2;
        plain = pos;
        continue;
      }
    }
    pos++;
  }
  flush(text.length);
}

/** Leading spaces (a tab counts as 4), without a regex. */
function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n++;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

/** A code fence opener or closer: 3+ backticks or tildes after at most 3 spaces. Returns the run and the rest. */
function fenceOf(line: string): { char: string; len: number; rest: string } | null {
  const i = indentOf(line);
  if (i > 3) return null;
  const s = line.trimStart();
  const ch = s[0];
  if (ch !== "`" && ch !== "~") return null;
  let n = 0;
  while (s[n] === ch) n++;
  if (n < 3) return null;
  return { char: ch, len: n, rest: s.slice(n) };
}

/** `#`..`######` then a space: the heading's text, else null. */
function headingOf(line: string): string | null {
  if (indentOf(line) > 3) return null;
  const s = line.trimStart();
  let n = 0;
  while (s[n] === "#" && n < 7) n++;
  if (n < 1 || n > 6) return null;
  if (s.length > n && s[n] !== " " && s[n] !== "\t") return null;
  let t = s.slice(n).trim();
  // A closing run of #s is decoration.
  let end = t.length;
  while (end > 0 && t[end - 1] === "#") end--;
  if (end < t.length && (end === 0 || t[end - 1] === " ")) t = t.slice(0, end).trimEnd();
  return t;
}

interface ListMark {
  indent: number;
  ordered: boolean;
  start: number;
  text: string;
}

/** `- x`, `* x`, `+ x`, `1. x`, `1) x`. */
function listOf(line: string): ListMark | null {
  const indent = indentOf(line);
  const s = line.trimStart();
  const c = s[0];
  if ((c === "-" || c === "*" || c === "+") && (s[1] === " " || s[1] === "\t")) return { indent, ordered: false, start: 1, text: s.slice(2).trim() };
  let n = 0;
  while (n < 9 && s.charCodeAt(n) >= 48 && s.charCodeAt(n) <= 57) n++;
  if (n > 0 && (s[n] === "." || s[n] === ")") && (s[n + 1] === " " || s[n + 1] === "\t")) return { indent, ordered: true, start: Number(s.slice(0, n)), text: s.slice(n + 2).trim() };
  return null;
}

/** A table row's cells: split on `|` not escaped with `\`, outer pipes dropped. */
function cellsOf(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** `|---|:--:|` and the like. */
function isDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const cells = cellsOf(line);
  return cells.every((c) => {
    let i = 0;
    if (c[i] === ":") i++;
    const dashes = i;
    while (c[i] === "-") i++;
    if (i === dashes) return false;
    if (c[i] === ":") i++;
    return i === c.length;
  });
}

const isTableRow = (line: string) => line.includes("|") && line.trim() !== "";

function cellText(t: string): string {
  return t.length > MD_LIMITS.cell ? `${t.slice(0, MD_LIMITS.cell)}…` : t;
}

/**
 * Renders `text` as the subset into a new `div` with class `cls`. Block-level output: p, p.md-h > strong, ul/ol > li,
 * pre.md-code, div.md-table > table. Never a link, button, image, heading element or attribute from the text.
 */
export function renderMarkdown(doc: MiniDocument, text: string, cls = "md"): MiniElement {
  const ctx: Ctx = { doc, made: 0 };
  const root = el(ctx, "div", cls);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let para: MiniElement | null = null;
  /** Open lists, outermost first. */
  let stack: Array<{ indent: number; list: MiniElement; ordered: boolean; item: MiniElement | null }> = [];
  const endBlocks = () => {
    para = null;
    stack = [];
  };
  let i = 0;
  while (i < lines.length) {
    if (ctx.made >= MD_LIMITS.elements) {
      // Over budget: the rest as plain text, still in the box.
      const pre = el(ctx, "pre", "md-code");
      pre.textContent = lines.slice(i).join("\n");
      root.append(pre);
      break;
    }
    const line = lines[i]!;
    if (line.trim() === "") {
      endBlocks();
      i++;
      continue;
    }

    // Fenced code: everything up to a closing run of the same char, at least as long, is text. Unclosed runs to the end.
    const f = fenceOf(line);
    if (f && !(f.char === "`" && f.rest.includes("`"))) {
      endBlocks();
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const c = fenceOf(lines[i]!);
        if (c && c.char === f.char && c.len >= f.len && c.rest.trim() === "") {
          i++;
          break;
        }
        body.push(lines[i]!);
        i++;
      }
      const pre = el(ctx, "pre", "md-code");
      pre.textContent = body.join("\n");
      root.append(pre);
      continue;
    }

    const h = headingOf(line);
    if (h !== null) {
      endBlocks();
      // A heading is a bold line inside the box, never a page-sized heading element.
      const p = el(ctx, "p", "md-h");
      const s = el(ctx, "strong");
      appendInlineMd(ctx, s, h);
      p.append(s);
      root.append(p);
      i++;
      continue;
    }

    // A pipe table: a header row, then a delimiter row; body rows until a line without a pipe.
    if (isTableRow(line) && i + 1 < lines.length && isDelimiterRow(lines[i + 1]!)) {
      endBlocks();
      const head = cellsOf(line).slice(0, MD_LIMITS.columns);
      const cols = head.length;
      const wrap = el(ctx, "div", "md-table");
      const table = el(ctx, "table");
      const thead = el(ctx, "thead");
      const htr = el(ctx, "tr");
      for (const c of head) {
        const th = el(ctx, "th");
        appendInlineMd(ctx, th, cellText(c));
        htr.append(th);
      }
      thead.append(htr);
      table.append(thead);
      const tbody = el(ctx, "tbody");
      let rows = 0;
      let dropped = 0;
      i += 2;
      while (i < lines.length && isTableRow(lines[i]!)) {
        if (rows >= MD_LIMITS.rows || ctx.made >= MD_LIMITS.elements) {
          dropped++;
          i++;
          continue;
        }
        const cells = cellsOf(lines[i]!);
        const tr = el(ctx, "tr");
        // GFM: a short row is padded with empty cells, a long one loses the extras.
        for (let k = 0; k < cols; k++) {
          const td = el(ctx, "td");
          appendInlineMd(ctx, td, cellText(cells[k] ?? ""));
          tr.append(td);
        }
        tbody.append(tr);
        rows++;
        i++;
      }
      if (rows > 0) table.append(tbody);
      wrap.append(table);
      root.append(wrap);
      if (dropped > 0) {
        const note = el(ctx, "p", "md-more");
        note.textContent = `${dropped} more row${dropped === 1 ? "" : "s"} not shown`;
        root.append(note);
      }
      continue;
    }

    const m = listOf(line);
    if (m) {
      para = null;
      // Close lists indented deeper than this item; open a nested one if it's indented past the current item.
      while (stack.length > 0 && m.indent < stack[stack.length - 1]!.indent) stack.pop();
      let top = stack[stack.length - 1];
      if (top && m.indent > top.indent && top.item && stack.length < MD_LIMITS.listDepth) {
        const list = el(ctx, m.ordered ? "ol" : "ul");
        if (m.ordered && m.start !== 1) list.setAttribute("start", String(m.start));
        top.item.append(list);
        stack.push({ indent: m.indent, list, ordered: m.ordered, item: null });
      } else if (!top || top.ordered !== m.ordered) {
        // A new list, or a switch between bullets and numbers at the same level: a new list where the old one was.
        if (top) stack.pop();
        const parent = stack[stack.length - 1];
        const list = el(ctx, m.ordered ? "ol" : "ul");
        if (m.ordered && m.start !== 1) list.setAttribute("start", String(m.start));
        if (parent?.item) parent.item.append(list);
        else root.append(list);
        stack.push({ indent: m.indent, list, ordered: m.ordered, item: null });
      }
      top = stack[stack.length - 1]!;
      const li = el(ctx, "li");
      appendInlineMd(ctx, li, m.text);
      top.list.append(li);
      top.item = li;
      i++;
      continue;
    }

    // An indented line right under a list item continues it.
    const top = stack[stack.length - 1];
    if (top?.item && indentOf(line) > 0) {
      top.item.append(doc.createTextNode(" "));
      appendInlineMd(ctx, top.item, line.trim());
      i++;
      continue;
    }

    // A paragraph: consecutive lines, line breaks kept (the block is pre-wrapped).
    stack = [];
    if (para === null) {
      para = el(ctx, "p");
      root.append(para);
    } else para.append(doc.createTextNode("\n"));
    appendInlineMd(ctx, para, line.trim());
    i++;
  }
  return root;
}
