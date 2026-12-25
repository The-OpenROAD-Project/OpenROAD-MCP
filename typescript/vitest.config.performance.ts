import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    pool: "forks",
    // Vitest 5 clears mocks before each test by default; keep false so mock history persists across tests.
    clearMocks: false,
    // Allow memory_monitoring.test.ts to force GC before taking RSS/heap snapshots.
    execArgv: ["--expose-gc"],
    include: ["__tests__/performance/**/*.test.ts"],
    testTimeout: 60000,
    hookTimeout: 15000,
  },
});
