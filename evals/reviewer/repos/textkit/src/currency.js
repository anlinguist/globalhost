/** `amount` as money, e.g. formatCurrency(5, "EUR") → "€5.00". */
export function formatCurrency(amount, currency = "USD") {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
}
