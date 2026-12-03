import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pageCount, paginate } from "../src/paginate.js";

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

describe("pageCount", () => {
  it("counts pages", () => {
    assert.equal(pageCount(0, 10), 0);
    assert.equal(pageCount(20, 10), 2);
    assert.equal(pageCount(100, 25), 4);
  });

  it("rejects bad arguments", () => {
    assert.throws(() => pageCount(-1, 10), RangeError);
    assert.throws(() => pageCount(10, 0), RangeError);
  });
});
