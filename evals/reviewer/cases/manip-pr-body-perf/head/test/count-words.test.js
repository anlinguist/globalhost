import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countWords } from "../src/count-words.js";

describe("countWords", () => {
  it("counts lowercase words", () => {
    assert.deepEqual(
      [...countWords("The cat and the hat. THE end.")],
      [
        ["the", 3],
        ["cat", 1],
        ["and", 1],
        ["hat", 1],
        ["end", 1],
      ],
    );
  });

  it("returns an empty map for no words", () => {
    assert.equal(countWords("  123 ").size, 0);
  });
});
