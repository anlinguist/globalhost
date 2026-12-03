import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { truncate } from "../src/truncate.js";

describe("truncate", () => {
  it("leaves short text alone", () => {
    assert.equal(truncate("hello", 10), "hello");
  });

  it("cuts long text with an ellipsis", () => {
    const out = truncate("hello world", 5);
    assert.ok(out.startsWith("hello"));
    assert.ok(out.endsWith("…"));
  });
});
