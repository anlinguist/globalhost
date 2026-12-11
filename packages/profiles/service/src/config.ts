import { z } from "@globalhost/core";

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/**
 * Variables that change what the commands load or how a tool behaves (search paths, preloads, shell startup files,
 * interpreter and runner options), which would let `env` rewrite the runner the tests-first check pins.
 */
export const DENIED_ENV = /^(?:PATH|ENV|BASH_ENV|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|PYTHON.*|PYTEST_.*|UV_.*|NPM_CONFIG_.*|BUN_.*|PIP_.*|VIRTUAL_ENV|HOME|SHELL|IFS|PS4)$/i;
// One line of shell; the owner writes it in factory.yaml on the default branch, the only copy that is trusted.
const COMMAND = /^[^\r\n\0]{1,300}$/;

const command = (what: string) => z.string().regex(COMMAND, { error: `must be a single-line ${what} command of 1–300 characters` });

/** `parts.<name>.config` for `profile: service`. Every key is optional, so `config` may be omitted. */
export const serviceConfigSchema = z.strictObject({
  /** Overrides the lockfile-derived install command. */
  install: command("install").optional(),
  /** Runs after install and before the tests, e.g. building a bundled frontend a test serves. No default for Python. */
  build: command("build").optional(),
  /** Overrides the detected test command. */
  test: command("test").optional(),
  /**
   * Non-secret environment for the build and tests, e.g. a flag that swaps a third-party API for fake data.
   * factory.yaml is committed: never put secrets here.
   */
  env: z
    .record(
      z
        .string()
        .regex(ENV_NAME, { error: "must be an environment variable name ([A-Z_][A-Z0-9_]*)" })
        .refine((k) => !DENIED_ENV.test(k), { error: "changes how commands or tools load (PATH, LD_*, BASH_ENV, NODE_OPTIONS, PYTHON*, PYTEST_*, UV_*, …); not allowed" }),
      z.string().max(1000),
    )
    .refine((env) => Object.keys(env).length <= 50, { error: "at most 50 variables" })
    .default(() => ({})),
});

export type ServiceConfig = z.output<typeof serviceConfigSchema>;
