// `globalhost pause` / `globalhost resume`: the factory's kill switch, run by the owner with their own gcloud
// login (like `assess` and `run`). The public pause mirror the MCP Worker reads is written first, then
// gs://globalhost-control/state.json (ADR-0021 §7); if the mirror write fails, state.json isn't touched.
// `globalhost kill` (ADR-0032) pauses the same way, then interrupts every running factory session it can see. Jobs
// already stop their own sessions within about 30 s of a pause; kill also reaches a session whose job died.
import { gcloudAccessToken, setFactoryPaused, type AccessToken } from "@globalhost/dispatch";
import {
  SESSION_METADATA,
  anthropicClient,
  federationIdsFromEnv,
  googleImpersonatedIdentity,
  sdkSessionKillApi,
  type SessionKillApi,
} from "@globalhost/runner";
import { printable } from "./main.js";

export interface PauseDeps {
  out: (t: string) => void;
  err: (t: string) => void;
  /** For kill: GLOBALHOST_LOCAL_SA and the ANTHROPIC_* federation IDs of local runs. */
  env?: NodeJS.ProcessEnv;
  /** Test seams. */
  token?: AccessToken;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Default: from env (sessionKillFromEnv); null: not configured. */
  sessions?: SessionKillApi | null;
}

/** Sessions kill looks at. More than this and it says so; run it again. */
export const MAX_KILL_LISTED = 500;

/**
 * The Managed Agents client of local runs (`globalhost run`): the owner's gcloud login mints an identity token for
 * sa:globalhost-local, which the local federation rule exchanges (ADR-0014). Same workspace as the factory's
 * sessions, and no new permission: an identity that may drive sessions may interrupt them. Null when not configured.
 */
export function sessionKillFromEnv(env: NodeJS.ProcessEnv): SessionKillApi | null {
  const sa = env.GLOBALHOST_LOCAL_SA;
  if (!sa) return null;
  try {
    return sdkSessionKillApi(anthropicClient(federationIdsFromEnv(env), googleImpersonatedIdentity(sa)));
  } catch {
    return null;
  }
}

export async function pauseCommand(argv: readonly string[], deps: PauseDeps): Promise<number> {
  const verb = argv[0];
  if ((verb !== "pause" && verb !== "resume" && verb !== "kill") || argv.length !== 1) {
    deps.err("usage: globalhost pause | globalhost resume | globalhost kill\n");
    return 2;
  }
  const paused = verb !== "resume";
  try {
    await setFactoryPaused(deps.token ?? gcloudAccessToken, paused, deps.fetchImpl, { sleep: deps.sleep });
  } catch (e) {
    deps.err(`${printable(`globalhost ${verb}: ${(e as Error).message}`)}\n`);
    deps.err(paused ? "Nothing in state.json changed if the mirror write failed; run it again.\n" : "The factory stays paused; run it again.\n");
    return 1;
  }
  if (verb === "resume") {
    deps.out("Resumed: the public mirror and state.json both say running.\n");
    return 0;
  }
  deps.out("Paused: the public mirror and state.json both say paused. New runs and MCP writes stop, and running jobs interrupt their own sessions within about 30 s.\n");
  if (verb === "pause") return 0;
  return interruptSessions(deps);
}

/** kill's second half: interrupt every factory session that's still running. The factory stays paused regardless. */
async function interruptSessions(deps: PauseDeps): Promise<number> {
  const api = deps.sessions === undefined ? sessionKillFromEnv(deps.env ?? {}) : deps.sessions;
  if (!api) {
    deps.out(
      "Sessions weren't interrupted from here: set GLOBALHOST_LOCAL_SA and the ANTHROPIC_* variables of local runs (as for `globalhost run`). " +
        "A session whose job died runs on until its own budget or timeout.\n",
    );
    return 0;
  }
  let listed;
  try {
    listed = await api.list(MAX_KILL_LISTED);
  } catch (e) {
    deps.err(`${printable(`globalhost kill: ${(e as Error).message}`)}\n`);
    deps.err("The factory is paused; sessions weren't interrupted. Run `globalhost kill` again.\n");
    return 1;
  }
  // Only the factory's own sessions (the runner stamps globalhost_repo on every one), and only those still working.
  const running = listed.sessions.filter((s) => s.metadata[SESSION_METADATA.repo] && (s.status === "running" || s.status === "rescheduling"));
  let interrupted = 0;
  let failed = 0;
  for (const s of running) {
    try {
      await api.interrupt(s.id);
      interrupted++;
    } catch {
      failed++;
    }
  }
  deps.out(`Interrupted ${interrupted} running factory session(s)${failed ? `; ${failed} couldn't be (run it again)` : ""}.\n`);
  if (listed.truncated) deps.out(`More than ${MAX_KILL_LISTED} sessions are listed; only those were looked at. Run it again.\n`);
  if (listed.malformed > 0) deps.out(`${listed.malformed} session(s) couldn't be read, so they weren't judged.\n`);
  return failed > 0 || listed.truncated || listed.malformed > 0 ? 1 : 0;
}
