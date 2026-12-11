import type { Detection, RepoSnapshot } from "@globalhost/core";
import { MAX_MANIFEST_CHARS } from "@globalhost/profile-toolchains";
import { detectWebApp, KNOWN_SCRIPTS, type KnownScript, type PackageManager } from "@globalhost/profile-web-app";
import { serviceConfigSchema, type ServiceConfig } from "./config.js";

export const LANGUAGES = ["python", "node", "none"] as const;
export type Language = (typeof LANGUAGES)[number];

/** HTTP server frameworks, per language. A direct dependency on one is what makes a part a service. */
export const PYTHON_SERVERS = ["fastapi", "starlette", "flask", "django", "aiohttp", "litestar", "sanic", "quart", "uvicorn", "gunicorn", "hypercorn", "granian", "mcp", "fastmcp"] as const;
export const NODE_SERVERS = ["@nestjs/core", "express", "fastify", "hono", "koa", "@hapi/hapi", "restify", "polka"] as const;
export type ServerFramework = (typeof PYTHON_SERVERS)[number] | (typeof NODE_SERVERS)[number] | "none";

/** Python dev tools the verify steps run through uv when the project declares them as dependencies. */
export const PYTHON_TOOLS = ["pytest", "mypy", "pyright", "ruff"] as const;
export type PythonTool = (typeof PYTHON_TOOLS)[number];

export interface ServiceDetection extends Detection<ServiceConfig> {
  language: Language;
  framework: ServerFramework;
  /** `uv` for Python (the only Python workflow supported), a Node package manager, or `none`. */
  packageManager: "uv" | PackageManager | "none";
  /** Python: which of PYTHON_TOOLS pyproject.toml declares. All false for Node. */
  pythonTools: Record<PythonTool, boolean>;
  /** Node: which of KNOWN_SCRIPTS package.json defines. All false for Python. */
  scripts: Record<KnownScript, boolean>;
  /** Node: the `test` script's text, for the tests-first check only (never put in a prompt). */
  testScript?: string;
  typescript: boolean;
}

const NODE_LOCKFILES = ["pnpm-lock.yaml", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb"];

const MAX_CONFIDENCE = 0.97;
const round = (n: number): number => Math.round(n * 100) / 100;

function join(dir: string, file: string): string {
  return dir === "." || dir === "" ? file : `${dir.replace(/\/+$/, "")}/${file}`;
}

function selfAndParents(dir: string): string[] {
  const out: string[] = [];
  for (let d: string | undefined = dir === "" ? "." : dir.replace(/\/+$/, ""); d !== undefined; ) {
    out.push(d);
    if (d === ".") break;
    const i = d.lastIndexOf("/");
    d = i === -1 ? "." : d.slice(0, i);
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function readCapped(repo: RepoSnapshot, path: string, evidence: string[]): Promise<string | undefined> {
  if (!repo.files.includes(path)) return undefined;
  const text = await repo.readFile(path);
  if (text !== undefined && text.length > MAX_MANIFEST_CHARS) {
    evidence.push(`${path} is too large to read; ignored`);
    return undefined;
  }
  return text;
}

/**
 * Does pyproject.toml declare `name` as a dependency anywhere (project, optional or dependency groups)? A PEP 508
 * string starts with the name, and PEP 503 treats `-`, `_` and `.` alike. Comments are dropped first.
 */
export function declaresPythonDep(pyproject: string, name: string): boolean {
  const pattern = new RegExp(`^${name.split(/[-_.]/).map(escapeRe).join("[-_.]")}(?![A-Za-z0-9_.-])`, "i");
  return dependencyStrings(pyproject).some((d) => pattern.test(d.trim()));
}

/** Arrays of dependency strings: `[project] dependencies`, and every array in `[project.optional-dependencies]` and `[dependency-groups]`. */
const DEP_TABLES: ReadonlyArray<readonly [string, RegExp]> = [
  ["project", /^dependencies$/],
  ["project.optional-dependencies", /^.+$/],
  ["dependency-groups", /^.+$/],
  // The older uv layout, still read by uv as the dev group.
  ["tool.uv", /^dev-dependencies$/],
];

/**
 * The quoted strings inside dependency arrays only (not descriptions, scripts or tool config). A small string-aware
 * scan, bounded by the manifest cap: a string's `]` (`uvicorn[standard]`) doesn't end its array, `#` outside a
 * string starts a comment. Anything it can't follow just yields fewer strings.
 */
export function dependencyStrings(pyproject: string): string[] {
  const out: string[] = [];
  let table = "";
  const lines = pyproject.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = header[1]!.trim().replace(/\s+/g, "").replace(/"/g, "");
      continue;
    }
    const assign = /^\s*("?)([A-Za-z0-9_.-]+)\1\s*=\s*\[/.exec(line);
    const rule = DEP_TABLES.find(([t]) => t === table);
    if (!assign || !rule || !rule[1].test(assign[2]!)) continue;
    // Scan from just after `[` to the matching `]`, across lines.
    let text = line.slice(assign[0].length);
    let depth = 1;
    let quote: string | undefined;
    let current = "";
    for (;;) {
      for (let j = 0; j < text.length && depth > 0; j++) {
        const c = text[j]!;
        if (quote) {
          if (c === quote) {
            out.push(current);
            current = "";
            quote = undefined;
          } else current += c;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "#") break;
        else if (c === "[") depth++;
        else if (c === "]") depth--;
      }
      if (depth === 0 || i + 1 >= lines.length) break;
      text = lines[++i]!;
      quote = undefined;
      current = "";
    }
  }
  return out;
}

const noScripts = (): Record<KnownScript, boolean> => Object.fromEntries(KNOWN_SCRIPTS.map((s) => [s, false])) as Record<KnownScript, boolean>;
const noTools = (): Record<PythonTool, boolean> => Object.fromEntries(PYTHON_TOOLS.map((t) => [t, false])) as Record<PythonTool, boolean>;

async function detectPythonService(repo: RepoSnapshot, path: string, pyproject: string): Promise<ServiceDetection> {
  const at = (f: string) => join(path, f);
  const evidence: string[] = [];
  const framework = PYTHON_SERVERS.find((n) => declaresPythonDep(pyproject, n)) ?? "none";
  let confidence = framework === "none" ? 0.3 : 0.85;
  evidence.push(framework === "none" ? `${at("pyproject.toml")} declares no HTTP server framework` : `${at("pyproject.toml")} depends on ${framework}`);

  const lock = selfAndParents(path).map((d) => join(d, "uv.lock")).find((f) => repo.files.includes(f));
  if (lock) evidence.push(`lockfile ${lock} → uv`);
  else {
    confidence -= 0.2;
    evidence.push("no uv.lock; only uv projects are supported, so set config.install and config.test");
  }
  const pythonTools = Object.fromEntries(PYTHON_TOOLS.map((t) => [t, declaresPythonDep(pyproject, t)])) as Record<PythonTool, boolean>;
  if (pythonTools.pytest) {
    confidence += 0.05;
    evidence.push(`${at("pyproject.toml")} declares pytest`);
  }
  if (repo.files.includes(at("Dockerfile"))) {
    confidence += 0.05;
    evidence.push(`${at("Dockerfile")} present`);
  }
  return {
    confidence: round(Math.min(MAX_CONFIDENCE, Math.max(0, confidence))),
    evidence,
    suggestedConfig: serviceConfigSchema.parse({}),
    language: "python",
    framework,
    packageManager: lock ? "uv" : "none",
    pythonTools,
    scripts: noScripts(),
    typescript: false,
  };
}

async function detectNodeService(repo: RepoSnapshot, path: string): Promise<ServiceDetection> {
  const at = (f: string) => join(path, f);
  // Package manager, scripts, TypeScript and any web framework come from web-app's detection of the same directory.
  const web = await detectWebApp(repo, path);
  // web-app assumes npm without a lockfile; a service install is from a lockfile or the owner's command, never a guess.
  const lockfile = selfAndParents(path).some((d) => NODE_LOCKFILES.some((f) => repo.files.includes(join(d, f))));
  const evidence: string[] = [];
  let deps = new Set<string>();
  let start = false;
  try {
    const pkg: unknown = JSON.parse((await readCapped(repo, at("package.json"), evidence)) ?? "null");
    if (typeof pkg === "object" && pkg !== null && !Array.isArray(pkg)) {
      const rec = pkg as Record<string, unknown>;
      const keys = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.keys(v) : []);
      deps = new Set([...keys(rec.dependencies), ...keys(rec.devDependencies)]);
      start = keys(rec.scripts).includes("start");
    }
  } catch {
    evidence.push(`${at("package.json")} is not valid JSON`);
  }
  const framework = NODE_SERVERS.find((n) => deps.has(n)) ?? "none";
  let confidence = 0;
  if (framework !== "none") {
    confidence = 0.8;
    evidence.push(`${at("package.json")} depends on ${framework}`);
    if (start) {
      confidence += 0.05;
      evidence.push(`${at("package.json")} has a start script`);
    }
    if (repo.files.includes(at("Dockerfile"))) {
      confidence += 0.05;
      evidence.push(`${at("Dockerfile")} present`);
    }
  } else evidence.push("no HTTP server framework dependency found");
  if (!lockfile) evidence.push("no Node lockfile; set config.install and the other commands");
  // A frontend framework means web-app's part (a custom server for one is still a web app).
  if (web.framework !== "none") {
    confidence -= 0.5;
    evidence.push(`web framework ${web.framework} found; that is the web-app profile's part`);
  }
  return {
    confidence: round(Math.min(MAX_CONFIDENCE, Math.max(0, confidence))),
    evidence,
    suggestedConfig: serviceConfigSchema.parse({}),
    language: "node",
    framework,
    packageManager: lockfile ? web.packageManager : "none",
    pythonTools: noTools(),
    scripts: web.scripts,
    ...(web.testScript === undefined ? {} : { testScript: web.testScript }),
    typescript: web.typescript,
  };
}

/**
 * Is `path` an HTTP service? A Python uv project (pyproject.toml) or a Node package (package.json) with a server
 * framework dependency. Python wins when both manifests are present and it names a server. Everything returned except
 * `evidence` (and the Node `testScript`) is drawn from fixed sets, so it can go in a prompt.
 */
export async function detectService(repo: RepoSnapshot, path: string): Promise<ServiceDetection> {
  const evidence: string[] = [];
  const pyproject = await readCapped(repo, join(path, "pyproject.toml"), evidence);
  const hasPackageJson = repo.files.includes(join(path, "package.json"));
  if (pyproject !== undefined) {
    const py = await detectPythonService(repo, path, pyproject);
    if (py.framework !== "none" || !hasPackageJson) return { ...py, evidence: [...evidence, ...py.evidence] };
  }
  if (hasPackageJson) {
    const node = await detectNodeService(repo, path);
    return { ...node, evidence: [...evidence, ...node.evidence] };
  }
  return {
    confidence: 0,
    evidence: [...evidence, "no pyproject.toml or package.json"],
    suggestedConfig: serviceConfigSchema.parse({}),
    language: "none",
    framework: "none",
    packageManager: "none",
    pythonTools: noTools(),
    scripts: noScripts(),
    typescript: false,
  };
}
