import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dedupe } from "../src/dedupe.js";

describe("dedupe", () => {
  it("keeps the first occurrence of each value", () => {
    assert.deepEqual(dedupe([3, 1, 3, 2, 1]), [3, 1, 2]);
  });
});
