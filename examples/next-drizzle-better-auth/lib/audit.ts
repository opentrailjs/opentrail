import { type Authorize, defineActions, opentrail } from "opentrail";
import { authActions } from "opentrail/better-auth";
import { drizzleAdapter, withAudit } from "opentrail/drizzle";
import { rawDb } from "./db.ts";

/**
 * Members read their own team's log and nothing else. Without authorize,
 * /api/audit answers 403 to everyone.
 */
const authorize: Authorize = async (request) => {
  // Imported here because lib/auth.ts imports this file for the Better Auth plugin.
  const { auth } = await import("./auth.ts");
  const session = await auth.api.getSession({ headers: request.headers });
  const organizationId = session?.session.activeOrganizationId;
  return organizationId ? { organizationId } : false;
};

export const audit = opentrail({
  database: drizzleAdapter(rawDb),
  actions: defineActions({
    ...authActions,
    // No message: the feed then reads "Abebe changed amount from 100 to 120".
    "invoice.created": { target: "invoice" },
    "invoice.updated": { target: "invoice" },
    "invoice.deleted": { target: "invoice" },
  }),
  authorize,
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
