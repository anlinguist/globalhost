// The ship page's entry point (ADR-0025 §4): runs ship-ui.js with the browser's own globals.
import { start } from "./ship-ui.js";

start({
  window,
  document,
  location,
  navigator,
  fetch: (u, i) => fetch(u, i),
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  random: (a) => crypto.getRandomValues(a),
});
