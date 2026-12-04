// Assembles dist/public, the directory Wrangler uploads as the Worker's static assets (wrangler.jsonc `assets`).
//   --clean  empties dist/ (run before tsc, so a renamed module can't linger)
//   (none)   copies public/ and the brand files in, renders the PNG icons, then fills the service worker's build id
//            and shell list.
// One dev dependency, @resvg/resvg-wasm (pinned): it rasterizes the brand SVGs into the PNG icons iOS and the manifest
// need (docs/BRAND.md). It's WebAssembly, with no install script and no native binary, and runs only here, at build time.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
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

// ---- the brand files -------------------------------------------------------------------------------------------------
// The mark is drawn once, in docs/brand (docs/BRAND.md: don't redraw it). The app ships icon.svg and favicon.svg as they
// are; every other icon is derived from them here by small, checked text edits, then rendered.
const brand = (name) => readFileSync(join(root, "..", "..", "docs", "brand", name), "utf8");
copyFileSync(join(root, "..", "..", "docs", "brand", "g-host-icon.svg"), join(out, "icon.svg"));
copyFileSync(join(root, "..", "..", "docs", "brand", "favicon.svg"), join(out, "favicon.svg"));

/** `text` with exactly one `from` replaced, or a build failure if the brand file no longer has it. */
const swap = (text, from, to, what) => {
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${what}: expected one ${JSON.stringify(from)}, found ${count}`);
  return text.replace(from, to);
};

const INK = "#16261F";
const PAPER = "#F1EAD8";
const icon = brand("g-host-icon.svg");
// Full bleed (no rounded corners) for the maskable icon and iOS, which apply their own mask; transparent corners would
// show as black there. The ghost already sits inside the maskable safe zone (a circle of 40% radius).
const iconFull = swap(icon, 'rx="22"', 'rx="0"', "g-host-icon.svg");
// The favicon switches color with an inline <style>; the PNGs are rendered from fixed-color copies instead.
const favicon = brand("favicon.svg");
const faviconStyle = /<style>[^<]*<\/style>/;
if (!faviconStyle.test(favicon)) throw new Error("favicon.svg: expected its <style> element");
const faviconIn = (color) => swap(favicon.replace(faviconStyle, ""), "<path ", `<path fill="${color}" `, "favicon.svg");
// The header's mark: one copy per color scheme, so the image itself needs no <style> (CSS picks one).
const mark = brand("g-host-mark.svg");
writeFileSync(join(out, "mark-ink.svg"), mark);
writeFileSync(join(out, "mark-paper.svg"), swap(mark, `fill="${INK}"`, `fill="${PAPER}"`, "g-host-mark.svg"));

const require = createRequire(import.meta.url);
await initWasm(readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
const png = (svg, size) => Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: size }, background: "rgba(0,0,0,0)" }).render().asPng());

const PNGS = {
  "icon-192.png": [icon, 192],
  "icon-512.png": [icon, 512],
  "icon-maskable-512.png": [iconFull, 512],
  "apple-touch-icon.png": [iconFull, 180],
  "favicon-32.png": [faviconIn(INK), 32],
  "favicon-dark-32.png": [faviconIn(PAPER), 32],
};
for (const [name, [svg, size]] of Object.entries(PNGS)) writeFileSync(join(out, name), png(svg, size));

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
writeFileSync(join(out, "favicon.ico"), ico(readFileSync(join(out, "favicon-32.png"))));

// ---- the service worker --------------------------------------------------------------------------------------------

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const swPath = join(out, "sw.js");
let sw = readFileSync(swPath, "utf8");
// tsc marks a file with no imports as a module (`export {};`); a classic service worker can't contain it.
sw = sw.replace(/^export \{\};\s*$/m, "");
if (/^\s*(import|export)\b/m.test(sw)) throw new Error("sw.js must be a classic script: no import or export");

const files = walk(out)
  .map((p) => "/" + relative(out, p).split(sep).join("/"))
  .filter((p) => p !== "/sw.js")
  .sort();
const hash = createHash("sha256");
for (const f of files) hash.update(f).update("\0").update(readFileSync(join(out, f.slice(1)))).update("\0");
const buildId = hash.digest("hex").slice(0, 16);
// The navigation shell is cached as "/" (the Worker serves index.html there).
const shell = ["/", ...files.filter((f) => f !== "/index.html")];

const fill = (text, placeholder, value) => {
  const count = text.split(placeholder).length - 1;
  if (count !== 1) throw new Error(`sw.js: expected one ${placeholder}, found ${count}`);
  return text.replace(placeholder, value);
};
sw = fill(sw, '"__GHOST_BUILD_ID__"', JSON.stringify(buildId));
sw = fill(sw, '["__GHOST_SHELL__"]', JSON.stringify(shell));
writeFileSync(swPath, sw);
console.log(`dist/public: ${files.length + 1} files, build ${buildId}`);
