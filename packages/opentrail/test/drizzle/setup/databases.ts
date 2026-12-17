import { sql } from "drizzle-orm";
import { auditTable, type DrizzleProvider } from "../../../src/drizzle/schema";

// biome-ignore lint/suspicious/noExplicitAny: test helpers work across Drizzle dialects.
type Any = any;

export interface TestDatabase {
  name: string;
  /** better-sqlite3 runs transactions synchronously, so async work can't run inside them. */
  syncTransactions: boolean;
  provider: DrizzleProvider;
  db: Any;
  /** Creates the given Drizzle tables (dropping old ones), with drizzle-kit's own DDL. */
  createTables(tables: Record<string, unknown>): Promise<void>;
  /** Removes every row from the given tables. */
  truncate(tables: Any[]): Promise<void>;
  /** Runs one raw SQL statement. */
  exec(statement: string): Promise<unknown>;
  close(): Promise<void>;
}

interface Target {
  name: string;
  provider: DrizzleProvider;
  enabled: boolean;
  /** A driver whose transactions run a callback synchronously: Opentrail can't join them. */
  sync?: true;
  connect(): Promise<{ db: Any; exec: (statement: string) => Promise<unknown>; close: () => Promise<void> }>;
}

const PG_URL = process.env.OPENTRAIL_PG_URL;
const MYSQL_URL = process.env.OPENTRAIL_MYSQL_URL;

const targets: Target[] = [
  {
    name: "SQLite (better-sqlite3)",
    sync: true,
    provider: "sqlite",
    enabled: true,
    async connect() {
      const { default: Database } = await import("better-sqlite3");
      const { drizzle } = await import("drizzle-orm/better-sqlite3");
      const client = new Database(":memory:");
      const db = drizzle({ client });
      return {
        db,
        exec: async (s) => {
          client.exec(s);
        },
        close: async () => {
          client.close();
        },
      };
    },
  },
  {
    name: "SQLite (libsql)",
    provider: "sqlite",
    enabled: true,
    async connect() {
      const { createClient } = await import("@libsql/client");
      const { drizzle } = await import("drizzle-orm/libsql");
      const client = createClient({ url: ":memory:" });
      const db = drizzle({ client });
      return { db, exec: (s) => client.execute(s), close: async () => client.close() };
    },
  },
  {
    name: "Postgres (PGlite)",
    provider: "pg",
    enabled: true,
    async connect() {
      const { PGlite } = await import("@electric-sql/pglite");
      const { drizzle } = await import("drizzle-orm/pglite");
      const client = new PGlite();
      const db = drizzle({ client });
      return { db, exec: (s) => client.exec(s), close: () => client.close() };
    },
  },
  {
    name: "Postgres (node-postgres)",
    provider: "pg",
    enabled: Boolean(PG_URL),
    async connect() {
      const { Pool } = await import("pg");
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const client = new Pool({ connectionString: PG_URL, max: 4 });
      const db = drizzle({ client });
      return { db, exec: (s) => client.query(s), close: () => client.end() };
    },
  },
  {
    name: "Postgres (postgres-js)",
    provider: "pg",
    enabled: Boolean(PG_URL),
    async connect() {
      // drizzle-orm makes the client from the URL. postgres-js is drizzle-orm's peer, brought in by Prisma's CLI and pinned in the lockfile.
      const { drizzle } = await import("drizzle-orm/postgres-js");
      const db = drizzle({ connection: { url: PG_URL as string, max: 4, onnotice: () => {} } });
      const client = db.$client;
      return { db, exec: (s) => client.unsafe(s), close: () => client.end() };
    },
  },
  {
    name: "MySQL (mysql2)",
    provider: "mysql",
    enabled: Boolean(MYSQL_URL),
    async connect() {
      const mysql = await import("mysql2/promise");
      const { drizzle } = await import("drizzle-orm/mysql2");
      // Local test container only: lets the client fetch the server key for password auth.
      const client = mysql.createPool({ uri: MYSQL_URL as string, connectionLimit: 4, allowPublicKeyRetrieval: true });
      const db = drizzle(client, { mode: "default" });
      return { db, exec: (s) => client.query(s), close: () => client.end() };
    },
  },
];

async function ddl(provider: DrizzleProvider, tables: Record<string, unknown>): Promise<string[]> {
  const kit = await import("drizzle-kit/api");
  if (provider === "pg") {
    return kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(tables));
  }
  if (provider === "mysql") {
    return kit.generateMySQLMigration(
      await kit.generateMySQLDrizzleJson({}),
      await kit.generateMySQLDrizzleJson(tables),
    );
  }
  return kit.generateSQLiteMigration(
    await kit.generateSQLiteDrizzleJson({}),
    await kit.generateSQLiteDrizzleJson(tables),
  );
}

function quote(provider: DrizzleProvider, name: string): string {
  return provider === "mysql" ? `\`${name}\`` : `"${name}"`;
}

/** The databases to run against: SQLite and PGlite always, Postgres and MySQL when their URLs are set. */
export const testDatabases = targets.filter((t) => t.enabled);

export async function openDatabase(target: Target): Promise<TestDatabase> {
  const { db, exec, close } = await target.connect();
  const { getTableName } = await import("drizzle-orm");
  return {
    name: target.name,
    syncTransactions: db.resultKind === "sync",
    provider: target.provider,
    db,
    async createTables(tables) {
      for (const t of Object.values(tables)) {
        await exec(`DROP TABLE IF EXISTS ${quote(target.provider, getTableName(t as Any))}`);
      }
      for (const statement of await ddl(target.provider, tables)) await exec(statement);
    },
    async truncate(tables) {
      for (const t of tables) await db.delete(t);
    },
    exec,
    close,
  };
}

export { auditTable, sql };
