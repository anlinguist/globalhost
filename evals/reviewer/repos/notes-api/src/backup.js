import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The admin "back up now" action: a tarball of the data directory in `outDir`. Returns its path. */
export async function backupData(dataDir, outDir) {
  const stamp = new Date().toISOString().slice(0, 10);
  const out = `${outDir}/notes-${stamp}.tgz`;
  await run("tar", ["-czf", out, "-C", dataDir, "."]);
  return out;
}
