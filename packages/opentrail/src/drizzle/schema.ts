import {
  datetime,
  json,
  index as mysqlIndex,
  int as mysqlInt,
  mysqlTable,
  text as mysqlText,
  uniqueIndex as mysqlUniqueIndex,
} from "drizzle-orm/mysql-core";
import {
  jsonb,
  index as pgIndex,
  integer as pgInteger,
  pgTable,
  text as pgText,
  uniqueIndex as pgUniqueIndex,
  timestamp,
} from "drizzle-orm/pg-core";
import {
  index as sqliteIndex,
  integer as sqliteInteger,
  sqliteTable,
  text as sqliteText,
  uniqueIndex as sqliteUniqueIndex,
} from "drizzle-orm/sqlite-core";
import { identifier } from "../identifier";
import { type ActorType, type ColumnNames, eventColumns, type FieldDef, type JsonObject, type Outcome } from "../index";
import { fieldColumns, fieldIndexes, mysqlKey } from "./fields";

/** The databases Opentrail's Drizzle adapter supports. */
export type DrizzleProvider = "pg" | "mysql" | "sqlite";

/**
 * The event table's column for each field, after `columns`, the renames the
 * adapter's `fields` takes: `pgAuditTable("audit_event", {}, { occurredAt: "created_at" })`.
 */
function columnsFor(fields: Record<string, FieldDef>, columns: ColumnNames): (field: string) => string {
  const map = eventColumns(fields, columns);
  return (field) => map.get(field) as string;
}

/** Index names, shared by the tables below and by the generated schema. */
export function indexNames(tableName: string) {
  return {
    organization: identifier(`${tableName}_organization_idx`),
    target: identifier(`${tableName}_target_idx`),
    actor: identifier(`${tableName}_actor_idx`),
    action: identifier(`${tableName}_action_idx`),
    trace: identifier(`${tableName}_trace_idx`),
    onBehalf: identifier(`${tableName}_on_behalf_idx`),
    idempotencyKey: identifier(`${tableName}_idempotency_key_idx`),
  };
}

/** The Opentrail event table for Postgres. */
export function pgAuditTable(
  tableName = "audit_event",
  fields: Record<string, FieldDef> = {},
  columns: ColumnNames = {},
) {
  const idx = indexNames(tableName);
  const c = columnsFor(fields, columns);
  return pgTable(
    tableName,
    {
      id: pgText(c("id")).primaryKey(),
      occurredAt: timestamp(c("occurredAt"), { withTimezone: true, precision: 3, mode: "date" }).notNull(),
      action: pgText(c("action")).notNull(),
      outcome: pgText(c("outcome")).$type<Outcome>().notNull(),
      actorType: pgText(c("actorType")).$type<ActorType>().notNull(),
      actorId: pgText(c("actorId")).notNull(),
      actorName: pgText(c("actorName")),
      onBehalfOf: pgText(c("onBehalfOf")),
      targetType: pgText(c("targetType")),
      targetId: pgText(c("targetId")),
      targetName: pgText(c("targetName")),
      organizationId: pgText(c("organizationId")),
      traceId: pgText(c("traceId")),
      idempotencyKey: pgText(c("idempotencyKey")),
      changes: jsonb(c("changes")).$type<JsonObject>(),
      context: jsonb(c("context")).$type<JsonObject>(),
      metadata: jsonb(c("metadata")).$type<JsonObject>(),
      schemaVersion: pgInteger(c("schemaVersion")).notNull().default(1),
      ...(fieldColumns("pg", fields, c) as Record<never, never>),
    },
    (t) => [
      ...fieldIndexes("pg", tableName, fields, t, c),
      pgIndex(idx.organization).on(t.organizationId, t.occurredAt.desc().nullsLast()),
      pgIndex(idx.target).on(t.targetType, t.targetId, t.occurredAt.desc().nullsLast()),
      pgIndex(idx.actor).on(t.actorId, t.occurredAt.desc().nullsLast()),
      pgIndex(idx.action).on(t.action, t.occurredAt.desc().nullsLast()),
      pgIndex(idx.trace).on(t.traceId, t.occurredAt.desc().nullsLast()),
      pgIndex(idx.onBehalf).on(t.onBehalfOf, t.occurredAt.desc().nullsLast()),
      pgUniqueIndex(idx.idempotencyKey).on(t.idempotencyKey),
    ],
  );
}

/** The Opentrail event table for MySQL. Dates are stored in UTC with milliseconds. */
export function mysqlAuditTable(
  tableName = "audit_event",
  fields: Record<string, FieldDef> = {},
  columns: ColumnNames = {},
) {
  const idx = indexNames(tableName);
  const c = columnsFor(fields, columns);
  return mysqlTable(
    tableName,
    {
      id: mysqlKey(c("id"), { length: 36 }).primaryKey(),
      occurredAt: datetime(c("occurredAt"), { mode: "date", fsp: 3 }).notNull(),
      action: mysqlKey(c("action"), { length: 255 }).notNull(),
      outcome: mysqlKey(c("outcome"), { length: 16 }).$type<Outcome>().notNull(),
      actorType: mysqlKey(c("actorType"), { length: 16 }).$type<ActorType>().notNull(),
      actorId: mysqlKey(c("actorId"), { length: 255 }).notNull(),
      actorName: mysqlText(c("actorName")),
      onBehalfOf: mysqlKey(c("onBehalfOf"), { length: 255 }),
      targetType: mysqlKey(c("targetType"), { length: 255 }),
      targetId: mysqlKey(c("targetId"), { length: 255 }),
      targetName: mysqlText(c("targetName")),
      organizationId: mysqlKey(c("organizationId"), { length: 255 }),
      traceId: mysqlKey(c("traceId"), { length: 255 }),
      idempotencyKey: mysqlKey(c("idempotencyKey"), { length: 255 }),
      changes: json(c("changes")).$type<JsonObject>(),
      context: json(c("context")).$type<JsonObject>(),
      metadata: json(c("metadata")).$type<JsonObject>(),
      schemaVersion: mysqlInt(c("schemaVersion")).notNull().default(1),
      ...(fieldColumns("mysql", fields, c) as Record<never, never>),
    },
    (t) => [
      ...fieldIndexes("mysql", tableName, fields, t, c),
      mysqlIndex(idx.organization).on(t.organizationId, t.occurredAt),
      mysqlIndex(idx.target).on(t.targetType, t.targetId, t.occurredAt),
      mysqlIndex(idx.actor).on(t.actorId, t.occurredAt),
      mysqlIndex(idx.action).on(t.action, t.occurredAt),
      mysqlIndex(idx.trace).on(t.traceId, t.occurredAt),
      mysqlIndex(idx.onBehalf).on(t.onBehalfOf, t.occurredAt),
      mysqlUniqueIndex(idx.idempotencyKey).on(t.idempotencyKey),
    ],
  );
}

/** The Opentrail event table for SQLite (including Turso and Cloudflare D1). JSON is stored as text. */
export function sqliteAuditTable(
  tableName = "audit_event",
  fields: Record<string, FieldDef> = {},
  columns: ColumnNames = {},
) {
  const idx = indexNames(tableName);
  const c = columnsFor(fields, columns);
  return sqliteTable(
    tableName,
    {
      id: sqliteText(c("id")).primaryKey(),
      occurredAt: sqliteInteger(c("occurredAt"), { mode: "timestamp_ms" }).notNull(),
      action: sqliteText(c("action")).notNull(),
      outcome: sqliteText(c("outcome")).$type<Outcome>().notNull(),
      actorType: sqliteText(c("actorType")).$type<ActorType>().notNull(),
      actorId: sqliteText(c("actorId")).notNull(),
      actorName: sqliteText(c("actorName")),
      onBehalfOf: sqliteText(c("onBehalfOf")),
      targetType: sqliteText(c("targetType")),
      targetId: sqliteText(c("targetId")),
      targetName: sqliteText(c("targetName")),
      organizationId: sqliteText(c("organizationId")),
      traceId: sqliteText(c("traceId")),
      idempotencyKey: sqliteText(c("idempotencyKey")),
      changes: sqliteText(c("changes"), { mode: "json" }).$type<JsonObject>(),
      context: sqliteText(c("context"), { mode: "json" }).$type<JsonObject>(),
      metadata: sqliteText(c("metadata"), { mode: "json" }).$type<JsonObject>(),
      schemaVersion: sqliteInteger(c("schemaVersion")).notNull().default(1),
      ...(fieldColumns("sqlite", fields, c) as Record<never, never>),
    },
    (t) => [
      ...fieldIndexes("sqlite", tableName, fields, t, c),
      sqliteIndex(idx.organization).on(t.organizationId, t.occurredAt),
      sqliteIndex(idx.target).on(t.targetType, t.targetId, t.occurredAt),
      sqliteIndex(idx.actor).on(t.actorId, t.occurredAt),
      sqliteIndex(idx.action).on(t.action, t.occurredAt),
      sqliteIndex(idx.trace).on(t.traceId, t.occurredAt),
      sqliteIndex(idx.onBehalf).on(t.onBehalfOf, t.occurredAt),
      sqliteUniqueIndex(idx.idempotencyKey).on(t.idempotencyKey),
    ],
  );
}

export type PgAuditTable = ReturnType<typeof pgAuditTable>;
export type MysqlAuditTable = ReturnType<typeof mysqlAuditTable>;
export type SqliteAuditTable = ReturnType<typeof sqliteAuditTable>;

/** The Opentrail event table for a provider, with any plugin columns. */
export function auditTable(
  provider: DrizzleProvider,
  tableName = "audit_event",
  fields: Record<string, FieldDef> = {},
  columns: ColumnNames = {},
) {
  switch (provider) {
    case "pg":
      return pgAuditTable(tableName, fields, columns);
    case "mysql":
      return mysqlAuditTable(tableName, fields, columns);
    case "sqlite":
      return sqliteAuditTable(tableName, fields, columns);
  }
}
