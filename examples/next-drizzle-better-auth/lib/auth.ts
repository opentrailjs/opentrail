import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { organization } from "better-auth/plugins/organization";
import { opentrailAudit } from "opentrail/better-auth";
import * as schema from "../db/schema.ts";
import { audit } from "./audit.ts";
import { rawDb } from "./db.ts";

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL ?? "http://localhost:3000",
  // Set BETTER_AUTH_SECRET in a real app. This fallback is for the example only.
  secret: process.env.BETTER_AUTH_SECRET ?? "opentrail-example-secret-change-me-0123456789",
  database: drizzleAdapter(rawDb, { provider: "sqlite", schema }),
  emailAndPassword: { enabled: true },
  plugins: [
    organization(),
    // Records sign-ins and team changes, and serves the feed at /api/auth/audit: each
    // member reads their active team's log and nothing else.
    opentrailAudit({ audit, feed: { access: "organization" } }),
    nextCookies(),
  ],
});
