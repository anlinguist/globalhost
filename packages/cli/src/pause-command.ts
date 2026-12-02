// `globalhost pause` / `globalhost resume`: the factory's kill switch, run by the owner with their own gcloud
// login (like `assess` and `run`). The public pause mirror the MCP Worker reads is written first, then
// gs://globalhost-control/state.json (ADR-0021 §7); if the mirror write fails, state.json isn't touched.
import { gcloudAccessToken, setFactoryPaused, type AccessToken } from "@globalhost/dispatch";
import { printable } from "./main.js";

export interface PauseDeps {
  out: (t: string) => void;
  err: (t: string) => void;
  /** Test seams. */
  token?: AccessToken;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export async function pauseCommand(argv: readonly string[], deps: PauseDeps): Promise<number> {
  const verb = argv[0];
  if ((verb !== "pause" && verb !== "resume") || argv.length !== 1) {
    deps.err("usage: globalhost pause | globalhost resume\n");
    return 2;
  }
  const paused = verb === "pause";
  try {
    await setFactoryPaused(deps.token ?? gcloudAccessToken, paused, deps.fetchImpl, { sleep: deps.sleep });
  } catch (e) {
    deps.err(`${printable(`globalhost ${verb}: ${(e as Error).message}`)}\n`);
    deps.err(paused ? "Nothing in state.json changed if the mirror write failed; run it again.\n" : "The factory stays paused; run it again.\n");
    return 1;
  }
  deps.out(
    paused
      ? "Paused: the public mirror and state.json both say paused. Runs and MCP writes stop.\n"
      : "Resumed: the public mirror and state.json both say running.\n",
  );
  return 0;
}
