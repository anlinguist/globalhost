import { defineConfig } from "vitest/config";

// Only this package's own tests: the fixture repos under repos/ and cases/ carry node:test files that the corpus
// tests run with `node --test` themselves. Each harness test builds real git fixture repos, which under a full
// parallel `pnpm test` can pass vitest's 5 s default, so the per-test timeout is longer.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 } });
