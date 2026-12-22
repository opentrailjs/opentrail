import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { opentrail, opentrailSchema } from "../../src/index";
import { RENAMED_CHECKS, RENAMED_EVENT_FIELDS, renamedOptions } from "../core/column-checks";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

/** Rows from whichever shape the driver hands back. */
// biome-ignore lint/suspicious/noExplicitAny: driver results differ.
const rowsOf = (result: any): Record<string, unknown>[] =>
  Array.isArray(result) ? (Array.isArray(result[0]) ? result[0] : result) : result.rows;

for (const target of testDatabases) {
  let tdb: TestDatabase | undefined;
  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openDatabase(target);
      open.push(db);
      return db;
    })());
  beforeAll(async () => {
    await openOnce();
  }, 120_000);
  const ready = async () => {
    tdb ??= await openOnce();
    return tdb;
  };

  /** The table's column names, as the database has them. */
  const columns = async (table: string): Promise<string[]> => {
    const { db } = await ready();
    if (target.provider === "sqlite") {
      return rowsOf(await db.all(sql.raw(`PRAGMA table_info("${table}")`))).map((r) => String(r.name));
    }
    const query = sql`SELECT column_name AS name FROM information_schema.columns WHERE table_name = ${table}`;
    if (target.provider === "mysql") {
      return rowsOf(await db.execute(sql`${query} AND table_schema = DATABASE()`)).map((r) => String(r.name));
    }
    return rowsOf(await db.execute(query)).map((r) => String(r.name));
  };

  describe(`renamed columns with Drizzle on ${target.name}`, () => {
    for (const [name, check] of Object.entries(RENAMED_CHECKS)) {
      it(name, async () => {
        const { db, createTables } = await ready();
        const { options, sink } = renamedOptions("dr");
        // The app's schema, as it would write it: each table with its renamed columns.
        const schema = opentrailSchema(options);
        await createTables({
          event: auditTable(target.provider, "dr_event", schema.fields, RENAMED_EVENT_FIELDS),
          ...Object.fromEntries(
            Object.entries(schema.tables).map(([table, def]) => [table, pluginTable(target.provider, table, def)]),
          ),
        });
        const audit = opentrail({
          ...options,
          database: drizzleAdapter(db, {
            provider: target.provider,
            tableName: "dr_event",
            fields: RENAMED_EVENT_FIELDS,
          }),
        });
        await check({ audit, sink, prefix: "dr", columns });
      });
    }
  });
}
