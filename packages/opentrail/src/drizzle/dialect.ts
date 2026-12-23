import { is } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { OpentrailError } from "../index";
import type { DrizzleProvider } from "./schema";

/**
 * Drizzle's database and transaction types differ per dialect and driver.
 * Opentrail only calls the query builder methods they share.
 */
// biome-ignore lint/suspicious/noExplicitAny: Drizzle's db types differ per dialect and driver.
export type AnyDrizzle = any;

/**
 * The db that writes, when `db` was made with Drizzle's `withReplicas()`: a
 * row just written, or one about to change, may not be on a replica yet.
 */
export function primaryOf(db: AnyDrizzle): AnyDrizzle {
  return db?.$primary ?? db;
}

/** Reads the dialect from a Drizzle database or transaction. */
export function detectProvider(db: AnyDrizzle, given?: DrizzleProvider): DrizzleProvider {
  const dialect = db?.dialect;
  let found: DrizzleProvider | undefined;
  if (is(dialect, PgDialect)) found = "pg";
  else if (is(dialect, MySqlDialect)) found = "mysql";
  else if (is(dialect, SQLiteDialect)) found = "sqlite";
  if (!found) {
    if (given) return given;
    throw new OpentrailError("CONFIG", "Expected a Drizzle database for Postgres, MySQL or SQLite.");
  }
  if (given && given !== found) {
    throw new OpentrailError("CONFIG", `provider is "${given}", but the Drizzle database is ${found}.`);
  }
  return found;
}
