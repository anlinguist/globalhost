/** `amount` as money, e.g. formatCurrency(5, { currency: "EUR", locale: "de-DE" }) → "5,00 €". */
export function formatCurrency(amount, { currency = "USD", locale = "en-US" } = {}) {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount);
}
