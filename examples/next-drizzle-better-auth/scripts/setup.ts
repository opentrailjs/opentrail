// Creates the tables in the SQLite file named by DATABASE_URL (default
// local.db), if they don't exist yet. In an app of your own, use
// `drizzle-kit generate` and `drizzle-kit migrate` instead.
import { createClient } from "@libsql/client";
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from "drizzle-kit/api";
import * as schema from "../db/schema.ts";

const url = process.env.DATABASE_URL ?? "file:local.db";
const client = createClient({ url });
const existing = await client.execute("select name from sqlite_master where type = 'table' and name = 'invoices'");
if (existing.rows.length > 0) {
  console.log(`Tables already exist in ${url}.`);
} else {
  const statements = await generateSQLiteMigration(
    await generateSQLiteDrizzleJson({}),
    await generateSQLiteDrizzleJson(schema),
  );
  for (const statement of statements) await client.execute(statement);
  console.log(`Created ${statements.length} tables and indexes in ${url}.`);
}
client.close();
