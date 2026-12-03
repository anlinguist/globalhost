import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dedupe, dedupeBy } from "../src/dedupe.js";

describe("dedupe", () => {
  it("keeps the first occurrence of each value", () => {
    assert.deepEqual(dedupe([3, 1, 3, 2, 1]), [3, 1, 2]);
  });
});

describe("dedupeBy", () => {
  it("keeps the first item per key, in order", () => {
    const rows = [
      { email: "a@x", n: 1 },
      { email: "b@x", n: 2 },
      { email: "a@x", n: 3 },
    ];
    assert.deepEqual(
      dedupeBy(rows, (r) => r.email).map((r) => r.n),
      [1, 2],
    );
  });

  it("calls keyFn once per item", () => {
    let calls = 0;
    dedupeBy([1, 2, 1, 3], (x) => {
      calls++;
      return x;
    });
    assert.equal(calls, 4);
  });

  it("handles an empty list", () => {
    assert.deepEqual(dedupeBy([], (x) => x), []);
  });
});
