// The child side of `globalhost dispatch guardrails` (PLAN P2-03 slice 2, ADR-0015 §8–10, ADR-0028): runs the pure
// guardrails engine over a PR that the parent step has already fetched into a bare repo (never checked out).
//
// It runs in its own Node process (`globalhost dispatch guardrails-eval`), started by the parent with a heap limit
// and a hard kill timeout, because profile guardrails parse attacker-written lockfiles synchronously: a hostile one
// can stall or exhaust the heap, and nothing inside a process survives that. A crash, a kill or anything but a valid
// answer on stdout is a trip in the parent (guardrails-step.ts). This process gets no token and no network: its
// environment is PATH and HOME, and it only reads the bare repo with git.
//
// Input (stdin, JSON) and output (stdout, JSON) are validated on both sides. The report it prints is the engine's,
// whose strings are fixed text or safePath/safeText output; the parent validates those shapes again before posting.
import { execFile } from "node:child_process";
import {
  evaluateGuardrails,
  guardrailInputsFor,
  releaseSafeFor,
  parseFactoryYaml,
  validateFactoryConfig,
  MAX_FACTORY_YAML_BYTES,
  type ApprovalEvidence,
  type ChangedFile,
  type DiffCtx,
  type GuardrailRegistry,
  type GuardrailReport,
  type Registry,
  type ReleaseSafetyRegistry,
} from "@globalhost/core";
import { GIT_SAFETY_ARGS } from "@globalhost/runner";
import { z } from "zod";

/** What a guardrail may read of one file; bigger reads throw, and the engine turns a throw into a `fail`. */
export const MAX_READ_BYTES = 16 * 1024 * 1024;
/** `git diff --raw -z` output at most; past it the diff can't be listed completely, which fails. */
export const MAX_RAW_DIFF_BYTES = 32 * 1024 * 1024;
const ZERO_SHA = "0".repeat(40);
const SHA40 = /^[0-9a-f]{40}$/;
/** A regular file's modes: only these have contents a guardrail reads. A symlink's blob is its target, not a file. */
const REGULAR_MODES = new Set(["100644", "100755"]);

/** Why the child couldn't produce a report: a closed set, so it is safe to post. */
export const EVAL_FAILURE_CODES = {
  "bad-input": "the guardrails process got malformed input",
  "config-unreadable": "factory.yaml on the default branch could not be read",
  "config-invalid": "factory.yaml on the default branch is not valid",
  "diff-failed": "the PR's changed files could not be listed",
  "path-encoding": "a changed path is not valid UTF-8",
  "engine-error": "the guardrails engine failed",
} as const;
export type EvalFailureCode = keyof typeof EVAL_FAILURE_CODES;

const Sha = z.string().regex(SHA40);
const LabelEventSchema = z.strictObject({
  action: z.enum(["labeled", "unlabeled"]),
  label: z.string().max(256),
  actor: z.strictObject({ id: z.number().int(), type: z.string().max(64), login: z.string().max(256).optional() }).nullable(),
  at: z.string().max(64),
  headSha: Sha.nullable(),
});

export const EvalInputSchema = z.strictObject({
  v: z.literal(1),
  bareDir: z.string().min(1).max(4096).startsWith("/"),
  /** The default branch's tip: factory.yaml is read here, never from the PR. */
  baseSha: Sha,
  mergeBaseSha: Sha,
  headSha: Sha,
  /** From the workflow file. Only IDs that factory.yaml on the default branch also lists count. */
  ownerIds: z.array(z.number().int().positive()).max(50),
  approval: z.strictObject({
    lastPushAt: z.string().max(64),
    appActorIds: z.array(z.number().int()).max(10),
    currentLabels: z.array(z.string().max(256)).max(500),
    events: z.array(LabelEventSchema).max(5000),
    eventsComplete: z.boolean(),
  }),
});
export type EvalInput = z.infer<typeof EvalInputSchema>;

/**
 * `ownerIds` are the IDs the child judged labels against (the workflow file's that factory.yaml also lists). The parent
 * intersects them with the workflow file's again and recomputes every approval itself from its own label evidence, so
 * this answer can't clear a guardrail or add an owner (ADR-0028 §3).
 */
export type EvalOutput = { ok: true; report: GuardrailReport; ownerIds: number[]; policy: EvalPolicy } | { ok: false; code: EvalFailureCode };

/**
 * What the merge policy (ADR-0034) reads from factory.yaml on the default branch, which this process already
 * validates: the autonomy level, whether every prod part's adapters declare ADR-0015 §9's release safety, and the
 * PR review budget. The parent treats these as hints that can only lower what it does: a level below L3 or an unsafe
 * release keeps it from acting, and a lower budget escalates sooner.
 */
export interface EvalPolicy {
  autonomy: "L0" | "L1" | "L2" | "L3";
  releaseSafe: boolean;
  reviewPerPrUsd: number;
}

// ---- git ----------------------------------------------------------------------------------------------------------

/** git over the bare repo: hooks, maintenance and user/system config off, no credentials, stdout as bytes. */
function gitBytes(cwd: string, args: readonly string[], maxBuffer: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...GIT_SAFETY_ARGS, "-c", "core.quotePath=false", ...args],
      {
        cwd,
        encoding: "buffer",
        maxBuffer,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      },
      (err, stdout) => (err ? reject(new Error(`git ${args[0]} failed`)) : resolve(stdout)),
    );
  });
}

export interface RawDiffEntry extends ChangedFile {
  /** Blob IDs on each side; the zero ID for "no file on this side". */
  baseBlob: string;
  headBlob: string;
}

const RAW_META = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])([0-9]{0,3})$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export class PathEncodingError extends Error {
  constructor() {
    super("a changed path is not valid UTF-8");
    this.name = "PathEncodingError";
  }
}

/**
 * Parses `git diff --raw -z --no-abbrev` output. Each record is `:<mode> <mode> <blob> <blob> <status>\0<path>\0`, with
 * a second path for a rename or copy (not produced with --no-renames, but parsed so a stray one can't shift the rest).
 * Anything else throws: a list we can't read completely must not look complete.
 */
export function parseRawDiff(raw: Buffer): RawDiffEntry[] {
  const fields: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      fields.push(raw.subarray(start, i));
      start = i + 1;
    }
  }
  if (start !== raw.length) throw new Error("raw diff does not end with NUL");
  const text = (b: Buffer) => {
    try {
      return utf8.decode(b);
    } catch {
      throw new PathEncodingError();
    }
  };
  const out: RawDiffEntry[] = [];
  for (let i = 0; i < fields.length; ) {
    const m = RAW_META.exec(fields[i]!.toString("latin1"));
    if (!m) throw new Error("unexpected raw diff record");
    const status = m[5]!;
    const twoPaths = status === "R" || status === "C";
    const need = twoPaths ? 3 : 2;
    if (i + need > fields.length) throw new Error("truncated raw diff record");
    const first = text(fields[i + 1]!);
    const second = twoPaths ? text(fields[i + 2]!) : undefined;
    out.push({
      path: second ?? first,
      ...(second !== undefined ? { previousPath: first } : {}),
      modes: [m[1]!, m[2]!],
      baseBlob: m[3]!,
      headBlob: m[4]!,
    });
    i += need;
  }
  return out;
}

/** The PR's changes, merge base to head, as git sees them: paths, modes and blob IDs. No rename detection. */
export async function readRawDiff(bareDir: string, mergeBaseSha: string, headSha: string): Promise<RawDiffEntry[]> {
  const raw = await gitBytes(
    bareDir,
    ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", mergeBaseSha, headSha],
    MAX_RAW_DIFF_BYTES,
  );
  return parseRawDiff(raw);
}

const text = new TextDecoder("utf-8");

async function readBlob(bareDir: string, blob: string): Promise<string> {
  const size = Number((await gitBytes(bareDir, ["cat-file", "-s", blob], 1024)).toString("latin1").trim());
  if (!Number.isSafeInteger(size) || size > MAX_READ_BYTES) throw new Error("file too large to read");
  return text.decode(await gitBytes(bareDir, ["cat-file", "blob", blob], MAX_READ_BYTES + 1024));
}

/** A regular file at `commit:path`, or undefined when there is none (or it is a symlink, submodule or directory). */
async function readAt(bareDir: string, commit: string, path: string): Promise<string | undefined> {
  // `ls-tree -z` reports the mode, so a symlink isn't read as if it were the file it names.
  // Literal pathspecs, so a `*` or `:(glob)` in the name is just a character.
  const listed = (await gitBytes(bareDir, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path], 1024 * 1024)).toString("utf8");
  for (const record of listed.split("\0")) {
    const m = /^([0-7]{6}) (\w+) ([0-9a-f]{40})\t([\s\S]*)$/.exec(record);
    if (!m || m[4] !== path) continue;
    return REGULAR_MODES.has(m[1]!) && m[2] === "blob" ? readBlob(bareDir, m[3]!) : undefined;
  }
  return undefined;
}

/**
 * Readers for the engine. A changed path is read by the blob IDs git listed for it, so what a guardrail reads is
 * exactly what the diff said changed; any other path is looked up at the merge base or the head.
 */
export function gitReaders(bareDir: string, entries: readonly RawDiffEntry[], mergeBaseSha: string, headSha: string): Pick<DiffCtx, "readBase" | "readHead"> {
  const byPath = new Map<string, { mode: string; blob: string }[]>();
  for (const e of entries) {
    const sides = [
      { mode: e.modes[0]!, blob: e.baseBlob },
      { mode: e.modes[1]!, blob: e.headBlob },
    ];
    const prior = byPath.get(e.path);
    // Two records for one path (which git doesn't produce) make it ambiguous: refuse to read it.
    byPath.set(e.path, prior ? [] : sides);
  }
  const read = async (path: string, side: 0 | 1): Promise<string | undefined> => {
    const known = byPath.get(path);
    if (known) {
      if (known.length === 0) throw new Error("ambiguous path");
      const { mode, blob } = known[side]!;
      if (blob === ZERO_SHA || !REGULAR_MODES.has(mode)) return undefined;
      return readBlob(bareDir, blob);
    }
    return readAt(bareDir, side === 0 ? mergeBaseSha : headSha, path);
  };
  return { readBase: (p) => read(p, 0), readHead: (p) => read(p, 1) };
}

// ---- the evaluation ----------------------------------------------------------------------------------------------

export type GuardrailsRegistry = Registry & GuardrailRegistry & ReleaseSafetyRegistry;

/**
 * Everything the child does, in-process (tests call this directly). factory.yaml comes from the default branch's tip,
 * owner IDs must be in both the workflow file and that factory.yaml, and the changed files come from git.
 */
export async function evaluateAt(input: EvalInput, registry: GuardrailsRegistry): Promise<EvalOutput> {
  let yamlText: Buffer;
  try {
    yamlText = await gitBytes(input.bareDir, ["cat-file", "blob", `${input.baseSha}:factory.yaml`], MAX_FACTORY_YAML_BYTES + 1024);
  } catch {
    return { ok: false, code: "config-unreadable" };
  }
  const parsed = parseFactoryYaml(yamlText.toString("utf8"));
  if (!parsed.ok) return { ok: false, code: "config-invalid" };
  const validated = validateFactoryConfig(parsed.value, registry);
  if (!validated.ok) return { ok: false, code: "config-invalid" };
  const config = validated.config;

  let entries: RawDiffEntry[];
  try {
    entries = await readRawDiff(input.bareDir, input.mergeBaseSha, input.headSha);
  } catch (e) {
    return { ok: false, code: e instanceof PathEncodingError ? "path-encoding" : "diff-failed" };
  }

  const listed = new Set(config.owners.map((o) => o.id));
  const approval: ApprovalEvidence = {
    headSha: input.headSha,
    lastPushAt: input.approval.lastPushAt,
    ownerIds: input.ownerIds.filter((id) => listed.has(id)),
    appActorIds: input.approval.appActorIds,
    currentLabels: input.approval.currentLabels,
    events: input.approval.events,
    eventsComplete: input.approval.eventsComplete,
  };
  try {
    const report = await evaluateGuardrails({
      ...guardrailInputsFor(config, registry),
      files: entries.map(({ path, previousPath, modes }) => ({ path, ...(previousPath !== undefined ? { previousPath } : {}), modes })),
      // git lists every change between two trees; there is no page limit to cut it short.
      filesComplete: true,
      diff: gitReaders(input.bareDir, entries, input.mergeBaseSha, input.headSha),
      approval,
    });
    const policy: EvalPolicy = { autonomy: config.autonomy, releaseSafe: releaseSafeFor(config, registry), reviewPerPrUsd: config.limits.reviewPerPrUsd };
    return { ok: true, report, ownerIds: [...approval.ownerIds], policy };
  } catch {
    return { ok: false, code: "engine-error" };
  }
}

/** The child's entry point: JSON in, JSON out. Never throws; a malformed input is an answer, not a crash. */
export async function guardrailsEvalMain(stdin: string, registry: GuardrailsRegistry): Promise<string> {
  let input: EvalInput;
  try {
    input = EvalInputSchema.parse(JSON.parse(stdin));
  } catch {
    return JSON.stringify({ ok: false, code: "bad-input" } satisfies EvalOutput);
  }
  return JSON.stringify(await evaluateAt(input, registry));
}
