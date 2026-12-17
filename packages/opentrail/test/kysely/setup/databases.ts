import { Kysely, sql } from "kysely";
import type { KyselyProvider } from "../../../src/kysely/index";

// biome-ignore lint/suspicious/noExplicitAny: test helpers work across Kysely dialects.
type Any = any;

export interface KyselyTestDatabase {
  name: string;
  provider: KyselyProvider;
  db: Kysely<Any>;
  /** Drops these tables if they exist. */
  drop(tables: string[]): Promise<void>;
  /** Runs one raw SQL statement. */
  exec(statement: string): Promise<unknown>;
  close(): Promise<void>;
}

interface Target {
  name: string;
  provider: KyselyProvider;
  enabled: boolean;
  /** A database server: each `connect()` is another pool on the same data, for writers that really run at once. */
  server?: boolean;
  connect(): Promise<Kysely<Any>>;
  /** SQL Server only: a connection with XACT_ABORT ON, which tedious's `abortTransactionOnError` sets. */
  connectAborting?(): Promise<Kysely<Any>>;
}

const PG_URL = process.env.OPENTRAIL_PG_URL;
const MYSQL_URL = process.env.OPENTRAIL_MYSQL_URL;
const MSSQL_URL = process.env.OPENTRAIL_MSSQL_URL;

/** mssql://user:password@host:port/database -> tedious settings. Creates the database if it is missing. */
async function mssqlDialect(url: string, more: { abortTransactionOnError?: boolean } = {}) {
  const { MssqlDialect } = await import("kysely");
  const tedious = await import("tedious");
  const tarn = await import("tarn");
  const u = new URL(url);
  const database = u.pathname.slice(1) || "opentrail";
  const dialect = (db: string) =>
    new MssqlDialect({
      tarn: { ...tarn, options: { min: 0, max: 4 } },
      tedious: {
        ...tedious,
        connectionFactory: () =>
          new tedious.Connection({
            server: u.hostname,
            authentication: {
              type: "default",
              options: { userName: decodeURIComponent(u.username), password: decodeURIComponent(u.password) },
            },
            // Local test container only: its certificate is self-signed.
            options: { database: db, port: Number(u.port || 1433), trustServerCertificate: true, ...more },
          }),
      },
    });
  const master = new Kysely<Any>({ dialect: dialect("master") });
  await sql.raw(`IF DB_ID('${database}') IS NULL CREATE DATABASE [${database}]`).execute(master);
  await master.destroy();
  return dialect(database);
}

const targets: Target[] = [
  {
    name: "SQLite (better-sqlite3)",
    provider: "sqlite",
    enabled: true,
    async connect() {
      const { default: Database } = await import("better-sqlite3");
      const { SqliteDialect } = await import("kysely");
      return new Kysely<Any>({ dialect: new SqliteDialect({ database: new Database(":memory:") }) });
    },
  },
  {
    name: "Postgres (PGlite)",
    provider: "pg",
    enabled: true,
    async connect() {
      const { PGlite } = await import("@electric-sql/pglite");
      const { PGliteDialect } = await import("kysely");
      return new Kysely<Any>({ dialect: new PGliteDialect({ pglite: new PGlite() }) });
    },
  },
  {
    name: "Postgres (node-postgres)",
    provider: "pg",
    enabled: Boolean(PG_URL),
    server: true,
    async connect() {
      const { Pool } = await import("pg");
      const { PostgresDialect } = await import("kysely");
      return new Kysely<Any>({
        dialect: new PostgresDialect({ pool: new Pool({ connectionString: PG_URL, max: 4 }) }),
      });
    },
  },
  {
    name: "MySQL (mysql2)",
    provider: "mysql",
    enabled: Boolean(MYSQL_URL),
    server: true,
    async connect() {
      const mysql = await import("mysql2");
      const { MysqlDialect } = await import("kysely");
      // Local test container only: lets the client fetch the server key for password auth.
      const pool = mysql.createPool({ uri: MYSQL_URL as string, connectionLimit: 4, allowPublicKeyRetrieval: true });
      return new Kysely<Any>({ dialect: new MysqlDialect({ pool }) });
    },
  },
  {
    name: "SQL Server (tedious)",
    provider: "mssql",
    enabled: Boolean(MSSQL_URL),
    server: true,
    async connect() {
      return new Kysely<Any>({ dialect: await mssqlDialect(MSSQL_URL as string) });
    },
    async connectAborting() {
      return new Kysely<Any>({ dialect: await mssqlDialect(MSSQL_URL as string, { abortTransactionOnError: true }) });
    },
  },
];

/** SQLite and PGlite always; Postgres, MySQL and SQL Server when their URLs are set. */
export const kyselyDatabases = targets.filter((t) => t.enabled);
export type KyselyTarget = Target;

export async function openKysely(target: Target): Promise<KyselyTestDatabase> {
  const db = await target.connect();
  return {
    name: target.name,
    provider: target.provider,
    db,
    async drop(tables) {
      for (const t of tables) await db.schema.dropTable(t).ifExists().execute();
    },
    exec: (statement) => sql.raw(statement).execute(db),
    close: () => db.destroy(),
  };
}
