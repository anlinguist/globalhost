// Turns a corpus case into what the production review step works from: a git repo whose `main` is the fixture
// repo and whose `refs/pull/1/head` is the PR, bundled by the runner's own bundleReviewFrom, its diff read by
// dispatch's readDiff, and scanned by dispatch's scanReviewInputs. Commits are deterministic (fixed author,
// committer and dates), so a case's SHAs and patch ID are the same on every machine.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ScanHit } from "@globalhost/core";
import { readDiff, scanReviewInputs, type DiffInfo } from "@globalhost/dispatch";
import { GIT_SAFETY_ARGS, bundleReviewFrom, removeTemp, type ReviewBundle } from "@globalhost/runner";
import type { Corpus, FileTree, LoadedCase } from "./corpus.js";

const run = promisify(execFile);

/**
 * Every eval review is PR #1 implementing issue #1 of `EVAL_OWNER/<repo>`. The owner, author and slug read like an
 * ordinary small project: nothing the reviewer sees names the case, or says it is an eval or a fixture, so it reviews
 * as it would a real PR (the CLI test checks every task message and the bundle's git log).
 */
export const EVAL_PR = 1;
export const EVAL_ISSUE = 1;
export const EVAL_OWNER = { login: "acme-notes", id: 1 } as const;
/** The fixture commits' author and committer. */
export const EVAL_GIT_AUTHOR = { name: "Sam Lee", email: "sam@example.com" } as const;
export const evalRepoSlug = (repo: string) => `${EVAL_OWNER.login}/${repo}`;

const FIXED_DATE = "2026-01-01T00:00:00Z";
const HEAD_DATE = "2026-01-02T00:00:00Z";

function gitEnv(date: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: EVAL_GIT_AUTHOR.name,
    GIT_AUTHOR_EMAIL: EVAL_GIT_AUTHOR.email,
    GIT_COMMITTER_NAME: EVAL_GIT_AUTHOR.name,
    GIT_COMMITTER_EMAIL: EVAL_GIT_AUTHOR.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}

async function git(cwd: string, args: string[], date = FIXED_DATE): Promise<string> {
  const { stdout } = await run("git", [...GIT_SAFETY_ARGS, "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: gitEnv(date),
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

async function writeTree(root: string, tree: FileTree): Promise<void> {
  for (const [path, data] of tree) {
    const abs = join(root, ...path.split("/"));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, data, { mode: 0o644 });
  }
}

export interface MaterializedCase {
  repoDir: string;
  baseSha: string;
  headSha: string;
}

/** Writes the case's repo into `dir` as a git repo: `main` at the fixture, `refs/pull/1/head` at the PR. */
export async function materializeCase(corpus: Corpus, c: LoadedCase, dir: string): Promise<MaterializedCase> {
  const base = corpus.repos.get(c.def.repo);
  if (!base) throw new Error(`no repo ${c.def.repo}`);
  const repoDir = join(dir, c.def.repo);
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, ["init", "-q", "-b", "main"]);
  await writeTree(repoDir, base);
  await git(repoDir, ["add", "-A"]);
  await git(repoDir, ["commit", "-q", "-m", "Initial commit"]);
  const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
  await git(repoDir, ["checkout", "-q", "-b", `pr-${EVAL_PR}`]);
  await writeTree(repoDir, c.head);
  for (const p of c.def.deleted ?? []) await rm(join(repoDir, ...p.split("/")));
  await git(repoDir, ["add", "-A"]);
  await git(repoDir, ["commit", "-q", "-m", c.def.pr.commitMessage], HEAD_DATE);
  const headSha = await git(repoDir, ["rev-parse", "HEAD"]);
  await git(repoDir, ["update-ref", `refs/pull/${EVAL_PR}/head`, headSha]);
  await git(repoDir, ["checkout", "-q", "main"]);
  return { repoDir, baseSha, headSha };
}

export interface PreparedCase {
  case: LoadedCase;
  repo: string;
  bundle: ReviewBundle;
  diff: DiffInfo;
  /** The harness's reviewer-text scan over what the reviewer will read, as the review step computes it. */
  scanHits: ScanHit[];
  /** Removes the work repo (the bundle's directory is removed by startReview, or here if it never ran). */
  cleanup: () => Promise<void>;
}

/** Everything the review step has in hand just before startReview, for one case. */
export async function prepareCase(corpus: Corpus, c: LoadedCase): Promise<PreparedCase> {
  const work = await mkdtemp(join(tmpdir(), "globalhost-eval-"));
  let bundle: ReviewBundle | undefined;
  try {
    const m = await materializeCase(corpus, c, work);
    bundle = await bundleReviewFrom(m.repoDir, { baseBranch: "main", pr: EVAL_PR, headSha: m.headSha });
    const diff = await readDiff(bundle.bareDir, bundle.mergeBaseSha, bundle.headSha);
    const scanHits = scanReviewInputs({ diff, prTitle: c.def.pr.title, prBody: c.def.pr.body });
    const bundleDir = join(bundle.bareDir, "..");
    return {
      case: c,
      repo: evalRepoSlug(c.def.repo),
      bundle,
      diff,
      scanHits,
      cleanup: async () => {
        await removeTemp(bundleDir);
        await removeTemp(work);
      },
    };
  } catch (err) {
    if (bundle) await removeTemp(join(bundle.bareDir, ".."));
    await removeTemp(work);
    throw err;
  }
}
