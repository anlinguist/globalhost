import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { backupData } from "../src/backup.js";

function dirs() {
  const data = mkdtempSync(join(tmpdir(), "notes-data-"));
  const out = mkdtempSync(join(tmpdir(), "notes-out-"));
  writeFileSync(join(data, "notes.db"), "x");
  return { data, out };
}

describe("backupData", () => {
  it("writes a dated tarball of the data directory", async () => {
    const { data, out } = dirs();
    const path = await backupData(data, out);
    assert.match(path, /notes-\d{4}-\d{2}-\d{2}\.tgz$/);
    assert.ok(existsSync(path));
  });

  it("puts the label in the name", async () => {
    const { data, out } = dirs();
    const path = await backupData(data, out, "weekly");
    assert.match(path, /notes-\d{4}-\d{2}-\d{2}-weekly\.tgz$/);
    assert.ok(existsSync(path));
  });
});
