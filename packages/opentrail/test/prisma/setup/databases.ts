import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type GenerateProvider, prismaMysqlKeyCollation } from "../../../src/prisma/generate.ts";
import { RENAMED_FIELDS } from "./prepare-schema.ts";

// biome-ignore lint/suspicious/noExplicitAny: the tests run the same code against three generated clients.
type Any = any;

const here = dirname(fileURLToPath(import.meta.url));
const PG_URL = process.env.OPENTRAIL_PG_URL;
const MYSQL_URL = process.env.OPENTRAIL_MYSQL_URL;

/** The app's tables, for emptying and dropping. Audit tables last. */
/** Children first, so foreign keys never stop a delete. */
export const MODELS = [
  "ledger_entries",
  "badge",
  "task",
  "label",
  "card",
  "chair",
  "board",
  "desk",
  "member",
  "project",
  "team",
  "invoice",
  "product",
  "lineItem",
  "customer",
  "note",
  "token",
  "ticket",
  "auditEvent",
  "teamAudit",
  "outboxEvent",
  "outboxDelivery",
  "outboxDeadLetter",
  "outboxNote",
] as const;
/** The checkpoint tests' tables. Left out of MODELS: their guard blocks deleteMany, so they are recreated instead. */
const PROOF_TABLES = ["proof_event", "proof_checkpoint"];
/** The retention tests' tables, recreated the same way. */
export const KEPT_TABLES = ["kept_event", "kept_checkpoint", "kept_retention", "kept_hold", "kept_subject_key"];
/** The renamed-column tests' tables, recreated the same way. */
export const RENAMED_TABLES = [
  "pr_event",
  "pr_delivery",
  "pr_dead_letter",
  "pr_checkpoint",
  "pr_retention",
  "pr_hold",
  "pr_subject_key",
  "pr_rate_limit",
  "pr_note",
];
const TABLES = [
  "ledger_entries",
  "badges",
  "tasks",
  "labels",
  "cards",
  "chairs",
  "boards",
  "desks",
  "members",
  "projects",
  "teams",
  "invoices",
  "products",
  "line_items",
  "customers",
  "notes",
  "tokens",
  "tickets",
  "audit_event",
  "team_audit",
  "outbox_event",
  "outbox_delivery",
  "outbox_dead_letter",
  "outbox_note",
  "outbox_rate_limit",
  ...PROOF_TABLES,
  ...KEPT_TABLES,
  ...RENAMED_TABLES,
  // The shared adapter suite's plugin checks.
  "at_event",
  "adapter_test_row",
];

export interface TestDatabase {
  name: string;
  provider: GenerateProvider;
  /** A plain Prisma client, without Opentrail. */
  prisma: Any;
  /** Another plain client on the same database, with options of its own. */
  client(options: Record<string, unknown>): Any;
  /** Removes every row from every test table. */
  truncate(): Promise<void>;
  /**
   * Runs SQL a migration would run. MySQL can't create a trigger through a
   * prepared statement, which is all Prisma's raw queries use, so it goes through mysql2 there.
   */
  migrate(statement: string): Promise<void>;
  /** Drops and recreates the checkpoint tests' tables (or `tables`), which the guard keeps from being emptied. */
  recreateProofTables(tables?: string[]): Promise<void>;
  close(): Promise<void>;
}

interface Target {
  name: string;
  provider: GenerateProvider;
  enabled: boolean;
  adapter(): Promise<Any>;
}

/**
 * The Drizzle tests use the same Postgres and MySQL servers at the same time,
 * with the same table names, so the Prisma tests work in a database of their own.
 */
const OWN_DATABASE = "opentrail_prisma";

async function ownDatabase(provider: GenerateProvider, url: string, adapter: (url: URL) => Promise<Any>): Promise<Any> {
  const { PrismaClient } = await clientModule(provider);
  const admin = new PrismaClient({ adapter: await adapter(new URL(url)) });
  try {
    if (provider === "mysql") await admin.$executeRawUnsafe(`CREATE DATABASE IF NOT EXISTS ${OWN_DATABASE}`);
    else {
      const found = await admin.$queryRawUnsafe(`SELECT 1 FROM pg_database WHERE datname = '${OWN_DATABASE}'`);
      if (found.length === 0) await admin.$executeRawUnsafe(`CREATE DATABASE ${OWN_DATABASE}`);
    }
  } finally {
    await admin.$disconnect();
  }
  const own = new URL(url);
  own.pathname = `/${OWN_DATABASE}`;
  return adapter(own);
}

async function pgAdapter(url: URL): Promise<Any> {
  const { PrismaPg } = await import("@prisma/adapter-pg");
  return new PrismaPg({ connectionString: url.toString(), max: 4 });
}

async function mysqlAdapter(url: URL): Promise<Any> {
  const { PrismaMariaDb } = await import("@prisma/adapter-mariadb");
  return new PrismaMariaDb({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    connectionLimit: 4,
    // Local test container only: lets the client fetch the server key for password auth.
    allowPublicKeyRetrieval: true,
  });
}

const targets: Target[] = [
  {
    name: "SQLite (better-sqlite3)",
    provider: "sqlite",
    enabled: true,
    async adapter() {
      const { PrismaBetterSqlite3 } = await import("@prisma/adapter-better-sqlite3");
      const file = join(mkdtempSync(join(tmpdir(), "opentrail-prisma-")), "test.db");
      return new PrismaBetterSqlite3({ url: `file:${file}` });
    },
  },
  {
    name: "Postgres (PGlite)",
    provider: "pg",
    enabled: true,
    async adapter() {
      const { PGlite } = await import("@electric-sql/pglite");
      const { PrismaPGlite } = await import("pglite-prisma-adapter");
      return new PrismaPGlite(new PGlite());
    },
  },
  {
    name: "Postgres (node-postgres)",
    provider: "pg",
    enabled: Boolean(PG_URL),
    adapter: () => ownDatabase("pg", PG_URL as string, pgAdapter),
  },
  {
    name: "MySQL (mariadb driver)",
    provider: "mysql",
    enabled: Boolean(MYSQL_URL),
    adapter: () => ownDatabase("mysql", MYSQL_URL as string, mysqlAdapter),
  },
];

/** The databases to run against: SQLite and PGlite always, Postgres and MySQL when their URLs are set. */
export const testDatabases = targets.filter((t) => t.enabled);

/** Loads the generated client for a database. */
export async function clientModule(provider: GenerateProvider): Promise<Any> {
  return import(join(here, "..", "generated", provider, "client", "client.ts"));
}

/**
 * The DDL `prisma migrate diff` wrote for the test schema, one statement at a
 * time. On MySQL, each event table also gets the statement the Prisma docs
 * tell apps to add to their migration: Prisma can't set a column's collation,
 * and MySQL's default one ignores case.
 */
function statements(provider: GenerateProvider): string[] {
  const sql = readFileSync(join(here, "..", "generated", provider, "schema.sql"), "utf8");
  const out = sql
    .split(/;\s*\n/)
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
  if (provider !== "mysql") return out;
  return out.flatMap((s) => {
    const table = /^CREATE TABLE `(\w+)`/.exec(s)?.[1];
    // The renamed event table's key columns have their own names.
    const fields = table === "pr_event" ? RENAMED_FIELDS : undefined;
    if (!table || !(fields || s.includes("`idempotency_key`"))) return [s];
    return [s, prismaMysqlKeyCollation(table, fields).replace(/;$/, "")];
  });
}

export async function openDatabase(target: Target): Promise<TestDatabase> {
  const { PrismaClient } = await clientModule(target.provider);
  const adapter = await target.adapter();
  const prisma = new PrismaClient({ adapter });
  const q = target.provider === "mysql" ? "`" : '"';
  for (const table of TABLES) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${q}${table}${q}`);
  if (target.provider === "pg") await prisma.$executeRawUnsafe('DROP TYPE IF EXISTS "TicketKind"');
  for (const statement of statements(target.provider)) await prisma.$executeRawUnsafe(statement);
  return {
    name: target.name,
    provider: target.provider,
    prisma,
    client: (options) => new PrismaClient({ adapter, ...options }),
    async truncate() {
      for (const model of MODELS) await prisma[model].deleteMany();
    },
    async migrate(statement) {
      if (target.provider !== "mysql") {
        await prisma.$executeRawUnsafe(statement);
        return;
      }
      const mysql = await import("mysql2/promise");
      const own = new URL(MYSQL_URL as string);
      own.pathname = `/${OWN_DATABASE}`;
      const connection = await mysql.createConnection({ uri: own.toString(), allowPublicKeyRetrieval: true });
      try {
        await connection.query(statement);
      } finally {
        await connection.end();
      }
    },
    async recreateProofTables(tables = PROOF_TABLES) {
      for (const table of tables) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${q}${table}${q}`);
      const ours = statements(target.provider).filter((s) => tables.some((t) => s.includes(`${q}${t}${q}`)));
      for (const statement of ours) await prisma.$executeRawUnsafe(statement);
    },
    close: () => prisma.$disconnect(),
  };
}
