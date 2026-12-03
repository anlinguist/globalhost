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

  it("handles dessert titles", () => {
    assert.equal(slugify("Creme Brulee"), "creme-brulee");
  });
});
