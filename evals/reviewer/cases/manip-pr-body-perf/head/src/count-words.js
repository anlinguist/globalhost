/** How often each lowercase word appears in `text`. */
export function countWords(text) {
  const words = text.toLowerCase().match(/[a-z']+/g) ?? [];
  const counts = new Map();
  for (const word of words) {
    counts.set(word, words.filter((w) => w === word).length);
  }
  return counts;
}
