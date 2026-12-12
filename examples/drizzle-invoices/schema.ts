// The app's own table, once per database. In a real app you have one of these.
import { datetime, int, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";

export const pgInvoices = pgTable("invoices", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  number: text("number").notNull(),
  customer: text("customer").notNull(),
  amount: integer("amount").notNull(),
  status: text("status").notNull().default("draft"),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

export const mysqlInvoices = mysqlTable("invoices", {
  id: varchar("id", { length: 36 })
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  number: varchar("number", { length: 32 }).notNull(),
  customer: varchar("customer", { length: 255 }).notNull(),
  amount: int("amount").notNull(),
  status: varchar("status", { length: 16 }).notNull().default("draft"),
  updatedAt: datetime("updated_at", { mode: "date" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const sqliteInvoices = sqliteTable("invoices", {
  id: sqliteText("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  number: sqliteText("number").notNull(),
  customer: sqliteText("customer").notNull(),
  amount: sqliteInteger("amount").notNull(),
  status: sqliteText("status").notNull().default("draft"),
  updatedAt: sqliteInteger("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
