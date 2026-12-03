import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { gate } from "@globalhost/core";
import { NO_FACTORY_FOOTER } from "../src/util.js";

// Every comment the server posts as the owner must be ignored by the dispatcher's trust gate, or it steers the builder
// (a share's audit comment did, on numu-know #58).
describe("comments the server posts don't steer the builder", () => {
  it("the trust gate ignores an owner's comment carrying the footer on a factory PR", () => {
    const pullRequest = { number: 58, headRef: "factory/issue-57", headRepoIsBase: true };
    const body = "globalhost: the owner shared this PR's preview with one guest." + NO_FACTORY_FOOTER;
    expect(gate({ kind: "comment", senderId: 1, senderType: "User", pullRequest, body }, [1]).action).toBe("ignore");
    // Control: the same text without the footer would steer the builder.
    expect(gate({ kind: "comment", senderId: 1, senderType: "User", pullRequest, body: "globalhost: the owner shared." }, [1]).action).not.toBe("ignore");
  });

  it("every POST to an issue's comments in share.ts and ship.ts appends it", () => {
    for (const f of ["share.ts", "ship.ts"]) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
      const posts = src.split("/comments`").length - 1;
      const footers = src.split("NO_FACTORY_FOOTER").length - 2; // minus the import
      expect(posts).toBeGreaterThan(0);
      expect(footers).toBeGreaterThanOrEqual(posts);
    }
  });
});
