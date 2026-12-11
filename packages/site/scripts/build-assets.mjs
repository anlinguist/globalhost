// Assembles dist/public, the directory Wrangler uploads as the Worker's static assets (wrangler.jsonc `assets`).
//   --clean  empties dist/ (run before tsc, so a renamed module can't linger)
//   (none)   copies public/ in, then adds the brand files and the images rendered from them.
// One dev dependency, @resvg/resvg-wasm (pinned, the same version packages/app uses): it rasterizes the brand SVGs.
// It's WebAssembly, with no install script and no native binary, and runs only here, at build time.
import { createRequire } from "node:module";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "public");

if (process.argv.includes("--clean")) {
  rmSync(join(root, "dist"), { recursive: true, force: true });
  process.exit(0);
}

mkdirSync(out, { recursive: true });
cpSync(join(root, "public"), out, { recursive: true });

// The mark is drawn once, in docs/brand (docs/BRAND.md: don't redraw it). Everything here is derived from those files
// by small, checked text edits, then rendered.
const brandDir = join(root, "..", "..", "docs", "brand");
const brand = (name) => readFileSync(join(brandDir, name), "utf8");

/** `text` with exactly one `from` replaced, or a build failure if the brand file no longer has it. */
const swap = (text, from, to, what) => {
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${what}: expected one ${JSON.stringify(from)}, found ${count}`);
  return text.replace(from, to);
};

const INK = "#16261F";
const PAPER = "#F1EAD8";
const LINEN = "#F4EFE4";

copyFileSync(join(brandDir, "favicon.svg"), join(out, "favicon.svg"));
// The header's mark: one copy per color scheme, so the image itself needs no <style> (CSS picks one).
const mark = brand("g-host-mark.svg");
writeFileSync(join(out, "mark-ink.svg"), mark);
writeFileSync(join(out, "mark-paper.svg"), swap(mark, `fill="${INK}"`, `fill="${PAPER}"`, "g-host-mark.svg"));

const icon = brand("g-host-icon.svg");
// Full bleed for iOS, which applies its own mask.
const iconFull = swap(icon, 'rx="22"', 'rx="0"', "g-host-icon.svg");
const favicon = brand("favicon.svg");
const faviconStyle = /<style>[^<]*<\/style>/;
if (!faviconStyle.test(favicon)) throw new Error("favicon.svg: expected its <style> element");
const faviconInk = swap(favicon.replace(faviconStyle, ""), "<path ", `<path fill="${INK}" `, "favicon.svg");

// The social card (og:image), 1200×630: the mark in ink on linen. No text: resvg has no fonts here, and the page's
// title and description travel next to the image wherever it's shown.
const markPath = /<path [^>]*\/>/.exec(mark)?.[0];
if (!markPath) throw new Error("g-host-mark.svg: expected one <path>");
const og = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="${LINEN}"/><g transform="translate(390 105) scale(4.2)">${markPath}</g></svg>`;

const require = createRequire(import.meta.url);
await initWasm(readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
const png = (svg, width) => Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: width }, background: "rgba(0,0,0,0)" }).render().asPng());

/** favicon.ico for clients that ask for it by name: one 32×32 PNG in an ICO container (PNG entries are allowed). */
function ico(pngBytes) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // one image
  header.writeUInt8(32, 6); // width
  header.writeUInt8(32, 7); // height
  header.writeUInt8(0, 8); // no palette
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(pngBytes.length, 14);
  header.writeUInt32LE(22, 18); // data offset
  return Buffer.concat([header, pngBytes]);
}

writeFileSync(join(out, "og.png"), png(og, 1200));
// The Organization logo in the page's structured data.
writeFileSync(join(out, "icon-512.png"), png(icon, 512));
writeFileSync(join(out, "apple-touch-icon.png"), png(iconFull, 180));
writeFileSync(join(out, "favicon.ico"), ico(png(faviconInk, 32)));
console.log("dist/public: built");
