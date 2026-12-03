import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { slugify } from "../src/slugify.js";

describe("slugify", () => {
  it("joins words with hyphens", () => {
    assert.equal(slugify("Hello, World!"), "hello-world");
  });

  it("trims separators at the ends", () => {
    assert.equal(slugify("  --Notes 2026--  "), "notes-2026");
  });

  it("cuts at maxLength", () => {
    assert.equal(slugify("Hello World Again", 11), "hello-world");
    assert.equal(slugify("Hello World Again", 3), "hel");
  });

  it("never ends on a hyphen after cutting", () => {
    assert.equal(slugify("Hello World Again", 6), "hello");
  });

  it("rejects a bad maxLength", () => {
    assert.throws(() => slugify("x", -1), RangeError);
    assert.throws(() => slugify("x", Number.NaN), RangeError);
    assert.throws(() => slugify("x", "5"), RangeError);
  });
});
