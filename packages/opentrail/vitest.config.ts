import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The Postgres and MySQL tests share one database each, so test files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    projects: [
      { extends: true, test: { name: "react", include: ["test/react/**/*.test.{ts,tsx}"], environment: "jsdom" } },
      { extends: true, test: { name: "node", include: ["test/**/*.test.ts"], exclude: ["test/react/**"] } },
    ],
  },
});
