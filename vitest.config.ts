import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Database tests share one schema, so run test files one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
