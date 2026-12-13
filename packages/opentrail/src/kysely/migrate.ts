import type { OpentrailSchema } from "../types";
import { type KyselyProvider, kyselySchemaPlan } from "./sql";

// biome-ignore lint/suspicious/noExplicitAny: Kysely's types depend on the app's database interface.
type AnyKysely = any;

/** What `opentrail migrate` would do, and a way to do it. */
export interface MigrationPlan {
  /** SQL statements, in order. Empty when the database is up to date. */
  statements: string[];
  /** Things to know, such as a required column added as optional. */
  notes: string[];
  /** Runs the statements, in one transaction where the database allows it (all but MySQL). */
  run(): Promise<void>;
}

/** Tables in the database, with their column names. */
async function existingTables(db: AnyKysely): Promise<Map<string, Set<string>>> {
  const tables = (await db.introspection.getTables()) as {
    name: string;
    schema?: string;
    isView?: boolean;
    columns: { name: string }[];
  }[];
  const out = new Map<string, Set<string>>();
  // Postgres lists every schema: let the default one win when two share a name.
  const ordered = [...tables].sort((a, b) => Number(a.schema === "public") - Number(b.schema === "public"));
  for (const t of ordered) {
    if (t.isView) continue;
    out.set(t.name, new Set(t.columns.map((c) => c.name)));
  }
  return out;
}

/**
 * Compares Opentrail's tables with the database and returns the SQL that adds
 * what is missing: new tables, and new columns on tables that are there. It
 * never drops or changes a column.
 */
export async function migrationPlan(
  db: AnyKysely,
  options: { provider: KyselyProvider; tableName: string; schema: OpentrailSchema; sql: AnyKysely },
): Promise<MigrationPlan> {
  const existing = await existingTables(db);
  const { statements, notes } = kyselySchemaPlan({
    provider: options.provider,
    tableName: options.tableName,
    schema: options.schema,
    existing,
  });
  const runAll = async (executor: AnyKysely) => {
    for (const statement of statements) await options.sql.raw(statement).execute(executor);
  };
  return {
    statements,
    notes,
    async run() {
      if (statements.length === 0) return;
      // MySQL commits after each schema change, so a transaction wouldn't help there.
      if (options.provider === "mysql") await runAll(db);
      else await db.transaction().execute(runAll);
    },
  };
}
