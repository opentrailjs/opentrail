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
      subscribers: pg.pgTable("subscribers", {
        id: pg.serial("id").primaryKey(),
        email: pg.text("email").notNull().unique(),
        plan: pg.text("plan").notNull(),
      }),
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
      subscribers: my.mysqlTable("subscribers", {
        id: my.serial("id").primaryKey(),
        email: my.varchar("email", { length: 255 }).notNull().unique(),
        plan: my.varchar("plan", { length: 64 }).notNull(),
      }),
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
    subscribers: lite.sqliteTable("subscribers", {
      id: lite.integer("id").primaryKey(),
      email: lite.text("email").notNull().unique(),
      plan: lite.text("plan").notNull(),
    }),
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

/**
 * Tables tied by foreign keys, for the cascade tests: deleting a team removes
 * its members and projects, a project's tasks go with it, a member's badges
 * lose their member, and a team's labels follow its code. A team's board
 * follows its code too, and the board's cards follow the board; a team's desk,
 * which the tests don't capture, follows it as well and loses it when the team
 * is deleted, and the desk's chairs follow the desk. Children come first, so
 * they are dropped and emptied before their parents.
 */
export function cascadeSchema(provider: DrizzleProvider) {
  if (provider === "pg") {
    const teams = pg.pgTable("teams", {
      id: pg.text("id").primaryKey(),
      code: pg.text("code").notNull().unique(),
      name: pg.text("name").notNull(),
    });
    const members = pg.pgTable("members", {
      id: pg.text("id").primaryKey(),
      teamId: pg
        .text("team_id")
        .notNull()
        .references(() => teams.id, { onDelete: "cascade" }),
      name: pg.text("name").notNull(),
    });
    const projects = pg.pgTable("projects", {
      id: pg.text("id").primaryKey(),
      teamId: pg
        .text("team_id")
        .notNull()
        .references(() => teams.id, { onDelete: "cascade" }),
    });
    const tasks = pg.pgTable("tasks", {
      id: pg.text("id").primaryKey(),
      projectId: pg
        .text("project_id")
        .notNull()
        .references(() => projects.id, { onDelete: "cascade" }),
      title: pg.text("title").notNull(),
    });
    const badges = pg.pgTable("badges", {
      id: pg.text("id").primaryKey(),
      memberId: pg.text("member_id").references(() => members.id, { onDelete: "set null" }),
      label: pg.text("label").notNull(),
    });
    const labels = pg.pgTable("labels", {
      id: pg.text("id").primaryKey(),
      teamCode: pg
        .text("team_code")
        .notNull()
        .references(() => teams.code, { onDelete: "cascade", onUpdate: "cascade" }),
    });
    const boards = pg.pgTable("boards", {
      id: pg.text("id").primaryKey(),
      teamCode: pg
        .text("team_code")
        .notNull()
        .unique()
        .references(() => teams.code, { onDelete: "cascade", onUpdate: "cascade" }),
    });
    const cards = pg.pgTable("cards", {
      id: pg.text("id").primaryKey(),
      boardCode: pg
        .text("board_code")
        .notNull()
        .references(() => boards.teamCode, { onDelete: "cascade", onUpdate: "cascade" }),
    });
    const desks = pg.pgTable("desks", {
      id: pg.text("id").primaryKey(),
      teamCode: pg
        .text("team_code")
        .unique()
        .references(() => teams.code, { onDelete: "set null", onUpdate: "cascade" }),
    });
    const chairs = pg.pgTable("chairs", {
      id: pg.text("id").primaryKey(),
      deskCode: pg.text("desk_code").references(() => desks.teamCode, { onUpdate: "cascade" }),
    });
    return { badges, tasks, labels, cards, chairs, boards, desks, members, projects, teams };
  }
  if (provider === "mysql") {
    const id = (name: string) => my.varchar(name, { length: 64 });
    const teams = my.mysqlTable("teams", {
      id: id("id").primaryKey(),
      code: id("code").notNull().unique(),
      name: id("name").notNull(),
    });
    const members = my.mysqlTable("members", {
      id: id("id").primaryKey(),
      teamId: id("team_id")
        .notNull()
        .references(() => teams.id, { onDelete: "cascade" }),
      name: id("name").notNull(),
    });
    const projects = my.mysqlTable("projects", {
      id: id("id").primaryKey(),
      teamId: id("team_id")
        .notNull()
        .references(() => teams.id, { onDelete: "cascade" }),
    });
    const tasks = my.mysqlTable("tasks", {
      id: id("id").primaryKey(),
      projectId: id("project_id")
        .notNull()
        .references(() => projects.id, { onDelete: "cascade" }),
      title: id("title").notNull(),
    });
    const badges = my.mysqlTable("badges", {
      id: id("id").primaryKey(),
      memberId: id("member_id").references(() => members.id, { onDelete: "set null" }),
      label: id("label").notNull(),
    });
    const labels = my.mysqlTable("labels", {
      id: id("id").primaryKey(),
      teamCode: id("team_code")
        .notNull()
        .references(() => teams.code, { onDelete: "cascade", onUpdate: "cascade" }),
    });
    const boards = my.mysqlTable("boards", {
      id: id("id").primaryKey(),
      teamCode: id("team_code")
        .notNull()
        .unique()
        .references(() => teams.code, { onDelete: "cascade", onUpdate: "cascade" }),
    });
    const cards = my.mysqlTable("cards", {
      id: id("id").primaryKey(),
      boardCode: id("board_code")
        .notNull()
        .references(() => boards.teamCode, { onDelete: "cascade", onUpdate: "cascade" }),
    });
    const desks = my.mysqlTable("desks", {
      id: id("id").primaryKey(),
      teamCode: id("team_code")
        .unique()
        .references(() => teams.code, { onDelete: "set null", onUpdate: "cascade" }),
    });
    const chairs = my.mysqlTable("chairs", {
      id: id("id").primaryKey(),
      deskCode: id("desk_code").references(() => desks.teamCode, { onUpdate: "cascade" }),
    });
    return { badges, tasks, labels, cards, chairs, boards, desks, members, projects, teams };
  }
  const teams = lite.sqliteTable("teams", {
    id: lite.text("id").primaryKey(),
    code: lite.text("code").notNull().unique(),
    name: lite.text("name").notNull(),
  });
  const members = lite.sqliteTable("members", {
    id: lite.text("id").primaryKey(),
    teamId: lite
      .text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: lite.text("name").notNull(),
  });
  const projects = lite.sqliteTable("projects", {
    id: lite.text("id").primaryKey(),
    teamId: lite
      .text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
  });
  const tasks = lite.sqliteTable("tasks", {
    id: lite.text("id").primaryKey(),
    projectId: lite
      .text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: lite.text("title").notNull(),
  });
  const badges = lite.sqliteTable("badges", {
    id: lite.text("id").primaryKey(),
    memberId: lite.text("member_id").references(() => members.id, { onDelete: "set null" }),
    label: lite.text("label").notNull(),
  });
  const labels = lite.sqliteTable("labels", {
    id: lite.text("id").primaryKey(),
    teamCode: lite
      .text("team_code")
      .notNull()
      .references(() => teams.code, { onDelete: "cascade", onUpdate: "cascade" }),
  });
  const boards = lite.sqliteTable("boards", {
    id: lite.text("id").primaryKey(),
    teamCode: lite
      .text("team_code")
      .notNull()
      .unique()
      .references(() => teams.code, { onDelete: "cascade", onUpdate: "cascade" }),
  });
  const cards = lite.sqliteTable("cards", {
    id: lite.text("id").primaryKey(),
    boardCode: lite
      .text("board_code")
      .notNull()
      .references(() => boards.teamCode, { onDelete: "cascade", onUpdate: "cascade" }),
  });
  const desks = lite.sqliteTable("desks", {
    id: lite.text("id").primaryKey(),
    teamCode: lite
      .text("team_code")
      .unique()
      .references(() => teams.code, { onDelete: "set null", onUpdate: "cascade" }),
  });
  const chairs = lite.sqliteTable("chairs", {
    id: lite.text("id").primaryKey(),
    deskCode: lite.text("desk_code").references(() => desks.teamCode, { onUpdate: "cascade" }),
  });
  return { badges, tasks, labels, cards, chairs, boards, desks, members, projects, teams };
}
