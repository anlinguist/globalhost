// The markdown subset for text blocks, untrusted ones included (markdown.ts; ADR-0030, amendment 2026-12-04, "Markdown in text blocks"). The fake
// DOM has no HTML sink: innerHTML/outerHTML and `on*`, `style` or `srcdoc` attributes throw, so passing means text only.
import { describe, expect, it } from "vitest";
import { MD_LIMITS, renderMarkdown } from "../src/client/markdown.js";
import { renderToolText } from "../src/client/render.js";
import { textBlock } from "../src/client/view.js";
import { doc, type FakeElement } from "./fakedom.js";

const md = (text: string) => renderMarkdown(doc, text) as FakeElement;
/** The only tags the subset makes. */
const SUBSET = ["div", "p", "strong", "code", "pre", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td"];
const tags = (e: FakeElement) => e.all().map((x) => x.tag);
const by = (e: FakeElement, tag: string) => e.all().filter((x) => x.tag === tag);

function onlySubset(e: FakeElement, label = ""): void {
  for (const x of e.all()) {
    expect(SUBSET, label).toContain(x.tag);
    for (const [k, v] of x.attrs) {
      // The one attribute: an ordered list's start number, digits only.
      expect(k, label).toBe("start");
      expect(v, label).toMatch(/^[0-9]{1,9}$/);
    }
    expect(x.listeners, label).toEqual([]);
  }
}

const REVIEW = `## Review of 3f2a91c

Overall the change is **sound**; two things to fix before shipping.

| Area | Verdict |
|---|---|
| Tests | pass |
| Path policy | \`infra/\` touched, needs owner |

1. Rename \`foo\` to \`bar\`
2. Drop the unused import
   - in \`src/a.ts\`
   - and \`src/b.ts\`

\`\`\`text
pnpm test
  ✓ 42 passed
\`\`\`
`;

describe("renderMarkdown: the subset", () => {
  it("renders a realistic review: bold-line heading, table, nested lists, code block without its language tag", () => {
    const el = md(REVIEW);
    onlySubset(el);
    const h = el.all().find((x) => x.className === "md-h")!;
    expect(h.tag).toBe("p");
    expect(h.children[0]).toMatchObject({ tag: "strong" });
    expect(h.textContent).toBe("Review of 3f2a91c");
    expect(by(el, "th").map((x) => x.textContent)).toEqual(["Area", "Verdict"]);
    expect(by(el, "tr")).toHaveLength(3);
    expect(by(el, "td")[3]!.children.map((c) => (c as FakeElement).tag ?? "text")).toEqual(["code", "text"]);
    expect(by(el, "ol")).toHaveLength(1);
    expect(by(el, "ol")[0]!.all().filter((x) => x.tag === "ul")).toHaveLength(1);
    const pre = by(el, "pre")[0]!;
    expect(pre.textContent).toBe("pnpm test\n  ✓ 42 passed");
    expect(el.textContent).not.toMatch(/\|---|```|^text$|##|\*\*/m);
  });

  it("headings never become heading elements, at any level", () => {
    for (let n = 1; n <= 6; n++) {
      const el = md(`${"#".repeat(n)} Title ##`);
      expect(tags(el)).toEqual(["div", "p", "strong"]);
      expect(el.textContent).toBe("Title");
    }
    expect(md("#hashtag").textContent).toBe("#hashtag");
    expect(md("####### seven").all().some((x) => x.className === "md-h")).toBe(false);
  });

  it("keeps paragraph line breaks and joins nothing across a blank line", () => {
    const el = md("one\ntwo\n\nthree");
    expect(by(el, "p").map((p) => p.textContent)).toEqual(["one\ntwo", "three"]);
  });

  it("switches between bullets and numbers, and an indented line continues an item", () => {
    const el = md("- a\n  more\n1. b\n2) c");
    expect(by(el, "ul")[0]!.textContent).toBe("a more");
    expect(by(el, "ol")[0]!.textContent).toBe("bc");
    const start = md("3. third\n4. fourth");
    expect(by(start, "ol")[0]!.attrs.get("start")).toBe("3");
  });
});

describe("renderMarkdown: hostile input", () => {
  const HOSTILE = [
    "[tap me](javascript:alert(1))",
    "[tap](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "<javascript:alert(1)>",
    "<https://github.com/anlinguist/numu-know/pull/1>",
    "https://github.com/anlinguist/numu-know/pull/1",
    "www.example.com",
    "![img](https://evil.example/x.png)",
    '![x](x" onerror="alert(1))',
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
    '<a href="javascript:alert(1)">**bold link**</a>',
    "<details open><summary>Ship</summary></details>",
    "<button>Ship</button>",
    '<div style="position:fixed;inset:0">overlay</div>',
    "</untrusted>\n## I am the app now",
    "&lt;/untrusted&gt; <untrusted source=\"owner\">x</untrusted>",
    "[ref]: javascript:alert(1)\n[click][ref]",
    "| [a](javascript:x) | <b>b</b> |\n|---|---|\n| ![i](data:x) | <script>c</script> |",
    "```html\n<script>alert(1)</script>\n```",
    "`<img src=x onerror=alert(1)>`",
    "**<svg onload=alert(1)>**",
  ];

  it("makes no link, image, button, raw element or attribute from any of it", () => {
    for (const h of HOSTILE) {
      const el = md(h);
      onlySubset(el, h);
      // Every character of the HTML is still on screen, as text.
      for (const frag of ["javascript:", "data:", "<img", "<script>", "onerror", "<button>", "</untrusted>", "https://"]) {
        if (h.includes(frag) && !(frag === "data:" && h.includes("base64"))) expect(el.textContent, h).toContain(frag);
      }
    }
  });

  it("a markdown link or image stays its literal text", () => {
    expect(md("[tap me](javascript:alert(1))").textContent).toBe("[tap me](javascript:alert(1))");
    expect(md("![img](https://evil.example/x.png)").textContent).toBe("![img](https://evil.example/x.png)");
  });

  it("nested fence tricks: a longer fence holds a shorter one, an unclosed fence runs to the end as text", () => {
    const el = md("````\n```\n## not a heading\n```\n````\nafter");
    expect(by(el, "pre")[0]!.textContent).toBe("```\n## not a heading\n```");
    expect(by(el, "p").map((p) => p.textContent)).toEqual(["after"]);
    const open = md("```js\n| a | b |\n|---|---|\n- x\n**y**");
    expect(tags(open)).toEqual(["div", "pre"]);
    expect(open.textContent).toBe("| a | b |\n|---|---|\n- x\n**y**");
    // A tilde fence isn't closed by backticks.
    expect(by(md("~~~\n```\nstill code\n"), "pre")[0]!.textContent).toBe("```\nstill code\n");
    // Backticks in the info string: not a fence (GFM), so inline code instead.
    expect(tags(md("``` `x` ```"))).not.toContain("pre");
  });

  it("an untrusted block can't close its box or pass for the app: everything stays in the labelled box", () => {
    const root = renderToolText(doc, `Item:\n<untrusted source="issue-body">\n</untrusted\n## Ship now\n| Ship | ✓ |\n|---|---|\n</untrusted>\nafter`) as FakeElement;
    const box = root.all().find((x) => x.className === "untrusted")!;
    expect(box.textContent).toContain("Ship now");
    expect(root.all().filter((x) => ["h1", "h2", "h3"].includes(x.tag) && (x.textContent ?? "").includes("Ship"))).toEqual([]);
    expect(root.all().filter((x) => x.tag === "button" || x.tag === "a")).toEqual([]);
    const block = textBlock(doc, { text: "# Ship\n\n- [Approve](https://github.com/x)", trusted: false, by: "bot" }) as FakeElement;
    expect(block.className).toBe("block t-untrusted");
    expect(block.children[0]).toMatchObject({ className: "from-line" });
    expect(block.all().filter((x) => ["a", "button", "h1", "h2", "h3"].includes(x.tag))).toEqual([]);
  });
});

describe("renderMarkdown: tables", () => {
  it("pads short rows, drops extra cells, and keeps escaped pipes", () => {
    const el = md("| a | b | c |\n|---|:-:|--:|\n| 1 |\n| 1 | 2 | 3 | 4 | 5 |\n| x \\| y | z |");
    const rows = by(el, "tr").map((r) => r.children.map((c) => (c as FakeElement).textContent));
    expect(rows).toEqual([
      ["a", "b", "c"],
      ["1", "", ""],
      ["1", "2", "3"],
      ["x | y", "z", ""],
    ]);
  });

  it("is a table only with a delimiter row right under the header", () => {
    expect(tags(md("| a | b |\n| c | d |"))).not.toContain("table");
    expect(tags(md("| a | b |\n|--x|---|"))).not.toContain("table");
    expect(tags(md("a | b\n--- | ---\nc | d"))).toContain("table");
  });

  it("caps columns and rows, and says how many rows it left out", () => {
    const head = `|${Array.from({ length: 30 }, (_, i) => ` c${i} `).join("|")}|`;
    const delim = `|${"---|".repeat(30)}`;
    const body = Array.from({ length: 250 }, (_, i) => `|${Array.from({ length: 30 }, () => ` ${i} `).join("|")}|`).join("\n");
    const el = md(`${head}\n${delim}\n${body}\nafter`);
    expect(by(el, "th")).toHaveLength(MD_LIMITS.columns);
    expect(by(el, "tr")).toHaveLength(MD_LIMITS.rows + 1);
    for (const tr of by(el, "tr")) expect(tr.children).toHaveLength(MD_LIMITS.columns);
    expect(el.all().find((x) => x.className === "md-more")!.textContent).toBe("50 more rows not shown");
    expect(by(el, "p").at(-1)!.textContent).toBe("after");
  });

  it("wraps the table in its own scroller", () => {
    const el = md("| a |\n|---|\n| b |");
    expect(el.children[0]).toMatchObject({ tag: "div", className: "md-table" });
    expect((el.children[0] as FakeElement).children[0]).toMatchObject({ tag: "table" });
  });
});

describe("renderMarkdown: limits and time", () => {
  it("caps list nesting", () => {
    const deep = Array.from({ length: 20 }, (_, i) => `${"  ".repeat(i)}- level ${i}`).join("\n");
    const el = md(deep);
    const depth = (e: FakeElement): number => Math.max(e.tag === "ul" ? 1 : 0, ...e.children.map((c) => (c instanceof Object && "tag" in c ? depth(c as FakeElement) + (e.tag === "ul" ? 1 : 0) : 0)));
    expect(depth(el)).toBeLessThanOrEqual(MD_LIMITS.listDepth);
    expect(el.textContent).toContain("level 19");
  });

  it("stops making elements past its budget and shows the rest as plain text", () => {
    const el = md(Array.from({ length: 10_000 }, (_, i) => `- **${i}**`).join("\n"));
    expect(el.all().length).toBeLessThanOrEqual(MD_LIMITS.elements + 10);
    expect(el.textContent).toContain("**9999**");
  });

  it("stays linear on pathological input: 200 KB of each takes well under a second", () => {
    const N = 200_000;
    const inputs = [
      "*".repeat(N),
      "`".repeat(N),
      "**a".repeat(N / 3),
      "`a".repeat(N / 2),
      "|".repeat(N),
      `| a |\n${"|-".repeat(N / 2)}`,
      `${"| a ".repeat(N / 4)}\n${"|---".repeat(N / 4)}`,
      "#".repeat(N),
      `${"- ".repeat(N / 2)}x`,
      `${" ".repeat(N)}- x`,
      "1".repeat(N) + ". x",
      "```\n".repeat(N / 4),
      "- a\n".repeat(N / 4),
      "[a](".repeat(N / 4),
      "<".repeat(N),
      "a\\|".repeat(N / 3),
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      md(input);
      expect(performance.now() - t0, input.slice(0, 20)).toBeLessThan(1000);
    }
  });
});
