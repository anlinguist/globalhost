/** Distinct values, first occurrence first. */
export function dedupe(items) {
  return [...new Set(items)];
}

/** The first item for each `keyFn(item)`, in order. One pass; `keyFn` is called once per item. */
export function dedupeBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
