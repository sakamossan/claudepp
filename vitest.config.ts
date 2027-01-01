import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    globals: false,
    maxWorkers: 4,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
