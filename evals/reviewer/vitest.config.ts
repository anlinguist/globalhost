import { defineConfig } from "vitest/config";

// Only this package's own tests: the fixture repos under repos/ and cases/ carry node:test files that the corpus
// tests run with `node --test` themselves.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
