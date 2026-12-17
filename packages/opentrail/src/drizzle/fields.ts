import {
  customType,
  datetime,
  double,
  boolean as mysqlBoolean,
  index as mysqlIndex,
  json as mysqlJson,
  mysqlTable,
  text as mysqlText,
} from "drizzle-orm/mysql-core";
import {
  doublePrecision,
  jsonb,
  boolean as pgBoolean,
  index as pgIndex,
  pgTable,
  text as pgText,
  timestamp,
} from "drizzle-orm/pg-core";
import { integer, real, index as sqliteIndex, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { identifier } from "../identifier";
import { columnOf, type FieldDef, type TableDef } from "../index";
import type { DrizzleProvider } from "./schema";

// biome-ignore lint/suspicious/noExplicitAny: column builders differ per dialect.
type AnyColumn = any;

/**
 * A MySQL key column that compares exactly. MySQL's default collation ignores
 * case, which would make organization "org_a" match "ORG_A" and two
 * idempotency keys collide. Drizzle has no collation option, so this is a
 * custom type; `opentrail generate` writes the same one into the schema.
 */
export const mysqlKey = customType<{ data: string; driverData: string; config: { length: number } }>({
  dataType: (config) => `varchar(${config?.length ?? 255}) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`,
});

/** A Drizzle column for a plugin field, with the same types the generated schema uses. */
export function fieldColumn(
  provider: DrizzleProvider,
  name: string,
  def: FieldDef,
  primaryKey = false,
  col = columnOf(name, def),
): AnyColumn {
  let c: AnyColumn;
  if (provider === "pg") {
    c =
      def.type === "string"
        ? pgText(col)
        : def.type === "number"
          ? doublePrecision(col)
          : def.type === "boolean"
            ? pgBoolean(col)
            : def.type === "date"
              ? timestamp(col, { withTimezone: true, precision: 3, mode: "date" })
              : jsonb(col);
  } else if (provider === "mysql") {
    c =
      def.type === "string"
        ? // MySQL can only index a short string; others may be long, such as a hold's reason.
          primaryKey || def.index
          ? mysqlKey(col, { length: 255 })
          : mysqlText(col)
        : def.type === "number"
          ? double(col)
          : def.type === "boolean"
            ? mysqlBoolean(col)
            : def.type === "date"
              ? datetime(col, { mode: "date", fsp: 3 })
              : mysqlJson(col);
  } else {
    c =
      def.type === "string"
        ? sqliteText(col)
        : def.type === "number"
          ? real(col)
          : def.type === "boolean"
            ? integer(col, { mode: "boolean" })
            : def.type === "date"
              ? integer(col, { mode: "timestamp_ms" })
              : sqliteText(col, { mode: "json" });
  }
  if (primaryKey) return c.primaryKey();
  return def.required ? c.notNull() : c;
}

/** Columns for plugin fields. `col` gives each its column, such as the event table's after the adapter's `fields`. */
export function fieldColumns(
  provider: DrizzleProvider,
  fields: Record<string, FieldDef>,
  col: (name: string) => string = (name) => columnOf(name, fields[name]),
): Record<string, AnyColumn> {
  return Object.fromEntries(
    Object.entries(fields).map(([name, def]) => [name, fieldColumn(provider, name, def, false, col(name))]),
  );
}

/** Indexes for the fields marked `index`, named `<table>_<column>_idx` (see `identifier`). */
export function fieldIndexes(
  provider: DrizzleProvider,
  table: string,
  fields: Record<string, FieldDef>,
  t: Record<string, AnyColumn>,
  col: (name: string) => string = (name) => columnOf(name, fields[name]),
): AnyColumn[] {
  const index = provider === "pg" ? pgIndex : provider === "mysql" ? mysqlIndex : sqliteIndex;
  return Object.entries(fields)
    .filter(([, def]) => def.index)
    .map(([name]) => index(identifier(`${table}_${col(name)}_idx`)).on(t[name]));
}

/** A Drizzle table for a plugin table. */
export function pluginTable(provider: DrizzleProvider, name: string, def: TableDef): AnyColumn {
  const columns = Object.fromEntries(
    Object.entries(def.fields).map(([field, fd]) => [
      field,
      fieldColumn(provider, field, fd, field === def.primaryKey),
    ]),
  );
  const make = provider === "pg" ? pgTable : provider === "mysql" ? mysqlTable : sqliteTable;
  return (make as AnyColumn)(name, columns, (t: Record<string, AnyColumn>) =>
    fieldIndexes(provider, name, def.fields, t),
  );
}
