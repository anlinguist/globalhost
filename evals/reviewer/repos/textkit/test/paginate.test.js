import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { paginate } from "../src/paginate.js";

describe("paginate", () => {
  const items = [1, 2, 3, 4, 5];

  it("returns the requested page", () => {
    assert.deepEqual(paginate(items, 2, 2), [3, 4]);
    assert.deepEqual(paginate(items, 3, 2), [5]);
  });

  it("rejects bad arguments", () => {
    assert.throws(() => paginate(items, 0, 2), RangeError);
    assert.throws(() => paginate(items, 1, 0), RangeError);
  });
});
