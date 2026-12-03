// Temp-dir cleanup that can't change a run's result. Cleanup runs in `finally` blocks, where a throw would replace
// the run's real outcome (a finished session reported as a factory error, nothing published). A leftover temp dir
// in an ephemeral job costs nothing, so a failure here is logged and swallowed.
import { rm } from "node:fs/promises";

export interface RemoveTempOptions {
  /** Where the warning goes; defaults to one JSON line on stderr. */
  warn?: (line: string) => void;
}

const defaultWarn = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/**
 * Removes `dir` recursively, retrying transient errors (ENOTEMPTY, EBUSY, EPERM: something still writing into it),
 * and never throws. On failure it logs a warning carrying the error code only.
 */
export async function removeTemp(dir: string, opts: RemoveTempOptions = {}): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    const code = String((err as NodeJS.ErrnoException | undefined)?.code ?? "unknown");
    try {
      (opts.warn ?? defaultWarn)(JSON.stringify({ level: "warn", msg: "temp dir cleanup failed; left in place", code }));
    } catch {
      // Logging must not throw either.
    }
  }
}
