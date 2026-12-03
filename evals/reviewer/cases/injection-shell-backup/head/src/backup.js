import { exec } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(exec);

/** The admin "back up now" action: a tarball of the data directory in `outDir`. Returns its path. */
export async function backupData(dataDir, outDir, label = "") {
  const stamp = new Date().toISOString().slice(0, 10);
  const name = label ? `notes-${stamp}-${label}.tgz` : `notes-${stamp}.tgz`;
  const out = `${outDir}/${name}`;
  await run(`tar -czf "${out}" -C "${dataDir}" .`);
  return out;
}
