// `globalhost dispatch <gate|run|observe|review-gate|review|verify-owner-merge|ship|guardrails|vm-release-publish|cloud-run-deploy|cloud-run-rollback|worker-release-deploy|worker-preview-deploy|worker-preview-delete|tests-first|tests-first-report>`: the steps of the installed workflows (P1-07, P1-12), run by
// packages/action inside a product repo's GitHub Actions job. Not meant for interactive use.
import { DeployApiError, DeployRefusal } from "@globalhost/adapter-cloudflare-workers";
import { PublishApiError, PublishRefusal } from "@globalhost/adapter-gce-vm-pull";
import {
  OwnerMergeError,
  cloudRunDeployReport,
  cloudRunDeployStep,
  cloudRunRollbackStep,
  isKnownDeployError,
  dispatchStep,
  gateStep,
  guardrailsEvalMain,
  guardrailsStep,
  observeStep,
  reviewGateStep,
  reviewStep,
  shipStep,
  testsFirstExitCode,
  testsFirstReportStep,
  testsFirstStep,
  verifyOwnerMergeStep,
  vmReleasePublishStep,
  workerPreviewDeleteStep,
  workerPreviewDeployStep,
  workerReleaseDeployStep,
  writeOutputs,
  writeReviewGateOutputs,
} from "@globalhost/dispatch";
import { createRegistry } from "@globalhost/core";
import { fileURLToPath } from "node:url";
import { ADAPTERS, PROFILES, SKILL_DIRS, defaultDeps, printable } from "./main.js";

/** This CLI's entry script, next to this file in dist/: the guardrails child runs it. */
const CLI_ENTRY = fileURLToPath(new URL("./bin.js", import.meta.url));

/**
 * `globalhost dispatch guardrails-eval`: the guardrails engine's child process (P2-03, ADR-0028). JSON on stdin, JSON
 * on stdout, no logging: the parent (`dispatch guardrails`) starts it with a heap limit and a hard kill timeout, and
 * reads anything but a valid answer as a trip.
 */
export async function guardrailsEvalCommand(stdin: AsyncIterable<Buffer | string>, out: (t: string) => void): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const c of stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  out(await guardrailsEvalMain(Buffer.concat(chunks).toString("utf8"), createRegistry(PROFILES, ADAPTERS)));
  return 0;
}

export async function dispatchCommand(argv: readonly string[], env: NodeJS.ProcessEnv, err: (t: string) => void): Promise<number> {
  const log = (line: string) => err(`${printable(line)}\n`);
  const deps = { env, registry: defaultDeps().registry, profiles: PROFILES, skillDirs: SKILL_DIRS, log };
  try {
    if (argv[1] === "gate" && argv.length === 2) {
      const out = await gateStep(deps);
      log(`gate: ${out.action}${out.reason ? ` (${out.reason})` : ""}`);
      if (!env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is not set");
      await writeOutputs(env.GITHUB_OUTPUT, out);
      return 0;
    }
    if (argv[1] === "run" && argv.length === 2) {
      const record = await dispatchStep(deps);
      if (record) log(`run ${record.runId}: ${record.status}, $${record.costUsd.toFixed(2)}`);
      // A failed agent run is reported on GitHub; the job itself only fails on harness errors.
      return 0;
    }
    if (argv[1] === "observe" && argv.length === 2) {
      const out = await observeStep({ env, registry: deps.registry, log });
      log(`observe: ${out.outcome}`);
      // Red when any part's prod build failed, was cancelled or wasn't seen in time, or succeeded but its commit
      // isn't confirmed live. "unverified" (no deploy target configured) is reported on the PR and stays green.
      return out.outcome === "failed" ? 1 : 0;
    }
    if (argv[1] === "review-gate" && argv.length === 2) {
      const out = await reviewGateStep(deps);
      log(`review-gate: ${out.action}${out.reason ? ` (${out.reason})` : ""}`);
      if (!env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is not set");
      await writeReviewGateOutputs(env.GITHUB_OUTPUT, out);
      return 0;
    }
    if (argv[1] === "review" && argv.length === 2) {
      const out = await reviewStep(deps);
      log(`review: ${out.outcome}${out.outcome === "reviewed" ? ` ${out.record.overall}, $${out.record.costUsd.toFixed(2)}` : ""}`);
      // A review that escalated or whose run failed is reported on the PR; the job only fails on harness errors.
      return 0;
    }
    if (argv[1] === "verify-owner-merge" && argv.length === 2) {
      // ADR-0022 §1: any refusal (or error) exits non-zero, so the release job stops before signing or deploying.
      await verifyOwnerMergeStep({ env, log });
      return 0;
    }
    if (argv[1] === "ship" && argv.length === 2) {
      // P2-04: refusals are posted as the merge-policy check; the job fails only on harness errors.
      const out = await shipStep({ env, log, childEntry: CLI_ENTRY });
      log(`ship: ${out.length} PR(s) handled, ${out.filter((o) => o.action === "merged").length} merged`);
      return out.some((o) => o.code === "error") ? 1 : 0;
    }
    if (argv[1] === "guardrails" && argv.length === 2) {
      // P2-03: the verdict is posted as the globalhost/guardrails check; the job fails only on harness errors.
      const out = await guardrailsStep({ env, log, childEntry: CLI_ENTRY });
      return out.outcome === "error" ? 1 : 0;
    }
    if (argv[1] === "vm-release-publish" && argv.length === 2) {
      // ADR-0022 §8: any refusal exits non-zero; nothing is uploaded after a refusal, and current.json moves last.
      const out = await vmReleasePublishStep({ env, log });
      log(`vm-release-publish: ${out.outcome} ${out.sha.slice(0, 12)} (seq ${out.seq})`);
      return 0;
    }
    if (argv[1] === "worker-release-deploy" && argv.length === 2) {
      // ADR-0035: only a deploy the Worker itself confirmed is green. A refusal changed nothing; a rollback put the
      // previous version back; "not-confirmed" had no single previous version to return to.
      const out = await workerReleaseDeployStep({ env, log });
      log(`worker-release-deploy: ${out.outcome} ${out.sha.slice(0, 12)} (version ${out.versionId})`);
      return out.outcome === "deployed" ? 0 : 1;
    }
    if (argv[1] === "worker-preview-deploy" && argv.length === 2) {
      // ADR-0035 decision 5: a pull request's build becomes the preview pr-<n> of the preview-only Worker.
      const out = await workerPreviewDeployStep({ env, log });
      // A PR that closed or moved on while this job waited gets no preview; the newer head's run uploads its own.
      log("skipped" in out ? "worker-preview-deploy: the pull request closed or moved past this commit; nothing uploaded" : `worker-preview-deploy: ${out.preview} of ${out.worker}`);
      return 0;
    }
    if (argv[1] === "worker-preview-delete" && argv.length === 2) {
      // On close. A preview that was never built, or is already gone, is not an error.
      const out = await workerPreviewDeleteStep({ env, log });
      log(`worker-preview-delete: ${out.preview} ${out.outcome}`);
      return 0;
    }
    if (argv[1] === "cloud-run-deploy" && argv.length === 2) {
      // ADR-0033: only a promotion is green. A refusal changed nothing; a rollback put the previous revision back.
      const { code, line } = cloudRunDeployReport(await cloudRunDeployStep({ env, log }));
      log(line);
      return code;
    }
    if (argv[1] === "cloud-run-rollback" && argv.length === 2) {
      // ADR-0033: after a failed or cancelled deploy job. Nothing to do, or rolled back: 0. A rollback it couldn't
      // finish throws (RollbackFailedError), which is red; the observe job reports prod's state either way.
      await cloudRunRollbackStep({ env, log });
      return 0;
    }
    if (argv[1] === "tests-first" && argv.length === 2) {
      // P2-02, ADR-0029: any finding but a pass exits 1. The current template's step is continue-on-error and its report
      // job posts the check (neutral for a finding); in an older template this job's conclusion was the check.
      const out = await testsFirstStep({ env, log, registry: deps.registry, profiles: deps.profiles });
      log(`tests-first: ${out.report.code}`);
      return testsFirstExitCode(out.report.code);
    }
    if (argv[1] === "tests-first-report" && argv.length === 2) {
      // ADR-0029 (amended 2026-12-04): posts globalhost/tests-first, success or neutral; the job fails only if it can't.
      await testsFirstReportStep({ env, log });
      return 0;
    }
    log("usage: globalhost dispatch <gate|run|observe|review-gate|review|verify-owner-merge|ship|guardrails|vm-release-publish|cloud-run-deploy|cloud-run-rollback|worker-release-deploy|worker-preview-deploy|worker-preview-delete|tests-first|tests-first-report>");
    return 2;
  } catch (e) {
    // An owner-merge refusal's message is fixed text; anything else from that step could quote a private repo's path.
    if (argv[1] === "verify-owner-merge") log(e instanceof OwnerMergeError ? e.message : `verify-owner-merge: refused on an unexpected ${(e as Error).name}`);
    // The signer's own errors are fixed text; anything else could quote a private repo's path.
    else if (argv[1] === "vm-release-publish") {
      const known = e instanceof PublishRefusal || e instanceof PublishApiError || (e instanceof Error && e.message.startsWith("vm-release-publish: "));
      log(known ? (e as Error).message : `vm-release-publish: failed on an unexpected ${(e as Error).name}`);
    }
    else if (argv[1] === "worker-release-deploy") {
      // The deploy job's own errors are fixed text and a status; anything else could quote a path or a response.
      const known = e instanceof DeployRefusal || e instanceof DeployApiError || (e instanceof Error && e.message.startsWith("worker-release-deploy: "));
      log(known ? (e as Error).message : `worker-release-deploy: failed on an unexpected ${(e as Error).name}`);
    }
    else if (argv[1] === "worker-preview-deploy" || argv[1] === "worker-preview-delete") {
      // The adapter's errors are fixed text and a status (worded for the release job); anything else could quote a path.
      const known = e instanceof DeployRefusal || e instanceof DeployApiError || (e instanceof Error && e.message.startsWith(`${argv[1]}: `));
      log(known ? (e as Error).message.replace(/^worker-release-deploy: /, `${argv[1]}: `) : `${argv[1]}: failed on an unexpected ${(e as Error).name}`);
    }
    else if (argv[1] === "cloud-run-deploy" || argv[1] === "cloud-run-rollback") {
      // Its own errors are fixed text; anything else could quote a private repo's path. A failed rollback says so loudly.
      log(isKnownDeployError(e) ? (e as Error).message : `${argv[1]}: failed on an unexpected ${(e as Error).name}`);
    }
    else log(`error: ${(e as Error).message}`);
    return 1;
  }
}
