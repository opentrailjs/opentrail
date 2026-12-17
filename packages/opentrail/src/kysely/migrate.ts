import type { ColumnNames } from "../schema";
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

/** What each database calls its index list, as table and index names. */
const INDEX_QUERIES: Record<KyselyProvider, string> = {
  pg: "SELECT tablename AS table_name, indexname AS index_name FROM pg_indexes WHERE schemaname = current_schema()",
  mysql:
    "SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()",
  sqlite: "SELECT tbl_name AS table_name, name AS index_name FROM sqlite_master WHERE type = 'index'",
  mssql:
    "SELECT t.name AS table_name, i.name AS index_name FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id WHERE i.name IS NOT NULL",
};

/** Index names in the database, by table. Kysely's introspection lists columns only. */
async function existingIndexes(
  db: AnyKysely,
  provider: KyselyProvider,
  sql: AnyKysely,
): Promise<Map<string, Set<string>>> {
  const { rows } = (await sql.raw(INDEX_QUERIES[provider]).execute(db)) as {
    rows: { table_name: string; index_name: string }[];
  };
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    const names = out.get(row.table_name) ?? new Set<string>();
    names.add(row.index_name);
    out.set(row.table_name, names);
  }
  return out;
}

/**
 * Compares Opentrail's tables with the database and returns the SQL that adds
 * what is missing: new tables, and new columns and indexes on tables that are
 * there. It never drops or changes a column.
 */
export async function migrationPlan(
  db: AnyKysely,
  options: {
    provider: KyselyProvider;
    tableName: string;
    schema: OpentrailSchema;
    sql: AnyKysely;
    fields?: ColumnNames | undefined;
  },
): Promise<MigrationPlan> {
  const existing = await existingTables(db);
  const { statements, notes } = kyselySchemaPlan({
    provider: options.provider,
    tableName: options.tableName,
    schema: options.schema,
    ...(options.fields ? { fields: options.fields } : {}),
    existing,
    existingIndexes: await existingIndexes(db, options.provider, options.sql),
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
