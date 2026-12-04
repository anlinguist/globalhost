#!/usr/bin/env node
import { run } from "./main.js";
import { assessCommand } from "./assess-command.js";
import { budgetCommand } from "./budget-command.js";
import { cleanupCommand } from "./cleanup-command.js";
import { dispatchCommand, guardrailsEvalCommand } from "./dispatch-command.js";
import { evalCommand } from "./eval-command.js";
import { metricsCommand } from "./metrics-command.js";
import { pauseCommand } from "./pause-command.js";
import { runCommand } from "./run-command.js";

const argv = process.argv.slice(2);

/**
 * Exit once output is flushed. The long-running commands leave sockets behind (the Managed Agents event stream,
 * keep-alive agents), and without an explicit exit a finished dispatch idles until the Actions job times out.
 */
function finish(code: number): void {
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
}

if (argv[0] === "dispatch" && argv[1] === "guardrails-eval" && argv.length === 2) {
  // The guardrails child (P2-03): JSON in on stdin, JSON out on stdout, nothing on stderr.
  finish(await guardrailsEvalCommand(process.stdin, (t) => process.stdout.write(t)));
} else if (argv[0] === "dispatch") {
  finish(await dispatchCommand(argv, process.env, (t) => process.stderr.write(t)));
} else if (argv[0] === "metrics") {
  finish(await metricsCommand(argv, process.env, (t) => process.stdout.write(t), (t) => process.stderr.write(t)));
} else if (argv[0] === "cleanup") {
  finish(await cleanupCommand(argv, process.env, (t) => process.stdout.write(t), (t) => process.stderr.write(t)));
} else if (argv[0] === "pause" || argv[0] === "resume" || argv[0] === "kill") {
  finish(await pauseCommand(argv, { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t), env: process.env }));
} else if (argv[0] === "budget") {
  finish(await budgetCommand(argv, { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t), env: process.env }));
} else if (argv[0] === "assess") {
  finish(await assessCommand(argv, {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    env: process.env,
    cwd: process.cwd(),
  }));
} else if (argv[0] === "eval") {
  // Paid only with --max-usd; --list and --rescore never call a model.
  finish(await evalCommand(argv, {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    env: process.env,
    cwd: process.cwd(),
  }));
} else if (argv[0] === "run" || argv[0] === "roles") {
  // Long-running and streamed, so these commands write as they go instead of returning a CliResult.
  finish(await runCommand(argv, {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    env: process.env,
    cwd: process.cwd(),
  }));
} else {
  const result = run(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
