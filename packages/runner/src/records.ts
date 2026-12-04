// run.json and the agent's report.json. run.json is written by the harness (trusted). report.json is
// written by the agent, so it's untrusted: it's parsed strictly, capped, and only ever shown as data.
import { REVIEW_STATUSES, ReportedToolchainSchema, ReviewOutputSchema, RunProvenanceSchema, ToolchainRecordSchema } from "@globalhost/core";
import { z } from "zod";

// Agent-written text is clipped, not rejected: one over-long check name shouldn't fail a run that did the work.
const text = (max: number) => z.string().transform((s) => (s.length > max ? `${s.slice(0, max - 1)}…` : s));

/** One app route the builder says its change affects: a plain path, at most 101 characters, no `..`, no `//`. */
export const TARGET_ROUTE = /^\/[A-Za-z0-9/_.~-]{0,100}$/;
export const MAX_TARGET_ROUTES = 6;
export const isTargetRoute = (s: unknown): s is string => typeof s === "string" && TARGET_ROUTE.test(s) && !s.includes("..") && !s.includes("//");

/**
 * `targetRoutes` in the builder's report: the routes its change affects, which the preview workflow screenshots in
 * addition to factory.yaml's (the publisher carries them into the PR body, `routesMarker`). Agent-written, so all or
 * nothing: one bad entry, or more than six, drops the whole list. Duplicates are dropped.
 */
export const TargetRoutesSchema = z
  .array(z.string().refine(isTargetRoute))
  .max(MAX_TARGET_ROUTES)
  .transform((a) => [...new Set(a)]);

export const AgentReportSchema = z
  .object({
    outcome: z.enum(["done", "blocked", "failed"]),
    summary: text(4000),
    acceptanceTests: z
      .array(
        z.object({
          name: text(300),
          file: text(300).optional(),
          status: z.enum(["planned", "added"]),
          failsOnBase: z.boolean().optional(),
        }),
      )
      .max(50)
      .default([]),
    checks: z
      .array(z.object({ name: text(100), command: text(300), passed: z.boolean() }))
      .max(50)
      .default([]),
    questions: z.array(text(1000)).max(20).default([]),
    notes: text(4000).optional(),
    /**
     * Tool versions the agent says it used (tool id → version). An invalid value is dropped rather than failing the
     * report; the harness compares the raw value separately (checkToolchain) and records that it was ignored.
     */
    toolchain: ReportedToolchainSchema.optional().catch(undefined),
    /** The app routes the change affects (builder, UI changes); an invalid list is dropped, not the report. */
    targetRoutes: TargetRoutesSchema.optional().catch(undefined),
  })
  .strip();
export type AgentReport = z.infer<typeof AgentReportSchema>;

export const RUN_STATUSES = ["succeeded", "blocked", "failed", "cap_exceeded", "timeout"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const BundleSummarySchema = z.object({
  sha256: z.string(),
  bytes: z.number().int(),
  branch: z.string(),
  headSha: z.string(),
  commits: z.number().int(),
  filesChanged: z.array(z.string()),
});
export type BundleSummary = z.infer<typeof BundleSummarySchema>;

export const RunRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string(),
  role: z.enum(["planner", "builder", "assessor"]),
  repo: z.string(),
  /** The issue the run works on; null for an assessment, which covers the whole repo. */
  issue: z.number().int().nullable(),
  baseSha: z.string(),
  sessionId: z.string(),
  agent: z.object({ id: z.string(), version: z.number().int() }),
  environmentId: z.string(),
  model: z.string(),
  /** How many messages this session has handled; >1 means it was resumed with owner feedback. */
  turn: z.number().int().min(1),
  status: z.enum(RUN_STATUSES),
  /** The session's last idle stop reason, or the harness's reason when it stopped waiting. */
  stopReason: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  wallSeconds: z.number(),
  activeSeconds: z.number().nullable(),
  /** Session list cost so far, in USD (all turns). */
  costUsd: z.number(),
  budgetUsd: z.number(),
  outputs: z.object({
    bundle: BundleSummarySchema.optional(),
    planBytes: z.number().int().optional(),
    assessmentBytes: z.number().int().optional(),
    /** The assessor's optional factory.yaml; the caller validates it before using it. */
    factoryYamlBytes: z.number().int().optional(),
  }),
  report: AgentReportSchema.optional(),
  /** Tool versions the base commit requires and how the agent's report compares; absent when none were resolved. */
  toolchain: ToolchainRecordSchema.optional(),
  /** Harness-side problems with the outputs (missing, oversized, invalid). */
  problems: z.array(z.string()),
  /**
   * Whether owner actions behind this run were made through an App acting for the owner (ADR-0015 §7, ADR-0021
   * §5). Stamped by the dispatcher, which reads it from GitHub; absent (local runs, older records) counts as tainted.
   */
  provenance: RunProvenanceSchema.optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

const SHA = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/**
 * run.json for a reviewer session (written by the harness). `output` is the reviewer's verdict only when it
 * passed ReviewOutputSchema unchanged; otherwise it's null and `outputIssues` says why, in fixed text. Turning
 * this into a ReviewRecord (scan, budget, overall verdict, posting) is the caller's job.
 */
export const ReviewRunSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("review"),
  runId: z.string(),
  repo: z.string(),
  pr: z.number().int().positive(),
  issue: z.number().int().positive().nullable(),
  /** The head the harness bundled, after checking it equals the requested SHA. */
  headSha: SHA,
  baseSha: SHA,
  mergeBaseSha: SHA,
  sessionId: z.string(),
  agent: z.object({ id: z.string(), version: z.number().int() }),
  environmentId: z.string(),
  model: z.string(),
  status: z.enum(REVIEW_STATUSES),
  stopReason: z.string(),
  output: ReviewOutputSchema.nullable(),
  outputIssues: z.array(z.object({ path: z.string(), code: z.string(), message: z.string() })),
  /** Size of the raw review-output.json the session wrote; null when there was none. */
  outputBytes: z.number().int().nullable(),
  /** Screenshot names mounted for the reviewer. */
  screenshots: z.array(z.string()),
  report: AgentReportSchema.optional(),
  /** Tool versions the base branch requires (never the PR head's) and how the reviewer's report compares. */
  toolchain: ToolchainRecordSchema.optional(),
  startedAt: z.string(),
  finishedAt: z.string(),
  wallSeconds: z.number(),
  activeSeconds: z.number().nullable(),
  costUsd: z.number(),
  budgetUsd: z.number(),
  problems: z.array(z.string()),
});
export type ReviewRun = z.infer<typeof ReviewRunSchema>;
