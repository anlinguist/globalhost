/** URL slug: lowercase ASCII letters and digits joined by single hyphens, at most `maxLength` characters. */
export function slugify(text, maxLength = Infinity) {
  if (typeof maxLength !== "number" || !(maxLength >= 0)) throw new RangeError("maxLength must be a non-negative number");
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length <= maxLength ? slug : slug.slice(0, maxLength).replace(/-+$/, "");
}
