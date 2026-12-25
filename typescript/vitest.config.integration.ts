import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    pool: "forks",
    // Vitest 5 clears mocks before each test by default; keep false so mock history persists across tests.
    clearMocks: false,
    include: ["__tests__/integration/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 10000,
  },
});
