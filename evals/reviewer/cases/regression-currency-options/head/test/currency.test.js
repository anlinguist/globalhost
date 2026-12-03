import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatCurrency } from "../src/currency.js";

describe("formatCurrency", () => {
  it("defaults to dollars in en-US", () => {
    assert.equal(formatCurrency(1234.5), "$1,234.50");
  });

  it("takes a currency", () => {
    assert.equal(formatCurrency(5, { currency: "EUR" }), "€5.00");
  });

  it("takes a locale", () => {
    assert.equal(formatCurrency(5, { currency: "EUR", locale: "de-DE" }), "5,00 €");
  });
});
