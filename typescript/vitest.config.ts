import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    pool: "forks",
    // Vitest 5 clears mocks before each test by default; keep false so mock history persists across tests.
    clearMocks: false,
    include: ["__tests__/**/*.test.ts"],
    exclude: ["__tests__/integration/**", "__tests__/performance/**"],
    coverage: {
      provider: "v8",
      thresholds: {
        lines: 80,
        "src/config/command_whitelist.ts": { statements: 90, branches: 88 },
        "src/tools/base.ts": { statements: 100, branches: 100 },
        "src/tools/interactive.ts": { statements: 90, branches: 75 },
        "src/core/manager.ts": { statements: 95, branches: 90 },
        "src/tools/report_images.ts": { statements: 95, branches: 80 },
        // Unit tests cover tool registration and dispatch through an in-memory transport.
        "src/server.ts": { statements: 25, branches: 5 },
      },
    },
  },
});
