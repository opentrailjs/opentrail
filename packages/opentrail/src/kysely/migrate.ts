import { OpentrailError } from "../errors";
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

/**
 * The columns of the tables a bare name reaches, on the databases where
 * another schema can have a table of the same name: Postgres looks through
 * its search_path, SQL Server in the login's default schema and then in dbo.
 * The databases say themselves which table that is.
 */
const COLUMN_QUERIES: Partial<Record<KyselyProvider, string>> = {
  pg:
    "SELECT c.relname AS table_name, a.attname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid " +
    "WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND pg_table_is_visible(c.oid)",
  mssql:
    "SELECT t.name AS table_name, c.name AS name FROM sys.tables t JOIN sys.columns c ON c.object_id = t.object_id " +
    "WHERE t.object_id = OBJECT_ID(QUOTENAME(t.name))",
};

/** Names by table, from rows with a `table_name` and a `name`. */
function byTable(rows: { table_name: string; name: string }[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    const names = out.get(row.table_name) ?? new Set<string>();
    names.add(row.name);
    out.set(row.table_name, names);
  }
  return out;
}

/** Tables in the database, with their column names. */
async function existingTables(
  db: AnyKysely,
  provider: KyselyProvider,
  sql: AnyKysely,
): Promise<Map<string, Set<string>>> {
  const query = COLUMN_QUERIES[provider];
  if (query) return byTable((await sql.raw(query).execute(db)).rows);
  const tables: { name: string; isView?: boolean; columns: { name: string }[] }[] = await db.introspection.getTables();
  return new Map(tables.filter((t) => !t.isView).map((t) => [t.name, new Set(t.columns.map((c) => c.name))]));
}

/** What each database calls its index list, as table and index names. */
const INDEX_QUERIES: Record<KyselyProvider, string> = {
  pg:
    "SELECT t.relname AS table_name, i.relname AS name FROM pg_index x JOIN pg_class t ON t.oid = x.indrelid " +
    "JOIN pg_class i ON i.oid = x.indexrelid WHERE pg_table_is_visible(t.oid)",
  mysql:
    "SELECT TABLE_NAME AS table_name, INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()",
  sqlite: "SELECT tbl_name AS table_name, name FROM sqlite_master WHERE type = 'index'",
  mssql:
    "SELECT t.name AS table_name, i.name AS name FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id " +
    "WHERE i.name IS NOT NULL AND t.object_id = OBJECT_ID(QUOTENAME(t.name))",
};

/** Index names in the database, by table. Kysely's introspection lists columns only. */
async function existingIndexes(
  db: AnyKysely,
  provider: KyselyProvider,
  sql: AnyKysely,
): Promise<Map<string, Set<string>>> {
  return byTable((await sql.raw(INDEX_QUERIES[provider]).execute(db)).rows);
}

/** The schema `db.withSchema()` puts before every table, if the app's db has one. */
function ownSchema(db: AnyKysely): string | undefined {
  return db.selectFrom("t").selectAll().compile().query.from?.froms?.[0]?.table?.schema?.name;
}

/**
 * Compares Opentrail's tables with the database and returns the SQL that adds
 * what is missing: new tables, and new columns and indexes on tables that are
 * there. It never drops or changes a column.
 */
export async function migrationPlan(
  appDb: AnyKysely,
  options: {
    provider: KyselyProvider;
    tableName: string;
    schema: OpentrailSchema;
    sql: AnyKysely;
    fields?: ColumnNames | undefined;
  },
): Promise<MigrationPlan> {
  const schemaName = ownSchema(appDb);
  if (schemaName) {
    throw new OpentrailError(
      "CONFIG",
      `migrate can't make tables for a db with .withSchema("${schemaName}"): it makes them where the connection ` +
        "looks by itself. Give kyselyAdapter a db without it. On Postgres, set the connection's search_path to use another schema.",
    );
  }
  // The app's plugins are for its own queries: CamelCasePlugin renames what these return.
  const db = appDb.withoutPlugins();
  const existing = await existingTables(db, options.provider, options.sql);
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
