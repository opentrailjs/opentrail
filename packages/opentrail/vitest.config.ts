import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url));

export default defineConfig({
  // The registry components import the package by name, as an app does: test them against src.
  resolve: {
    alias: {
      "opentrail/client": src("client/index.ts"),
      "opentrail/better-auth/client": src("better-auth/client.ts"),
      "opentrail/react": src("react/index.ts"),
      "opentrail/explorer": src("explorer/index.ts"),
    },
  },
  test: {
    // The Postgres and MySQL tests share one database each, so test files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    setupFiles: ["test/setup.ts"],
    projects: [
      { extends: true, test: { name: "react", include: ["test/react/**/*.test.{ts,tsx}"], environment: "jsdom" } },
      { extends: true, test: { name: "node", include: ["test/**/*.test.ts"], exclude: ["test/react/**"] } },
    ],
  },
});
