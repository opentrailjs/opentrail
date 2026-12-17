import { defineActions, opentrail } from "opentrail";
import { authActions } from "opentrail/better-auth";
import { drizzleAdapter, withAudit } from "opentrail/drizzle";
import { rawDb } from "./db.ts";

// Who reads the feed is decided in lib/auth.ts, where Better Auth serves it with the session.
export const audit = opentrail({
  database: drizzleAdapter(rawDb),
  actions: defineActions({
    ...authActions,
    // No message: the feed then reads "Abebe changed amount from 100 to 120".
    "invoice.created": { target: "invoice" },
    "invoice.updated": { target: "invoice" },
    "invoice.deleted": { target: "invoice" },
  }),
});

/**
 * The database the app writes invoices through. Inserts, updates and deletes
 * on `invoices` are recorded with their before and after values.
 */
export const db = withAudit(rawDb, audit, {
  tables: {
    invoices: { ignore: ["id", "organizationId", "createdAt", "updatedAt"], name: (row) => String(row.number) },
  },
});
