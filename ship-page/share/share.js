// The share page's entry point (ADR-0026 §3): runs share-ui.js with the browser's own globals.
import { start } from "./share-ui.js";

start({
  window,
  document,
  location,
  navigator,
  fetch: (u, i) => fetch(u, i),
  now: () => Date.now(),
});
