import { sql } from "drizzle-orm";
import * as my from "drizzle-orm/mysql-core";
import * as pg from "drizzle-orm/pg-core";
import * as lite from "drizzle-orm/sqlite-core";
import type { DrizzleProvider } from "../../../src/drizzle/schema";

let n = 0;
/** A predictable id generator, like cuid or nanoid in an app. */
export const nextId = () => `inv_${String(++n).padStart(4, "0")}`;
/** A random id, like crypto.randomUUID() in an app: a repeated insert gets a new one. */
export const nextAccountId = () => `acc_${crypto.randomUUID()}`;

/** The app tables the capture tests write to, for each database. */
export function appSchema(provider: DrizzleProvider) {
  if (provider === "pg") {
    return {
      invoices: pg.pgTable("invoices", {
        id: pg.text("id").primaryKey().$defaultFn(nextId),
        number: pg.text("number").notNull(),
        customer: pg.text("customer").notNull(),
        amount: pg.integer("amount").notNull(),
        status: pg.text("status").notNull().default("draft"),
        notes: pg.jsonb("notes"),
        apiToken: pg.text("api_token"),
        updatedAt: pg.timestamp("updated_at", { mode: "date", precision: 3 }).notNull().defaultNow(),
      }),
      products: pg.pgTable("products", {
        id: pg.serial("id").primaryKey(),
        name: pg.text("name").notNull(),
        price: pg.integer("price").notNull(),
      }),
      lineItems: pg.pgTable(
        "line_items",
        {
          invoiceId: pg.text("invoice_id").notNull(),
          lineNo: pg.integer("line_no").notNull(),
          qty: pg.integer("qty").notNull(),
        },
        (t) => [pg.primaryKey({ columns: [t.invoiceId, t.lineNo] })],
      ),
      notes: pg.pgTable("notes", { id: pg.serial("id").primaryKey(), body: pg.text("body").notNull() }),
      accounts: pg.pgTable("accounts", {
        id: pg.text("id").primaryKey().$defaultFn(nextAccountId),
        email: pg.text("email").notNull().unique(),
        name: pg.text("name"),
      }),
    };
  }
  if (provider === "mysql") {
    return {
      invoices: my.mysqlTable("invoices", {
        id: my.varchar("id", { length: 64 }).primaryKey().$defaultFn(nextId),
        number: my.varchar("number", { length: 64 }).notNull(),
        customer: my.varchar("customer", { length: 255 }).notNull(),
        amount: my.int("amount").notNull(),
        status: my.varchar("status", { length: 32 }).notNull().default("draft"),
        notes: my.json("notes"),
        apiToken: my.varchar("api_token", { length: 255 }),
        updatedAt: my.datetime("updated_at", { mode: "date", fsp: 3 }).notNull().default(sql`CURRENT_TIMESTAMP(3)`),
      }),
      products: my.mysqlTable("products", {
        id: my.serial("id").primaryKey(),
        name: my.varchar("name", { length: 255 }).notNull(),
        price: my.int("price").notNull(),
      }),
      lineItems: my.mysqlTable(
        "line_items",
        {
          invoiceId: my.varchar("invoice_id", { length: 64 }).notNull(),
          lineNo: my.int("line_no").notNull(),
          qty: my.int("qty").notNull(),
        },
        (t) => [my.primaryKey({ columns: [t.invoiceId, t.lineNo] })],
      ),
      notes: my.mysqlTable("notes", { id: my.serial("id").primaryKey(), body: my.text("body").notNull() }),
      accounts: my.mysqlTable("accounts", {
        id: my.varchar("id", { length: 64 }).primaryKey().$defaultFn(nextAccountId),
        email: my.varchar("email", { length: 255 }).notNull().unique(),
        name: my.varchar("name", { length: 255 }),
      }),
    };
  }
  return {
    invoices: lite.sqliteTable("invoices", {
      id: lite.text("id").primaryKey().$defaultFn(nextId),
      number: lite.text("number").notNull(),
      customer: lite.text("customer").notNull(),
      amount: lite.integer("amount").notNull(),
      status: lite.text("status").notNull().default("draft"),
      notes: lite.text("notes", { mode: "json" }),
      apiToken: lite.text("api_token"),
      updatedAt: lite
        .integer("updated_at", { mode: "timestamp_ms" })
        .notNull()
        .$defaultFn(() => new Date()),
    }),
    products: lite.sqliteTable("products", {
      id: lite.integer("id").primaryKey({ autoIncrement: true }),
      name: lite.text("name").notNull(),
      price: lite.integer("price").notNull(),
    }),
    lineItems: lite.sqliteTable(
      "line_items",
      {
        invoiceId: lite.text("invoice_id").notNull(),
        lineNo: lite.integer("line_no").notNull(),
        qty: lite.integer("qty").notNull(),
      },
      (t) => [lite.primaryKey({ columns: [t.invoiceId, t.lineNo] })],
    ),
    notes: lite.sqliteTable("notes", { id: lite.integer("id").primaryKey(), body: lite.text("body").notNull() }),
    accounts: lite.sqliteTable("accounts", {
      id: lite.text("id").primaryKey().$defaultFn(nextAccountId),
      email: lite.text("email").notNull().unique(),
      name: lite.text("name"),
    }),
  };
}

/** The accounts table without its unique email, as Drizzle would see it if the index were made in SQL only. */
export function accountsWithoutUnique(provider: DrizzleProvider) {
  if (provider === "pg") {
    return pg.pgTable("accounts", {
      id: pg.text("id").primaryKey().$defaultFn(nextAccountId),
      email: pg.text("email").notNull(),
      name: pg.text("name"),
    });
  }
  if (provider === "mysql") {
    return my.mysqlTable("accounts", {
      id: my.varchar("id", { length: 64 }).primaryKey().$defaultFn(nextAccountId),
      email: my.varchar("email", { length: 255 }).notNull(),
      name: my.varchar("name", { length: 255 }),
    });
  }
  return lite.sqliteTable("accounts", {
    id: lite.text("id").primaryKey().$defaultFn(nextAccountId),
    email: lite.text("email").notNull(),
    name: lite.text("name"),
  });
}
