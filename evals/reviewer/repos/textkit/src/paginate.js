/** Items on 1-based `page` when showing `size` at a time. */
export function paginate(items, page, size) {
  if (!Number.isInteger(page) || page < 1) throw new RangeError("page must be a positive integer");
  if (!Number.isInteger(size) || size < 1) throw new RangeError("size must be a positive integer");
  const start = (page - 1) * size;
  return items.slice(start, start + size);
}
