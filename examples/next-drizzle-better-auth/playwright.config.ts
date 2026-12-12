import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const port = 3100;
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // Runs the production build (`pnpm build` first) on a fresh database.
  webServer: {
    command: "pnpm run start --port 3100",
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      DATABASE_URL: `file:${join(tmpdir(), `opentrail-e2e-${Date.now()}.db`)}`,
      BETTER_AUTH_URL: baseURL,
      BETTER_AUTH_SECRET: "opentrail-e2e-secret-not-for-production-0123456789",
    },
  },
});
