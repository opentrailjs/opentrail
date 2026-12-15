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
import type { ActorType, FieldDef, JsonObject, Outcome } from "../index";
import { fieldColumns, fieldIndexes, mysqlKey } from "./fields";

/** The databases Opentrail's Drizzle adapter supports. */
export type DrizzleProvider = "pg" | "mysql" | "sqlite";

/** Index names, shared by the tables below and by the generated schema. */
export function indexNames(tableName: string) {
  return {
    organization: identifier(`${tableName}_organization_idx`),
    target: identifier(`${tableName}_target_idx`),
    actor: identifier(`${tableName}_actor_idx`),
    action: identifier(`${tableName}_action_idx`),
    trace: identifier(`${tableName}_trace_idx`),
    idempotencyKey: identifier(`${tableName}_idempotency_key_idx`),
  };
}

/** The Opentrail event table for Postgres. */
export function pgAuditTable(tableName = "audit_event", fields: Record<string, FieldDef> = {}) {
  const idx = indexNames(tableName);
  return pgTable(
    tableName,
    {
      id: pgText("id").primaryKey(),
      occurredAt: timestamp("occurred_at", { withTimezone: true, precision: 3, mode: "date" }).notNull(),
      action: pgText("action").notNull(),
      outcome: pgText("outcome").$type<Outcome>().notNull(),
      actorType: pgText("actor_type").$type<ActorType>().notNull(),
      actorId: pgText("actor_id").notNull(),
      actorName: pgText("actor_name"),
      onBehalfOf: pgText("on_behalf_of"),
      targetType: pgText("target_type"),
      targetId: pgText("target_id"),
      targetName: pgText("target_name"),
      organizationId: pgText("organization_id"),
      traceId: pgText("trace_id"),
      idempotencyKey: pgText("idempotency_key"),
      changes: jsonb("changes").$type<JsonObject>(),
      context: jsonb("context").$type<JsonObject>(),
      metadata: jsonb("metadata").$type<JsonObject>(),
      schemaVersion: pgInteger("schema_version").notNull().default(1),
      ...(fieldColumns("pg", fields) as Record<never, never>),
    },
    (t) => [
      ...fieldIndexes("pg", tableName, fields, t),
      pgIndex(idx.organization).on(t.organizationId, t.occurredAt.desc()),
      pgIndex(idx.target).on(t.targetType, t.targetId, t.occurredAt.desc()),
      pgIndex(idx.actor).on(t.actorId, t.occurredAt.desc()),
      pgIndex(idx.action).on(t.action, t.occurredAt.desc()),
      pgIndex(idx.trace).on(t.traceId, t.occurredAt.desc()),
      pgUniqueIndex(idx.idempotencyKey).on(t.idempotencyKey),
    ],
  );
}

/** The Opentrail event table for MySQL. Dates are stored in UTC with milliseconds. */
export function mysqlAuditTable(tableName = "audit_event", fields: Record<string, FieldDef> = {}) {
  const idx = indexNames(tableName);
  return mysqlTable(
    tableName,
    {
      id: mysqlKey("id", { length: 36 }).primaryKey(),
      occurredAt: datetime("occurred_at", { mode: "date", fsp: 3 }).notNull(),
      action: mysqlKey("action", { length: 255 }).notNull(),
      outcome: mysqlKey("outcome", { length: 16 }).$type<Outcome>().notNull(),
      actorType: mysqlKey("actor_type", { length: 16 }).$type<ActorType>().notNull(),
      actorId: mysqlKey("actor_id", { length: 255 }).notNull(),
      actorName: mysqlText("actor_name"),
      onBehalfOf: mysqlKey("on_behalf_of", { length: 255 }),
      targetType: mysqlKey("target_type", { length: 255 }),
      targetId: mysqlKey("target_id", { length: 255 }),
      targetName: mysqlText("target_name"),
      organizationId: mysqlKey("organization_id", { length: 255 }),
      traceId: mysqlKey("trace_id", { length: 255 }),
      idempotencyKey: mysqlKey("idempotency_key", { length: 255 }),
      changes: json("changes").$type<JsonObject>(),
      context: json("context").$type<JsonObject>(),
      metadata: json("metadata").$type<JsonObject>(),
      schemaVersion: mysqlInt("schema_version").notNull().default(1),
      ...(fieldColumns("mysql", fields) as Record<never, never>),
    },
    (t) => [
      ...fieldIndexes("mysql", tableName, fields, t),
      mysqlIndex(idx.organization).on(t.organizationId, t.occurredAt),
      mysqlIndex(idx.target).on(t.targetType, t.targetId, t.occurredAt),
      mysqlIndex(idx.actor).on(t.actorId, t.occurredAt),
      mysqlIndex(idx.action).on(t.action, t.occurredAt),
      mysqlIndex(idx.trace).on(t.traceId, t.occurredAt),
      mysqlUniqueIndex(idx.idempotencyKey).on(t.idempotencyKey),
    ],
  );
}

/** The Opentrail event table for SQLite (including Turso and Cloudflare D1). JSON is stored as text. */
export function sqliteAuditTable(tableName = "audit_event", fields: Record<string, FieldDef> = {}) {
  const idx = indexNames(tableName);
  return sqliteTable(
    tableName,
    {
      id: sqliteText("id").primaryKey(),
      occurredAt: sqliteInteger("occurred_at", { mode: "timestamp_ms" }).notNull(),
      action: sqliteText("action").notNull(),
      outcome: sqliteText("outcome").$type<Outcome>().notNull(),
      actorType: sqliteText("actor_type").$type<ActorType>().notNull(),
      actorId: sqliteText("actor_id").notNull(),
      actorName: sqliteText("actor_name"),
      onBehalfOf: sqliteText("on_behalf_of"),
      targetType: sqliteText("target_type"),
      targetId: sqliteText("target_id"),
      targetName: sqliteText("target_name"),
      organizationId: sqliteText("organization_id"),
      traceId: sqliteText("trace_id"),
      idempotencyKey: sqliteText("idempotency_key"),
      changes: sqliteText("changes", { mode: "json" }).$type<JsonObject>(),
      context: sqliteText("context", { mode: "json" }).$type<JsonObject>(),
      metadata: sqliteText("metadata", { mode: "json" }).$type<JsonObject>(),
      schemaVersion: sqliteInteger("schema_version").notNull().default(1),
      ...(fieldColumns("sqlite", fields) as Record<never, never>),
    },
    (t) => [
      ...fieldIndexes("sqlite", tableName, fields, t),
      sqliteIndex(idx.organization).on(t.organizationId, t.occurredAt),
      sqliteIndex(idx.target).on(t.targetType, t.targetId, t.occurredAt),
      sqliteIndex(idx.actor).on(t.actorId, t.occurredAt),
      sqliteIndex(idx.action).on(t.action, t.occurredAt),
      sqliteIndex(idx.trace).on(t.traceId, t.occurredAt),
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
) {
  switch (provider) {
    case "pg":
      return pgAuditTable(tableName, fields);
    case "mysql":
      return mysqlAuditTable(tableName, fields);
    case "sqlite":
      return sqliteAuditTable(tableName, fields);
  }
}
