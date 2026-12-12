import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "turso",
  schema: "./db/schema.ts",
  dbCredentials: { url: process.env.DATABASE_URL ?? "file:local.db" },
});
