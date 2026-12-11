// The page as search engines and answer engines read it: one clear subject, a title and description that fit, valid
// structured data that says exactly what the visible page says, and text copies (Markdown, llms.txt) that agree with it.
// Also the house rules: nothing inline (the CSP forbids it), nothing loaded from elsewhere, and docs/BRAND.md's Avoid list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLIC, read } from "./helpers.js";

const html = read("index.html");
const md = read("index.md");
const ORIGIN = "https://globalhost.ai";

/** Visible text: tags dropped, the few entities the page uses decoded, whitespace folded. */
const text = (s: string): string =>
  s
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
const all = (re: RegExp, s: string): string[] => [...s.matchAll(re)].map((m) => m[1] as string);
const meta = (name: string): string => new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)">`).exec(html)?.[1] ?? "";

const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "null") as {
  "@graph": Array<Record<string, unknown>>;
};
const node = (type: string) => ld["@graph"].find((n) => [n["@type"]].flat().includes(type)) as Record<string, unknown>;
const faq = node("FAQPage").mainEntity as Array<{ name: string; acceptedAnswer: { text: string } }>;

describe("head", () => {
  it("has a title and description that name globalhost and fit a result", () => {
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "";
    expect(title.startsWith("globalhost")).toBe(true);
    expect(title.length).toBeLessThanOrEqual(60);
    const description = meta("description");
    expect(description.startsWith("globalhost is ")).toBe(true);
    expect(description.length).toBeGreaterThanOrEqual(110);
    expect(description.length).toBeLessThanOrEqual(160);
  });

  it("names one canonical URL everywhere", () => {
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/">`);
    expect(meta("og:url")).toBe(`${ORIGIN}/`);
    expect(meta("robots")).toContain("index, follow");
    expect(html).not.toContain("noindex");
  });

  it("has a social card with real dimensions and alt text", () => {
    expect(meta("og:image")).toBe(`${ORIGIN}/og.png`);
    expect(meta("og:image:width")).toBe("1200");
    expect(meta("og:image:height")).toBe("630");
    expect(meta("og:image:alt").length).toBeGreaterThan(10);
    expect(meta("twitter:card")).toBe("summary_large_image");
  });
});

describe("body", () => {
  it("has exactly one h1, and it defines globalhost", () => {
    const h1 = all(/<h1>([\s\S]*?)<\/h1>/g, html);
    expect(h1).toHaveLength(1);
    expect(h1[0]).toMatch(/^globalhost is /);
  });

  it("spells the whole name in the header: the fold to \"ghost\" is only how it is drawn", () => {
    const wordmark = /<span class="wordmark">([\s\S]*?<\/span>[^<]*)<\/span>/.exec(html)?.[1] ?? "";
    expect(wordmark.replace(/<[^>]+>/g, "")).toBe("globalhost");
    expect(html).toContain('aria-label="globalhost home"');
    // People who ask for less motion get no animation.
    expect(read("styles.css")).toMatch(/prefers-reduced-motion: reduce\) \{ \.fold \{ animation: none; transition: none; \} \}/);
  });

  it("opens with a sentence that says what globalhost is", () => {
    const lead = text(/<p class="lead">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "");
    expect(lead.startsWith("globalhost is a software factory.")).toBe(true);
  });

  it("asks its section headings as questions people search for", () => {
    const h2 = all(/<h2>([\s\S]*?)<\/h2>/g, html);
    for (const q of ["What is globalhost?", "How is globalhost different from localhost?", "How does globalhost work?", "Who is Ghost?"]) expect(h2).toContain(q);
    // Heading levels never skip: every h3 sits under the questions h2.
    expect(html.indexOf("<h3>")).toBeGreaterThan(html.indexOf('<section id="questions">'));
  });

  it("is plain HTML: content needs no script to appear", () => {
    expect(text(html)).toContain("Merging is the only path to production.");
    expect(all(/<script([^>]*)>/g, html)).toEqual([' type="module" src="/contact.js"', ' type="application/ld+json"']);
  });

  it("has nothing inline and loads nothing from another origin", () => {
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).not.toMatch(/\son[a-z]+="/);
    for (const src of all(/\ssrc="([^"]*)"/g, html)) expect(src.startsWith("/")).toBe(true);
    for (const href of all(/<link [^>]*href="([^"]*)"/g, html)) expect(href.startsWith("/") || href === `${ORIGIN}/`).toBe(true);
  });

  it("gives every image dimensions and alt text, and every field a label", () => {
    for (const img of all(/<img ([^>]*)>/g, html)) expect(img).toMatch(/alt="[^"]*".*width="\d+".*height="\d+"/);
    for (const id of all(/<(?:input|textarea) id="([^"]*)"/g, html)) expect(html).toContain(`<label for="${id}">`);
  });

  it("follows docs/BRAND.md's Avoid list", () => {
    const css = read("styles.css");
    expect(html).not.toContain("→");
    expect(css).not.toMatch(/border-(left|right|inline-start)\s*:/);
    expect(css).not.toMatch(/gradient\(/);
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
    // No blue or purple (BRAND.md, color): every hex color is one of the palette's.
    const palette = new Set(["#f4efe4", "#fbf8f1", "#17261f", "#56645b", "#1f4a3a", "#f7f3ea", "#1f5c45", "#2c6b52", "#9a3a1c", "#0f1b16", "#17251e", "#efe8d6", "#a9b4a8", "#e9e1cb", "#13241c", "#a9d1b6", "#f0a47e"]);
    for (const hex of css.match(/#[0-9a-f]{6}\b/gi) ?? []) expect(palette.has(hex.toLowerCase())).toBe(true);
  });
});

describe("structured data", () => {
  it("is valid JSON-LD with an organization, a site, the software and the page", () => {
    expect(ld["@context" as keyof typeof ld]).toBe("https://schema.org");
    for (const type of ["Organization", "WebSite", "SoftwareApplication", "WebPage", "FAQPage"]) expect(node(type)).toBeDefined();
    for (const n of ld["@graph"]) expect(String(n["@id"]).startsWith(`${ORIGIN}/#`)).toBe(true);
    expect(node("WebPage").description).toBe(meta("description"));
  });

  it("answers every question with exactly the words on the page", () => {
    const visible = text(html);
    const h3 = all(/<h3>([\s\S]*?)<\/h3>/g, html);
    expect(faq.map((q) => q.name)).toEqual(h3);
    expect(faq.length).toBeGreaterThanOrEqual(6);
    for (const q of faq) {
      expect(visible).toContain(`${q.name} ${q.acceptedAnswer.text}`);
      // An answer engine can quote the first sentence alone.
      expect(q.acceptedAnswer.text.length).toBeLessThanOrEqual(420);
    }
  });
});

describe("text copies and crawler files", () => {
  it("the Markdown copy carries every heading, question and answer", () => {
    expect(md.startsWith(`# ${text(/<h1>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? "")}`)).toBe(true);
    for (const h2 of all(/<h2>([\s\S]*?)<\/h2>/g, html)) expect(md).toContain(`\n## ${h2}\n`);
    for (const q of faq) expect(md).toContain(`### ${q.name}\n\n${q.acceptedAnswer.text}\n`);
    const rows = all(/<tr><th scope="row">([^<]*)<\/th>/g, html);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) expect(md).toContain(`| ${row} |`);
    for (const step of all(/<li><strong>([^<]*)<\/strong>/g, html)) expect(md).toContain(`**${step}**`);
  });

  it("llms.txt follows the llms.txt shape and links the Markdown copy", () => {
    const llms = read("llms.txt");
    expect(llms).toMatch(/^# globalhost\n\n> globalhost is /);
    expect(llms).toContain(`(${ORIGIN}/index.md)`);
  });

  it("robots.txt welcomes crawlers, keeps them out of /api/, and names the sitemap", () => {
    const robots = read("robots.txt");
    expect(robots).toContain("User-agent: *\n");
    expect(robots).toContain("Allow: /\n");
    expect(robots).toContain("Disallow: /api/\n");
    expect(robots).toContain("Content-Signal: search=yes, ai-input=yes, ai-train=yes\n");
    expect(robots).not.toMatch(/^Disallow: \/$/m);
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
  });

  it("the sitemap lists the page with the date the structured data gives", () => {
    const sitemap = read("sitemap.xml");
    expect(all(/<loc>([^<]*)<\/loc>/g, sitemap)).toEqual([`${ORIGIN}/`]);
    expect(/<lastmod>([^<]*)<\/lastmod>/.exec(sitemap)?.[1]).toBe(node("WebPage").dateModified);
  });
});

describe("the built site", () => {
  const dist = join(PUBLIC, "..", "dist", "public");
  const built = (name: string): Buffer => readFileSync(join(dist, name));

  it("contains every file the page points at", () => {
    const local = [...all(/\s(?:src|href)="(\/[^"#]*)"/g, html), ...all(/"(https:\/\/globalhost\.ai\/[^"#]+\.png)"/g, html).map((u) => u.slice(ORIGIN.length))];
    expect(local).toEqual(expect.arrayContaining(["/styles.css", "/contact.js", "/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/mark-ink.svg", "/mark-paper.svg", "/index.md", "/og.png", "/icon-512.png"]));
    for (const path of new Set(local)) if (path !== "/") expect(built(path.slice(1)).length).toBeGreaterThan(0);
  });

  it("the social card is a 1200 by 630 PNG", () => {
    const png = built("og.png");
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  });

  it("stays small: the page, its styles and its script are under 40 KB together", () => {
    const total = ["index.html", "styles.css", "contact.js"].reduce((n, f) => n + built(f).length, 0);
    expect(total).toBeLessThan(40 * 1024);
  });
});

describe("the deploy config", () => {
  it("commits no address but the sender, and no secret", () => {
    const wrangler = readFileSync(join(PUBLIC, "..", "wrangler.jsonc"), "utf8");
    expect(wrangler.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/g)).toEqual(["contact@globalhost.ai"]);
    expect(wrangler).not.toMatch(/CONTACT_TO"\s*:/);
    expect(wrangler).not.toMatch(/TURNSTILE_SECRET"\s*:/);
  });
});
