/**
 * The SQL for Opentrail's tables, for databases used through Kysely. Plain
 * strings, with no import from kysely, so the CLI can write them without
 * loading the app's database driver. `opentrail migrate` runs the same SQL.
 *
 * The tables match the ones `opentrail generate` writes for Drizzle and
 * Prisma (column names, types and index names), so the append-only guard
 * and every feature work the same on them.
 */

import { OpentrailError } from "../errors";
import { identifier, TABLE_NAME_PATTERN } from "../identifier";
import {
  type ColumnNames,
  camelName,
  columnOf,
  EVENT_COLUMN_FIELDS,
  type EventColumnField,
  eventColumns,
} from "../schema";
import type { FieldDef, OpentrailSchema, TableDef } from "../types";

/** The databases the Kysely adapter supports. */
export type KyselyProvider = "pg" | "mysql" | "sqlite" | "mssql";

export const KYSELY_PROVIDERS: readonly KyselyProvider[] = ["pg", "mysql", "sqlite", "mssql"];

export function checkTableName(name: string): void {
  if (!TABLE_NAME_PATTERN.test(name)) {
    throw new OpentrailError("CONFIG", `Invalid table name "${name}". Use letters, digits and underscores.`);
  }
}

/** Quotes a name that has already passed the table or field name check. */
export function quoteName(provider: KyselyProvider, name: string): string {
  if (provider === "mysql") return `\`${name}\``;
  if (provider === "mssql") return `[${name}]`;
  return `"${name}"`;
}

/**
 * Column types, by kind. `key` is a short string that may be indexed.
 *
 * MySQL and SQL Server compare text ignoring case by default, which would make
 * organization "org_a" match "ORG_A" and two idempotency keys collide. The
 * short key columns get a binary collation there, so they compare exactly.
 * Search still ignores case: it compares `LOWER(column)`.
 */
type Kind = FieldDef["type"] | "key" | "id" | "short" | "text" | "int";

const TYPES: Record<KyselyProvider, Record<Kind, string>> = {
  pg: {
    id: "text",
    key: "text",
    short: "text",
    text: "text",
    string: "text",
    int: "integer",
    number: "double precision",
    boolean: "boolean",
    date: "timestamp(3) with time zone",
    json: "jsonb",
  },
  mysql: {
    id: "varchar(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
    key: "varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
    short: "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
    text: "text",
    string: "text",
    int: "int",
    number: "double",
    boolean: "boolean",
    date: "datetime(3)",
    json: "json",
  },
  sqlite: {
    id: "text",
    key: "text",
    short: "text",
    text: "text",
    string: "text",
    int: "integer",
    number: "real",
    boolean: "integer",
    date: "integer",
    json: "text",
  },
  mssql: {
    id: "nvarchar(36) COLLATE Latin1_General_100_BIN2",
    key: "nvarchar(255) COLLATE Latin1_General_100_BIN2",
    short: "nvarchar(16) COLLATE Latin1_General_100_BIN2",
    text: "nvarchar(max)",
    string: "nvarchar(max)",
    int: "int",
    number: "float",
    boolean: "bit",
    date: "datetime2(3)",
    json: "nvarchar(max)",
  },
};

interface Column {
  name: string;
  kind: Kind;
  notNull?: boolean;
  primaryKey?: boolean;
  default?: string;
}

/** The event table's own columns, by field, in order. */
const EVENT_COLUMNS: Record<EventColumnField, Omit<Column, "name">> = {
  id: { kind: "id", primaryKey: true },
  occurredAt: { kind: "date", notNull: true },
  action: { kind: "key", notNull: true },
  outcome: { kind: "short", notNull: true },
  actorType: { kind: "short", notNull: true },
  actorId: { kind: "key", notNull: true },
  actorName: { kind: "text" },
  onBehalfOf: { kind: "key" },
  targetType: { kind: "key" },
  targetId: { kind: "key" },
  targetName: { kind: "text" },
  organizationId: { kind: "key" },
  traceId: { kind: "key" },
  idempotencyKey: { kind: "key" },
  changes: { kind: "json" },
  context: { kind: "json" },
  metadata: { kind: "json" },
  schemaVersion: { kind: "int", notNull: true, default: "1" },
};

/** A plugin field as a column. Indexed and key strings get a short type, so every database can index them. */
function fieldColumn(name: string, def: FieldDef, primaryKey = false, column = columnOf(name, def)): Column {
  const kind: Kind = def.type === "string" && (primaryKey || def.index) ? "key" : def.type;
  return { name: column, kind, notNull: primaryKey || def.required, primaryKey };
}

function columnSql(provider: KyselyProvider, c: Column, forAdd = false): string {
  let s = `${quoteName(provider, c.name)} ${TYPES[provider][c.kind]}`;
  if (c.notNull && !forAdd) s += " NOT NULL";
  if (c.primaryKey) s += " PRIMARY KEY";
  if (c.default !== undefined) s += ` DEFAULT ${c.default}`;
  return s;
}

interface Index {
  name: string;
  columns: { name: string; desc?: boolean }[];
  unique?: boolean;
}

function eventIndexes(table: string, fields: Record<string, FieldDef>, col: (field: string) => string): Index[] {
  const at = { name: col("occurredAt"), desc: true };
  return [
    { name: identifier(`${table}_organization_idx`), columns: [{ name: col("organizationId") }, at] },
    {
      name: identifier(`${table}_target_idx`),
      columns: [{ name: col("targetType") }, { name: col("targetId") }, at],
    },
    { name: identifier(`${table}_actor_idx`), columns: [{ name: col("actorId") }, at] },
    { name: identifier(`${table}_action_idx`), columns: [{ name: col("action") }, at] },
    { name: identifier(`${table}_trace_idx`), columns: [{ name: col("traceId") }, at] },
    { name: identifier(`${table}_on_behalf_idx`), columns: [{ name: col("onBehalfOf") }, at] },
    {
      name: identifier(`${table}_idempotency_key_idx`),
      columns: [{ name: col("idempotencyKey") }],
      unique: true,
    },
    ...fieldIndexes(table, fields, col),
  ];
}

function fieldIndexes(
  table: string,
  fields: Record<string, FieldDef>,
  col: (field: string) => string = (name) => columnOf(name, fields[name]),
): Index[] {
  return Object.entries(fields)
    .filter(([, def]) => def.index)
    .map(([name]) => ({ name: identifier(`${table}_${col(name)}_idx`), columns: [{ name: col(name) }] }));
}

function indexSql(provider: KyselyProvider, table: string, index: Index): string {
  const q = (n: string) => quoteName(provider, n);
  // Only Postgres reads a descending index faster for the feed's newest-first order.
  const cols = index.columns.map((c) => `${q(c.name)}${c.desc && provider === "pg" ? " DESC" : ""}`).join(", ");
  let s = `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${q(index.name)} ON ${q(table)} (${cols})`;
  // SQL Server lets a unique index hold one NULL only, so leave events without a key out of it.
  if (index.unique && provider === "mssql") s += ` WHERE ${q(index.columns[0]?.name as string)} IS NOT NULL`;
  return s;
}

function createTableSql(provider: KyselyProvider, table: string, columns: Column[]): string {
  const lines = columns.map((c) => `  ${columnSql(provider, c)}`).join(",\n");
  return `CREATE TABLE ${quoteName(provider, table)} (\n${lines}\n)`;
}

function addColumnSql(provider: KyselyProvider, table: string, column: Column): string {
  const add = provider === "mssql" ? "ADD" : "ADD COLUMN";
  return `ALTER TABLE ${quoteName(provider, table)} ${add} ${columnSql(provider, column, true)}`;
}

export interface KyselySchemaOptions {
  provider: KyselyProvider;
  /** Event table name. Default `audit_event`. */
  tableName?: string;
  /** Plugin columns and tables, from `opentrailSchema(options)`. */
  schema?: Partial<OpentrailSchema>;
  /** Renamed columns of the event table, the adapter's `fields`. */
  fields?: ColumnNames;
  /**
   * Tables already in the database, with their column names. A table in it is
   * only given its missing columns; one not in it is created.
   */
  existing?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Index names on the tables in `existing`. With it, an index missing from a
   * table that is there is created too, such as one for a column that gained
   * `index: true`. Without it, only the indexes of new columns are.
   */
  existingIndexes?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface KyselySchemaPlan {
  /** SQL statements, in the order to run them. */
  statements: string[];
  /** Things to know about the plan, such as a required column added as optional. */
  notes: string[];
}

/** Everything one table needs: its columns, primary key and indexes. */
interface TablePlan {
  name: string;
  columns: Column[];
  indexes: Index[];
}

function tablePlans(tableName: string, schema: Partial<OpentrailSchema>, renames: ColumnNames = {}): TablePlan[] {
  const fields = schema.fields ?? {};
  const columns = eventColumns(fields, renames);
  const col = (field: string) => columns.get(field) as string;
  const plans: TablePlan[] = [
    {
      name: tableName,
      columns: [
        ...EVENT_COLUMN_FIELDS.map((field) => ({ name: col(field), ...EVENT_COLUMNS[field] })),
        ...Object.entries(fields).map(([n, d]) => fieldColumn(n, d, false, col(n))),
      ],
      indexes: eventIndexes(tableName, fields, col),
    },
  ];
  for (const [name, def] of Object.entries(schema.tables ?? {}) as [string, TableDef][]) {
    checkTableName(name);
    if (name === tableName || camelName(name) === camelName(tableName)) {
      throw new OpentrailError("CONFIG", `The plugin table "${name}" has the same name as the event table.`);
    }
    plans.push({
      name,
      columns: Object.entries(def.fields).map(([f, fd]) => fieldColumn(f, fd, f === def.primaryKey)),
      indexes: fieldIndexes(name, def.fields),
    });
  }
  return plans;
}

/**
 * The SQL that creates Opentrail's tables, or, with `existing`, only what is
 * missing: new tables, and new columns and indexes on tables that are there.
 * It never drops or changes a column.
 */
export function kyselySchemaPlan(options: KyselySchemaOptions): KyselySchemaPlan {
  const tableName = options.tableName ?? "audit_event";
  checkTableName(tableName);
  const { provider } = options;
  if (!KYSELY_PROVIDERS.includes(provider)) {
    throw new OpentrailError(
      "CONFIG",
      `Unknown provider "${String(provider)}". Use "pg", "mysql", "sqlite" or "mssql".`,
    );
  }
  const statements: string[] = [];
  const notes: string[] = [];
  for (const plan of tablePlans(tableName, options.schema ?? {}, options.fields)) {
    const have = findTable(options.existing, plan.name);
    if (!have) {
      statements.push(createTableSql(provider, plan.name, plan.columns));
      for (const index of plan.indexes) statements.push(indexSql(provider, plan.name, index));
      continue;
    }
    for (const column of plan.columns) {
      if (have.has(column.name.toLowerCase())) continue;
      if (column.primaryKey) {
        throw new OpentrailError(
          "CONFIG",
          `The table "${plan.name}" exists without its key column "${column.name}". Rename or drop the old table first.`,
        );
      }
      statements.push(addColumnSql(provider, plan.name, column));
      if (column.notNull) {
        notes.push(
          `"${plan.name}.${column.name}" is added as optional, because the table already has rows. Opentrail still requires it on every new event.`,
        );
      }
      if (options.existingIndexes) continue;
      for (const index of plan.indexes) {
        if (index.columns.length === 1 && index.columns[0]?.name === column.name) {
          statements.push(indexSql(provider, plan.name, index));
        }
      }
    }
    // With the indexes known, every one that is missing, after the columns it needs.
    if (options.existingIndexes) {
      const indexes = findTable(options.existingIndexes, plan.name) ?? new Set<string>();
      for (const index of plan.indexes) {
        if (!indexes.has(index.name.toLowerCase())) statements.push(indexSql(provider, plan.name, index));
      }
    }
  }
  return { statements, notes };
}

/** Finds a table by name, case-insensitively, and returns its column or index names in lower case. */
function findTable(
  existing: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  name: string,
): Set<string> | undefined {
  if (!existing) return undefined;
  for (const [table, columns] of existing) {
    if (table.toLowerCase() === name.toLowerCase()) return new Set([...columns].map((c) => c.toLowerCase()));
  }
  return undefined;
}

/** The SQL file `opentrail generate --adapter kysely` writes. */
export function generateKyselySchema(options: Omit<KyselySchemaOptions, "existing">): string {
  const { statements } = kyselySchemaPlan(options);
  const separator = options.provider === "mssql" ? "\nGO\n\n" : ";\n\n";
  return `-- Opentrail audit log tables. Generated by \`opentrail generate --adapter kysely\`.
-- Run it once, or add it to your migrations. \`opentrail migrate\` can also apply it for you.
-- Permissions: the app's role needs INSERT and SELECT on the event table, not UPDATE.
-- Only the role that runs prune() also needs DELETE on it. The delivery, legal hold and
-- subject key tables, when you use those features, also need UPDATE.

${statements.join(separator)}${options.provider === "mssql" ? "\nGO\n" : ";\n"}`;
}
