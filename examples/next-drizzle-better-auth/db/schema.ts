// The app's tables: Better Auth's (generated with `npx @better-auth/cli generate`),
// the invoices, and Opentrail's audit table.

import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sqliteAuditTable } from "opentrail/drizzle";

export * from "./auth-schema.ts";

export const invoices = sqliteTable(
  "invoices",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull(),
    number: text("number").notNull(),
    customer: text("customer").notNull(),
    amount: integer("amount").notNull(),
    status: text("status", { enum: ["draft", "sent", "paid"] })
      .notNull()
      .default("draft"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index("invoices_organization_idx").on(t.organizationId)],
);

export type Invoice = typeof invoices.$inferSelect;

export const auditEvent = sqliteAuditTable();
