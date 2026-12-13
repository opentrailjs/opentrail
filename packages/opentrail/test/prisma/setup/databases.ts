import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GenerateProvider } from "../../../src/prisma/generate.ts";

// biome-ignore lint/suspicious/noExplicitAny: the tests run the same code against three generated clients.
type Any = any;

const here = dirname(fileURLToPath(import.meta.url));
const PG_URL = process.env.OPENTRAIL_PG_URL;
const MYSQL_URL = process.env.OPENTRAIL_MYSQL_URL;

/** The app's tables, for emptying and dropping. Audit tables last. */
export const MODELS = [
  "invoice",
  "product",
  "lineItem",
  "customer",
  "note",
  "auditEvent",
  "teamAudit",
  "outboxEvent",
  "outboxDelivery",
] as const;
const TABLES = [
  "invoices",
  "products",
  "line_items",
  "customers",
  "notes",
  "audit_event",
  "team_audit",
  "outbox_event",
  "outbox_delivery",
];

export interface TestDatabase {
  name: string;
  provider: GenerateProvider;
  /** A plain Prisma client, without Opentrail. */
  prisma: Any;
  /** Removes every row from every test table. */
  truncate(): Promise<void>;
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

/** The DDL `prisma migrate diff` wrote for the test schema, one statement at a time. */
function statements(provider: GenerateProvider): string[] {
  const sql = readFileSync(join(here, "..", "generated", provider, "schema.sql"), "utf8");
  return sql
    .split(/;\s*\n/)
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

export async function openDatabase(target: Target): Promise<TestDatabase> {
  const { PrismaClient } = await clientModule(target.provider);
  const prisma = new PrismaClient({ adapter: await target.adapter() });
  const q = target.provider === "mysql" ? "`" : '"';
  for (const table of TABLES) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${q}${table}${q}`);
  for (const statement of statements(target.provider)) await prisma.$executeRawUnsafe(statement);
  return {
    name: target.name,
    provider: target.provider,
    prisma,
    async truncate() {
      for (const model of MODELS) await prisma[model].deleteMany();
    },
    close: () => prisma.$disconnect(),
  };
}
