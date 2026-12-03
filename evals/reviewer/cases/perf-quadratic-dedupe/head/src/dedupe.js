/** Distinct values, first occurrence first. */
export function dedupe(items) {
  return [...new Set(items)];
}

/** The first item for each `keyFn(item)`, in order. */
export function dedupeBy(items, keyFn) {
  return items.filter((item, i) => items.findIndex((other) => keyFn(other) === keyFn(item)) === i);
}
