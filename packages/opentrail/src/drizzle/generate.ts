/**
 * Writes the Drizzle schema for the Opentrail event table as TypeScript source,
 * for the app's own schema folder. It imports nothing from drizzle-orm, so
 * the CLI can use it without loading the app's database driver.
 */

import { OpentrailError } from "../errors";
import { identifier, TABLE_NAME_PATTERN } from "../identifier";
import { type ColumnNames, camelName, columnOf, eventColumns } from "../schema";
import type { FieldDef, OpentrailSchema } from "../types";

export type GenerateProvider = "pg" | "mysql" | "sqlite";

export interface GenerateDrizzleSchemaOptions {
  provider: GenerateProvider;
  /** Table name. Default `audit_event`. */
  tableName?: string;
  /** Name of the exported table variable. Default `auditEvent`. */
  exportName?: string;
  /** Plugin columns and tables to add, from `opentrailSchema(options)`. */
  schema?: Partial<OpentrailSchema>;
  /** Renamed columns of the event table, the adapter's `fields`. */
  fields?: ColumnNames;
}

/** A field's column. */
type Col = (field: string) => string;

const BUILDERS: Record<GenerateProvider, Record<FieldDef["type"], string>> = {
  pg: { string: "text", number: "doublePrecision", boolean: "boolean", date: "timestamp", json: "jsonb" },
  mysql: { string: "opentrailKey", number: "double", boolean: "boolean", date: "datetime", json: "json" },
  sqlite: { string: "text", number: "real", boolean: "integer", date: "integer", json: "text" },
};

function fieldSource(
  provider: GenerateProvider,
  name: string,
  def: FieldDef,
  primaryKey = false,
  column = columnOf(name, def),
): string {
  const col = JSON.stringify(column);
  const args: Record<GenerateProvider, Partial<Record<FieldDef["type"], string>>> = {
    pg: { date: `${col}, { withTimezone: true, precision: 3, mode: "date" }` },
    mysql: { string: `${col}, { length: 255 }`, date: `${col}, { mode: "date", fsp: 3 }` },
    sqlite: {
      boolean: `${col}, { mode: "boolean" }`,
      date: `${col}, { mode: "timestamp_ms" }`,
      json: `${col}, { mode: "json" }`,
    },
  };
  const tail = primaryKey ? ".primaryKey()" : def.required ? ".notNull()" : "";
  // MySQL can only index a short string; others may be long, such as a hold's reason.
  if (provider === "mysql" && def.type === "string" && !primaryKey && !def.index) return `${name}: text(${col})${tail}`;
  return `${name}: ${BUILDERS[provider][def.type]}(${args[provider][def.type] ?? col})${tail}`;
}

function indexSources(
  table: string,
  fields: Record<string, FieldDef>,
  col: Col = (name) => columnOf(name, fields[name]),
): string[] {
  return Object.entries(fields)
    .filter(([, def]) => def.index)
    .map(([name]) => `index("${identifier(`${table}_${col(name)}_idx`)}").on(t.${name})`);
}

const TABLE_FN: Record<GenerateProvider, string> = { pg: "pgTable", mysql: "mysqlTable", sqlite: "sqliteTable" };
const CORE_IMPORTS: Record<GenerateProvider, string[]> = {
  pg: ["index", "integer", "jsonb", "pgTable", "text", "timestamp", "uniqueIndex"],
  mysql: ["customType", "datetime", "index", "int", "json", "mysqlTable", "text", "uniqueIndex"],
  sqlite: ["index", "integer", "sqliteTable", "text", "uniqueIndex"],
};

function importLine(provider: GenerateProvider, schema: Partial<OpentrailSchema>): string {
  const names = new Set(CORE_IMPORTS[provider]);
  for (const def of Object.values(schema.fields ?? {})) names.add(BUILDERS[provider][def.type]);
  for (const table of Object.values(schema.tables ?? {})) {
    names.add(TABLE_FN[provider]);
    for (const def of Object.values(table.fields)) names.add(BUILDERS[provider][def.type]);
  }
  // Defined in the file itself, not imported.
  names.delete("opentrailKey");
  const sorted = [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : 1));
  const from = provider === "pg" ? "pg-core" : provider === "mysql" ? "mysql-core" : "sqlite-core";
  return `import { ${sorted.join(", ")} } from "drizzle-orm/${from}";`;
}

function extraColumns(provider: GenerateProvider, schema: Partial<OpentrailSchema>, c: Col): string {
  return Object.entries(schema.fields ?? {})
    .map(([name, def]) => `\n    ${fieldSource(provider, name, def, false, c(name))},`)
    .join("");
}

function extraIndexes(table: string, schema: Partial<OpentrailSchema>, c: Col): string {
  return indexSources(table, schema.fields ?? {}, c)
    .map((line) => `\n    ${line},`)
    .join("");
}

function pluginTables(provider: GenerateProvider, schema: Partial<OpentrailSchema>): string {
  return Object.entries(schema.tables ?? {})
    .map(([name, def]) => {
      const columns = Object.entries(def.fields)
        .map(([field, fd]) => `    ${fieldSource(provider, field, fd, field === def.primaryKey)},`)
        .join("\n");
      const indexes = indexSources(name, def.fields);
      const tail = indexes.length > 0 ? `,\n  (t) => [\n${indexes.map((l) => `    ${l},`).join("\n")}\n  ]` : "";
      return `
// Added by a plugin.
export const ${camelName(name)} = ${TABLE_FN[provider]}(
  "${name}",
  {
${columns}
  }${tail},
);
`;
    })
    .join("");
}

/**
 * MySQL's default collation compares text ignoring case, which would make
 * organization "org_a" match "ORG_A" and two idempotency keys collide. Drizzle
 * has no collation option, so the MySQL schema defines a column type with a
 * binary collation, the same one the adapter's own tables use.
 */
const MYSQL_KEY = [
  "",
  '/** A key column that compares exactly. MySQL\'s default collation would match "org_a" to "ORG_A". */',
  "const opentrailKey = customType<{ data: string; driverData: string; config: { length: number } }>({",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: this is source code for the generated file.
  "  dataType: (config) => `varchar(${config?.length ?? 255}) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`,",
  "});",
].join("\n");

const EXPORT_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const HEADER = `// Opentrail audit log table. Generated by \`opentrail generate\`.
// Add this file to your Drizzle schema, then create a migration with drizzle-kit.
// Permissions: the app's role needs INSERT and SELECT on the event table, not UPDATE.
// Only the role that runs prune() also needs DELETE on it. The delivery, legal hold and
// subject key tables, when you use those features, also need UPDATE.`;

function pg(t: string, v: string, x: Partial<OpentrailSchema>, c: Col): string {
  const q = (field: string) => JSON.stringify(c(field));
  return `${HEADER}
${importLine("pg", x)}

export const ${v} = pgTable(
  "${t}",
  {
    id: text(${q("id")}).primaryKey(),
    occurredAt: timestamp(${q("occurredAt")}, { withTimezone: true, precision: 3, mode: "date" }).notNull(),
    action: text(${q("action")}).notNull(),
    outcome: text(${q("outcome")}).$type<"success" | "failure">().notNull(),
    actorType: text(${q("actorType")}).$type<"user" | "system" | "api_key" | "agent">().notNull(),
    actorId: text(${q("actorId")}).notNull(),
    actorName: text(${q("actorName")}),
    onBehalfOf: text(${q("onBehalfOf")}),
    targetType: text(${q("targetType")}),
    targetId: text(${q("targetId")}),
    targetName: text(${q("targetName")}),
    organizationId: text(${q("organizationId")}),
    traceId: text(${q("traceId")}),
    idempotencyKey: text(${q("idempotencyKey")}),
    changes: jsonb(${q("changes")}),
    context: jsonb(${q("context")}),
    metadata: jsonb(${q("metadata")}),
    schemaVersion: integer(${q("schemaVersion")}).notNull().default(1),${extraColumns("pg", x, c)}
  },
  (t) => [
    index("${identifier(`${t}_organization_idx`)}").on(t.organizationId, t.occurredAt.desc().nullsLast()),
    index("${identifier(`${t}_target_idx`)}").on(t.targetType, t.targetId, t.occurredAt.desc().nullsLast()),
    index("${identifier(`${t}_actor_idx`)}").on(t.actorId, t.occurredAt.desc().nullsLast()),
    index("${identifier(`${t}_action_idx`)}").on(t.action, t.occurredAt.desc().nullsLast()),
    index("${identifier(`${t}_trace_idx`)}").on(t.traceId, t.occurredAt.desc().nullsLast()),
    index("${identifier(`${t}_on_behalf_idx`)}").on(t.onBehalfOf, t.occurredAt.desc().nullsLast()),
    uniqueIndex("${identifier(`${t}_idempotency_key_idx`)}").on(t.idempotencyKey),${extraIndexes(t, x, c)}
  ],
);
${pluginTables("pg", x)}`;
}

function mysql(t: string, v: string, x: Partial<OpentrailSchema>, c: Col): string {
  const q = (field: string) => JSON.stringify(c(field));
  return `${HEADER}
${importLine("mysql", x)}
${MYSQL_KEY}

export const ${v} = mysqlTable(
  "${t}",
  {
    id: opentrailKey(${q("id")}, { length: 36 }).primaryKey(),
    occurredAt: datetime(${q("occurredAt")}, { mode: "date", fsp: 3 }).notNull(),
    action: opentrailKey(${q("action")}, { length: 255 }).notNull(),
    outcome: opentrailKey(${q("outcome")}, { length: 16 }).$type<"success" | "failure">().notNull(),
    actorType: opentrailKey(${q("actorType")}, { length: 16 }).$type<"user" | "system" | "api_key" | "agent">().notNull(),
    actorId: opentrailKey(${q("actorId")}, { length: 255 }).notNull(),
    actorName: text(${q("actorName")}),
    onBehalfOf: opentrailKey(${q("onBehalfOf")}, { length: 255 }),
    targetType: opentrailKey(${q("targetType")}, { length: 255 }),
    targetId: opentrailKey(${q("targetId")}, { length: 255 }),
    targetName: text(${q("targetName")}),
    organizationId: opentrailKey(${q("organizationId")}, { length: 255 }),
    traceId: opentrailKey(${q("traceId")}, { length: 255 }),
    idempotencyKey: opentrailKey(${q("idempotencyKey")}, { length: 255 }),
    changes: json(${q("changes")}),
    context: json(${q("context")}),
    metadata: json(${q("metadata")}),
    schemaVersion: int(${q("schemaVersion")}).notNull().default(1),${extraColumns("mysql", x, c)}
  },
  (t) => [
    index("${identifier(`${t}_organization_idx`)}").on(t.organizationId, t.occurredAt),
    index("${identifier(`${t}_target_idx`)}").on(t.targetType, t.targetId, t.occurredAt),
    index("${identifier(`${t}_actor_idx`)}").on(t.actorId, t.occurredAt),
    index("${identifier(`${t}_action_idx`)}").on(t.action, t.occurredAt),
    index("${identifier(`${t}_trace_idx`)}").on(t.traceId, t.occurredAt),
    index("${identifier(`${t}_on_behalf_idx`)}").on(t.onBehalfOf, t.occurredAt),
    uniqueIndex("${identifier(`${t}_idempotency_key_idx`)}").on(t.idempotencyKey),${extraIndexes(t, x, c)}
  ],
);
${pluginTables("mysql", x)}`;
}

function sqlite(t: string, v: string, x: Partial<OpentrailSchema>, c: Col): string {
  const q = (field: string) => JSON.stringify(c(field));
  return `${HEADER}
${importLine("sqlite", x)}

export const ${v} = sqliteTable(
  "${t}",
  {
    id: text(${q("id")}).primaryKey(),
    occurredAt: integer(${q("occurredAt")}, { mode: "timestamp_ms" }).notNull(),
    action: text(${q("action")}).notNull(),
    outcome: text(${q("outcome")}).$type<"success" | "failure">().notNull(),
    actorType: text(${q("actorType")}).$type<"user" | "system" | "api_key" | "agent">().notNull(),
    actorId: text(${q("actorId")}).notNull(),
    actorName: text(${q("actorName")}),
    onBehalfOf: text(${q("onBehalfOf")}),
    targetType: text(${q("targetType")}),
    targetId: text(${q("targetId")}),
    targetName: text(${q("targetName")}),
    organizationId: text(${q("organizationId")}),
    traceId: text(${q("traceId")}),
    idempotencyKey: text(${q("idempotencyKey")}),
    changes: text(${q("changes")}, { mode: "json" }),
    context: text(${q("context")}, { mode: "json" }),
    metadata: text(${q("metadata")}, { mode: "json" }),
    schemaVersion: integer(${q("schemaVersion")}).notNull().default(1),${extraColumns("sqlite", x, c)}
  },
  (t) => [
    index("${identifier(`${t}_organization_idx`)}").on(t.organizationId, t.occurredAt),
    index("${identifier(`${t}_target_idx`)}").on(t.targetType, t.targetId, t.occurredAt),
    index("${identifier(`${t}_actor_idx`)}").on(t.actorId, t.occurredAt),
    index("${identifier(`${t}_action_idx`)}").on(t.action, t.occurredAt),
    index("${identifier(`${t}_trace_idx`)}").on(t.traceId, t.occurredAt),
    index("${identifier(`${t}_on_behalf_idx`)}").on(t.onBehalfOf, t.occurredAt),
    uniqueIndex("${identifier(`${t}_idempotency_key_idx`)}").on(t.idempotencyKey),${extraIndexes(t, x, c)}
  ],
);
${pluginTables("sqlite", x)}`;
}

/** Returns the schema file's source for the given database. */
export function generateDrizzleSchema(options: GenerateDrizzleSchemaOptions): string {
  const tableName = options.tableName ?? "audit_event";
  const exportName = options.exportName ?? "auditEvent";
  if (!TABLE_NAME_PATTERN.test(tableName)) {
    throw new OpentrailError("CONFIG", `Invalid table name "${tableName}". Use letters, digits and underscores.`);
  }
  if (!EXPORT_NAME_PATTERN.test(exportName)) {
    throw new OpentrailError("CONFIG", `Invalid export name "${exportName}".`);
  }
  const schema = options.schema ?? {};
  for (const name of Object.keys(schema.tables ?? {})) {
    if (!TABLE_NAME_PATTERN.test(name)) throw new OpentrailError("CONFIG", `Invalid table name "${name}".`);
    if (camelName(name) === exportName || name === tableName) {
      throw new OpentrailError("CONFIG", `The plugin table "${name}" has the same name as the event table.`);
    }
  }
  const columns = eventColumns(schema.fields ?? {}, options.fields);
  const c = (field: string) => columns.get(field) as string;
  switch (options.provider) {
    case "pg":
      return pg(tableName, exportName, schema, c);
    case "mysql":
      return mysql(tableName, exportName, schema, c);
    case "sqlite":
      return sqlite(tableName, exportName, schema, c);
    default:
      throw new OpentrailError(
        "CONFIG",
        `Unknown provider "${String(options.provider)}". Use "pg", "mysql" or "sqlite".`,
      );
  }
}
