// Assembles dist/public, the directory Wrangler uploads as the Worker's static assets (wrangler.jsonc `assets`).
//   --clean  empties dist/ (run before tsc, so a renamed module can't linger)
//   (none)   copies public/ and the brand icons in, then fills the service worker's build id and shell list.
// No dependencies: Node's fs and crypto only.
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "public");

if (process.argv.includes("--clean")) {
  rmSync(join(root, "dist"), { recursive: true, force: true });
  process.exit(0);
}

mkdirSync(out, { recursive: true });
cpSync(join(root, "public"), out, { recursive: true });
// The mark is drawn once, in docs/brand (docs/BRAND.md: don't redraw it); the app ships those files as they are.
copyFileSync(join(root, "..", "..", "docs", "brand", "g-host-icon.svg"), join(out, "icon.svg"));
copyFileSync(join(root, "..", "..", "docs", "brand", "favicon.svg"), join(out, "favicon.svg"));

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
const shell = ["/", ...files.filter((f) => f !== "/index.html" && !f.startsWith("/notifications/"))];

const fill = (text, placeholder, value) => {
  const count = text.split(placeholder).length - 1;
  if (count !== 1) throw new Error(`sw.js: expected one ${placeholder}, found ${count}`);
  return text.replace(placeholder, value);
};
sw = fill(sw, '"__GHOST_BUILD_ID__"', JSON.stringify(buildId));
sw = fill(sw, '["__GHOST_SHELL__"]', JSON.stringify(shell));
writeFileSync(swPath, sw);
console.log(`dist/public: ${files.length + 1} files, build ${buildId}`);
