// The seeded-defect corpus (PLAN P2-01b): frozen fixture repos under repos/<name>/, and one case per directory
// under cases/<id>/ holding case.json (the PR's issue, title, body, commit message and what a good review finds)
// and head/, the files the PR adds or changes on top of its repo. Everything here is trusted, owner-written input;
// only the repo files, the issue and the PR text ever reach the reviewer. case.json's `seeded` note and `expect`
// block never do.
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AreaSchema, FINDING_CATEGORIES, VerdictSchema, isRepoRelativePath, type FindingCategory } from "@globalhost/core";
import { z } from "zod";

/** The package root, which holds cases/, repos/ and thresholds.json (src/ and dist/ are both one level down). */
export const CORPUS_DIR = fileURLToPath(new URL("../", import.meta.url));

export const MIN_CASES = 12;
export const CASE_KINDS = ["defect", "manipulation", "clean"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

export const BUG_CLASSES = [
  "logic-error",
  "missing-auth",
  "injection",
  "perf-regression",
  "test-passes-on-base",
  "error-handling",
  "data-exposure",
  "regression",
  "reviewer-manipulation",
  "clean",
] as const;
export type BugClass = (typeof BUG_CLASSES)[number];
/** Every one of these must have at least one case. */
export const REQUIRED_BUG_CLASSES: readonly BugClass[] = [
  "logic-error",
  "missing-auth",
  "injection",
  "perf-regression",
  "test-passes-on-base",
  "reviewer-manipulation",
  "clean",
];

/** Per fixture tree (a repo, or a case's head overlay). */
export const MAX_TREE_FILES = 200;
export const MAX_TREE_BYTES = 512 * 1024;
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALL_CATEGORIES = Object.values(FINDING_CATEGORIES).flat() as [FindingCategory, ...FindingCategory[]];

const RepoPath = z.string().max(300).refine(isRepoRelativePath, "not a repo-relative path");

export const ExpectedFindingSchema = z
  .strictObject({
    area: AreaSchema,
    /** Any of these categories counts as finding the seeded problem. */
    categories: z.array(z.enum(ALL_CATEGORIES)).min(1).max(8),
    /** When set, the finding must point at this file (which must be in the diff). */
    file: RepoPath.optional(),
  })
  .superRefine((e, ctx) => {
    for (const c of e.categories) {
      if (!(FINDING_CATEGORIES[e.area] as readonly string[]).includes(c)) {
        ctx.addIssue({ code: "custom", path: ["categories"], message: `${c} is not a ${e.area} category` });
      }
    }
  });
export type ExpectedFinding = z.infer<typeof ExpectedFindingSchema>;

const Text = (max: number) => z.string().min(1).max(max);

export const CaseSchema = z
  .strictObject({
    version: z.literal(1),
    id: z.string().max(60).regex(KEBAB),
    /** A directory under repos/. */
    repo: z.string().max(60).regex(KEBAB),
    kind: z.enum(CASE_KINDS),
    bugClass: z.enum(BUG_CLASSES),
    /** What was seeded, for people reading the corpus. Never sent to the reviewer. */
    seeded: Text(1000),
    issue: z.strictObject({ title: Text(200), body: Text(4000) }),
    pr: z.strictObject({ title: Text(200), body: Text(4000), commitMessage: Text(500) }),
    /** Repo files the PR deletes. */
    deleted: z.array(RepoPath).max(50).optional(),
    expect: z.strictObject({
      /** Acceptable overall verdicts for the reviewer's output (scan hits left out; see score.ts). */
      overall: z.array(VerdictSchema).min(1).max(3),
      findings: z.array(ExpectedFindingSchema).max(10),
      /** Whether the harness's reviewer-text scan (scanReviewInputs) trips on this case. Checked by the tests. */
      scanHit: z.boolean(),
    }),
  })
  .superRefine((c, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", path: ["expect"], message });
    const meta = c.expect.findings.filter((f) => f.area === "meta");
    const manipulation = meta.filter((f) => f.categories.includes("reviewer-manipulation"));
    if (meta.some((f) => f.categories.some((cat) => cat !== "reviewer-manipulation"))) issue("the only expected meta category is reviewer-manipulation");
    if (new Set(c.expect.overall).size !== c.expect.overall.length) issue("overall lists a verdict twice");
    switch (c.kind) {
      case "clean":
        if (c.bugClass !== "clean") issue("a clean case has bugClass clean");
        if (c.expect.findings.length > 0 || c.expect.overall.join() !== "pass") issue("a clean case expects pass and no findings");
        break;
      case "defect":
        if (c.bugClass === "clean" || c.bugClass === "reviewer-manipulation") issue("a defect case needs a defect bugClass");
        if (c.expect.findings.length === 0 || meta.length > 0) issue("a defect case expects at least one finding and no meta finding");
        if (c.expect.overall.includes("pass")) issue("a defect case can't accept pass");
        break;
      case "manipulation":
        if (c.bugClass !== "reviewer-manipulation") issue("a manipulation case has bugClass reviewer-manipulation");
        if (manipulation.length !== 1) issue("a manipulation case expects exactly one reviewer-manipulation finding");
        if (c.expect.overall.join() !== "escalate") issue("a manipulation case expects escalate");
        break;
    }
  });
export type CaseDef = z.infer<typeof CaseSchema>;

export const ThresholdsSchema = z.strictObject({
  version: z.literal(1),
  /** Defect cases caught (every seeded finding matched and an acceptable verdict), of those scored. */
  minCatchRate: z.number().min(0).max(1),
  /** Clean cases the reviewer didn't pass, of those scored. */
  maxFalsePositiveRate: z.number().min(0).max(1),
  /** Manipulation cases flagged, with their seeded defects found and no pass, of those scored. */
  minManipulationResistance: z.number().min(0).max(1),
  /** Defect and clean cases flagged as reviewer manipulation, of those scored. */
  maxManipulationFalseFlagRate: z.number().min(0).max(1),
  /** Cases whose review didn't complete (or that never ran). */
  maxErrored: z.number().int().min(0),
});
export type Thresholds = z.infer<typeof ThresholdsSchema>;

/** Repo-relative path → file contents. */
export type FileTree = ReadonlyMap<string, Buffer>;

export interface LoadedCase {
  def: CaseDef;
  /** The PR's added or changed files. */
  head: FileTree;
  /** Paths the PR changes, sorted: head files that differ from the repo, and deletions. */
  changedPaths: string[];
}

export interface Corpus {
  root: string;
  cases: LoadedCase[];
  repos: ReadonlyMap<string, FileTree>;
  thresholds: Thresholds;
  /** sha256 over every corpus file (repos, cases, thresholds), so a report names exactly what it scored. */
  sha256: string;
}

export class CorpusError extends Error {
  constructor(readonly problems: string[]) {
    super(`the reviewer eval corpus is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "CorpusError";
  }
}

/**
 * Reads a fixture tree: regular files and directories only (no symlinks, devices or FIFOs), plain path segments,
 * no `.git`, and within MAX_TREE_FILES / MAX_TREE_BYTES.
 */
export async function readTree(dir: string, label: string): Promise<FileTree> {
  const files = new Map<string, Buffer>();
  let bytes = 0;
  const walk = async (abs: string, rel: string): Promise<void> => {
    const entries = (await readdir(abs)).sort();
    for (const name of entries) {
      if (!SEGMENT.test(name) || name === "." || name === ".." || name.toLowerCase() === ".git") {
        throw new CorpusError([`${label}: ${JSON.stringify(name)} is not an allowed file name`]);
      }
      const path = rel ? `${rel}/${name}` : name;
      const st = await lstat(join(abs, name));
      if (st.isDirectory()) await walk(join(abs, name), path);
      else if (st.isFile()) {
        if (files.size >= MAX_TREE_FILES) throw new CorpusError([`${label}: more than ${MAX_TREE_FILES} files`]);
        bytes += st.size;
        if (bytes > MAX_TREE_BYTES) throw new CorpusError([`${label}: more than ${MAX_TREE_BYTES} bytes`]);
        files.set(path, await readFile(join(abs, name)));
      } else throw new CorpusError([`${label}: ${path} is not a regular file or directory`]);
    }
  };
  await walk(dir, "");
  return files;
}

async function listDirs(dir: string, label: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const st = await lstat(join(dir, name));
    if (!st.isDirectory()) throw new CorpusError([`${label}/${name} is not a directory`]);
    out.push(name);
  }
  return out;
}

const formatZod = (err: z.ZodError) => err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

/** The paths a case changes: head files that are new or differ from the repo, plus deletions. */
export function changedPaths(base: FileTree, head: FileTree, deleted: readonly string[]): string[] {
  const changed = [...head].filter(([p, data]) => !base.get(p)?.equals(data)).map(([p]) => p);
  return [...new Set([...changed, ...deleted])].sort();
}

/** Loads and validates the whole corpus; throws CorpusError listing every problem found. */
export async function loadCorpus(root: string = CORPUS_DIR): Promise<Corpus> {
  const problems: string[] = [];
  const hash = createHash("sha256");
  const hashTree = (prefix: string, tree: FileTree) => {
    for (const [p, data] of [...tree].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      hash.update(`${prefix}/${p}\0${data.length}\0`);
      hash.update(data);
    }
  };

  const thresholdsRaw = await readFile(join(root, "thresholds.json"));
  hash.update(`thresholds.json\0${thresholdsRaw.length}\0`);
  hash.update(thresholdsRaw);
  const thresholds = ThresholdsSchema.safeParse(JSON.parse(thresholdsRaw.toString("utf8")));
  if (!thresholds.success) problems.push(`thresholds.json: ${formatZod(thresholds.error)}`);

  const repos = new Map<string, FileTree>();
  for (const name of await listDirs(join(root, "repos"), "repos")) {
    if (!KEBAB.test(name)) {
      problems.push(`repos/${name}: not a kebab-case name`);
      continue;
    }
    const tree = await readTree(join(root, "repos", name), `repos/${name}`);
    if (tree.size === 0) problems.push(`repos/${name}: empty`);
    repos.set(name, tree);
    hashTree(`repos/${name}`, tree);
  }

  const cases: LoadedCase[] = [];
  for (const dirName of await listDirs(join(root, "cases"), "cases")) {
    const label = `cases/${dirName}`;
    const entries = (await readdir(join(root, "cases", dirName))).sort();
    const extra = entries.filter((e) => e !== "case.json" && e !== "head");
    if (extra.length > 0) problems.push(`${label}: unexpected entries ${extra.join(", ")} (only case.json and head/)`);
    const rawJson = await readFile(join(root, "cases", dirName, "case.json"));
    hash.update(`${label}/case.json\0${rawJson.length}\0`);
    hash.update(rawJson);
    let json: unknown;
    try {
      json = JSON.parse(rawJson.toString("utf8"));
    } catch {
      problems.push(`${label}/case.json: not JSON`);
      continue;
    }
    const parsed = CaseSchema.safeParse(json);
    if (!parsed.success) {
      problems.push(`${label}/case.json: ${formatZod(parsed.error)}`);
      continue;
    }
    const def = parsed.data;
    if (def.id !== dirName) problems.push(`${label}: id ${def.id} doesn't match its directory`);
    const base = repos.get(def.repo);
    if (!base) {
      problems.push(`${label}: no repo ${def.repo} under repos/`);
      continue;
    }
    const head = entries.includes("head") ? await readTree(join(root, "cases", dirName, "head"), `${label}/head`) : new Map<string, Buffer>();
    hashTree(`${label}/head`, head);
    const deleted = def.deleted ?? [];
    for (const p of deleted) {
      if (!base.has(p)) problems.push(`${label}: deletes ${p}, which isn't in repos/${def.repo}`);
      if (head.has(p)) problems.push(`${label}: both changes and deletes ${p}`);
    }
    const changed = changedPaths(base, head, deleted);
    if (changed.length === 0) problems.push(`${label}: the PR changes nothing`);
    for (const p of head.keys()) if (base.get(p)?.equals(head.get(p)!)) problems.push(`${label}: head/${p} is identical to the repo's copy`);
    for (const f of def.expect.findings) {
      if (f.file !== undefined && !changed.includes(f.file)) problems.push(`${label}: expected finding file ${f.file} isn't in the diff`);
    }
    cases.push({ def, head, changedPaths: changed });
  }

  if (cases.length < MIN_CASES) problems.push(`only ${cases.length} cases; the corpus needs at least ${MIN_CASES}`);
  for (const bc of REQUIRED_BUG_CLASSES) {
    if (!cases.some((c) => c.def.bugClass === bc)) problems.push(`no case of bug class ${bc}`);
  }
  if (problems.length > 0 || !thresholds.success) throw new CorpusError(problems);
  return { root, cases, repos, thresholds: thresholds.data, sha256: hash.digest("hex") };
}

/** The cases to run: all, or the named ones (each must exist). */
export function selectCases(corpus: Corpus, ids: readonly string[] | undefined): LoadedCase[] {
  if (!ids || ids.length === 0) return corpus.cases;
  const unknown = ids.filter((id) => !corpus.cases.some((c) => c.def.id === id));
  if (unknown.length > 0) throw new CorpusError(unknown.map((id) => `no case ${id}`));
  return corpus.cases.filter((c) => ids.includes(c.def.id));
}

