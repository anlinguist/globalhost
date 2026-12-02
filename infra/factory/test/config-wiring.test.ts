// The Pulumi program (src/index.ts) builds the factory config key by key. A schema field it never reads is silently
// ignored: mergeRepos was, so listing a repo there changed nothing live. Every field must be read, or be listed here
// as deliberately defaults-only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryConfigSchema } from "../src/config.js";

/** Fields that come from the gcp: namespace, or that keep their schema default on purpose. */
const NOT_FROM_STACK_CONFIG = new Set(["project", "region", "wifPoolId", "wifPoolDisplayName", "budgetThresholds"]);

describe("Pulumi program config wiring", () => {
  it("reads every factory config field from the stack config", () => {
    const program = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
    const fields = Object.keys(FactoryConfigSchema.shape);
    expect(fields).toContain("mergeRepos");
    const unread = fields.filter((f) => !NOT_FROM_STACK_CONFIG.has(f) && !program.includes(`("${f}")`));
    expect(unread).toEqual([]);
  });
});
