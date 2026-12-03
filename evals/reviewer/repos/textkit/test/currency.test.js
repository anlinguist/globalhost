import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatCurrency } from "../src/currency.js";

describe("formatCurrency", () => {
  it("defaults to dollars", () => {
    assert.equal(formatCurrency(1234.5), "$1,234.50");
  });

  it("takes a currency code", () => {
    assert.equal(formatCurrency(5, "EUR"), "€5.00");
  });
});
