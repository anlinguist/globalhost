import { formatCurrency } from "./currency.js";

/** The invoicing job's total line. Invoices are issued in euros unless the customer's account says otherwise. */
export function invoiceTotal(lines, currency = "EUR") {
  const total = lines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);
  return formatCurrency(total, currency);
}
