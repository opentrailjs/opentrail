// Connects Kysely to one of four databases. An app uses one of these.
import Database from "better-sqlite3";
import { Kysely, MssqlDialect, MysqlDialect, PostgresDialect, SqliteDialect, sql } from "kysely";
import { createPool } from "mysql2";
import pg from "pg";
import * as tarn from "tarn";
import * as tedious from "tedious";

export type Provider = "sqlite" | "pg" | "mysql" | "mssql";

export interface InvoiceTable {
  id: string;
  number: string;
  customer: string;
  amount: number;
  status: string;
}
export interface DB {
  invoices: InvoiceTable;
}

function mssql(url: URL, database: string) {
  return new MssqlDialect({
    tarn: { ...tarn, options: { min: 0, max: 4 } },
    tedious: {
      ...tedious,
      connectionFactory: () =>
        new tedious.Connection({
          server: url.hostname,
          authentication: {
            type: "default",
            options: { userName: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
          },
          // trustServerCertificate is for the local test container only: its certificate is self-signed.
          options: { database, port: Number(url.port || 1433), trustServerCertificate: true },
        }),
    },
  });
}

export async function connect(provider: Provider, sqliteFile: string): Promise<Kysely<DB>> {
  if (provider === "pg") {
    return new Kysely<DB>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: process.env.OPENTRAIL_PG_URL }) }),
    });
  }
  if (provider === "mysql") {
    // allowPublicKeyRetrieval is for the local test database only.
    const pool = createPool({ uri: process.env.OPENTRAIL_MYSQL_URL as string, allowPublicKeyRetrieval: true });
    return new Kysely<DB>({ dialect: new MysqlDialect({ pool }) });
  }
  if (provider === "mssql") {
    const url = new URL(process.env.OPENTRAIL_MSSQL_URL as string);
    const database = url.pathname.slice(1) || "opentrail";
    const master = new Kysely<DB>({ dialect: mssql(url, "master") });
    await sql.raw(`IF DB_ID('${database}') IS NULL CREATE DATABASE [${database}]`).execute(master);
    await master.destroy();
    return new Kysely<DB>({ dialect: mssql(url, database) });
  }
  return new Kysely<DB>({ dialect: new SqliteDialect({ database: new Database(sqliteFile) }) });
}
