import { type CheckpointField, checkpointTable, DEFAULT_CHECKPOINT_TABLE } from "./checkpoint-config";
import { OpentrailError } from "./errors";
import { MAX_IDENTIFIER, TABLE_NAME_PATTERN } from "./identifier";
import { DEFAULT_KEY_TABLE, type SubjectKeyField, subjectKeyTable } from "./personal-data-config";
import type { OpentrailPlugin } from "./plugin";
import {
  DEFAULT_HOLD_TABLE,
  DEFAULT_RETENTION_TABLE,
  type HoldField,
  holdTable,
  type RetentionField,
  retentionTable,
} from "./retention-config";
import type { FieldDef, FieldValue, OpentrailSchema, TableDef } from "./types";

/** The delivery mark table's name when `delivery.tableName` isn't set. */
export const DEFAULT_DELIVERY_TABLE = "audit_delivery";
export const DEFAULT_DEAD_LETTER_TABLE = "audit_dead_letter";

const FIELD_NAME_PATTERN = /^[a-z][A-Za-z0-9]*$/;
const FIELD_TYPES: readonly FieldDef["type"][] = ["string", "number", "boolean", "date", "json"];

/** The event table's own fields. A plugin column can't reuse one of these names. */
const EVENT_FIELDS = new Set([
  "id",
  "occurredAt",
  "action",
  "outcome",
  "actorType",
  "actorId",
  "actorName",
  "onBehalfOf",
  "targetType",
  "targetId",
  "targetName",
  "organizationId",
  "traceId",
  "idempotencyKey",
  "changes",
  "context",
  "metadata",
  "schemaVersion",
  "fields",
]);

/** `nextAttemptAt` -> `next_attempt_at`, the column name for a field. */
export function columnName(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** The event table's own columns, by field name, in the order adapters create them. */
export const EVENT_COLUMN_FIELDS = [
  "id",
  "occurredAt",
  "action",
  "outcome",
  "actorType",
  "actorId",
  "actorName",
  "onBehalfOf",
  "targetType",
  "targetId",
  "targetName",
  "organizationId",
  "traceId",
  "idempotencyKey",
  "changes",
  "context",
  "metadata",
  "schemaVersion",
] as const;

/** A field of the event table's own. */
export type EventColumnField = (typeof EVENT_COLUMN_FIELDS)[number];

/** Renamed columns by field name, as Better Auth's `fields`: `{ occurredAt: "created_at" }`. */
export type ColumnNames<F extends string = string> = { readonly [K in F]?: string };

/** A field's column: its `columnName`, else its name in snake_case. */
export function columnOf(name: string, def?: Pick<FieldDef, "columnName">): string {
  return def?.columnName ?? columnName(name);
}

function checkColumnName(owner: string, field: string, column: unknown): void {
  if (typeof column !== "string" || !TABLE_NAME_PATTERN.test(column)) {
    throw new OpentrailError(
      "CONFIG",
      `${owner}: field "${field}" has an invalid column name "${String(column)}". Use letters, digits and underscores, not starting with a digit.`,
    );
  }
  if (column.length > MAX_IDENTIFIER) {
    throw new OpentrailError(
      "CONFIG",
      `${owner}: field "${field}" has a column name of ${column.length} characters. Use at most ${MAX_IDENTIFIER}, as Postgres keeps.`,
    );
  }
}

/** Checks renames: each names a field the table has, and a valid column. */
function checkRenames(owner: string, renames: ColumnNames, has: (field: string) => boolean, table: string): void {
  for (const [field, column] of Object.entries(renames)) {
    if (!has(field)) throw new OpentrailError("CONFIG", `${owner}: "${field}" is not a field of ${table}.`);
    checkColumnName(owner, field, column);
  }
}

/** Field -> column, refusing two fields on one column. MySQL and SQL Server compare column names ignoring case. */
function columnMap(owner: string, columns: [string, string][]): Map<string, string> {
  const map = new Map<string, string>();
  const taken = new Map<string, string>();
  for (const [field, column] of columns) {
    const other = taken.get(column.toLowerCase());
    if (other !== undefined) {
      throw new OpentrailError("CONFIG", `${owner}: "${other}" and "${field}" both use the column "${column}".`);
    }
    taken.set(column.toLowerCase(), field);
    map.set(field, column);
  }
  return map;
}

const own = (renames: ColumnNames, field: string) =>
  Object.hasOwn(renames, field) ? (renames as Record<string, string>)[field] : undefined;

/**
 * The event table's column for each field, its own and the plugins', after
 * the adapter's `fields`. A plugin field's `columnName` comes next, then the
 * snake_case name. Refuses a rename of a field the table doesn't have, a
 * column name that isn't valid, and two fields on one column.
 */
export function eventColumns(
  pluginFields: Readonly<Record<string, FieldDef>> = {},
  renames: ColumnNames = {},
): Map<string, string> {
  checkRenames(
    "The adapter's fields",
    renames,
    (field) => (EVENT_COLUMN_FIELDS as readonly string[]).includes(field) || Object.hasOwn(pluginFields, field),
    "the event table",
  );
  return columnMap("The event table", [
    ...EVENT_COLUMN_FIELDS.map((field): [string, string] => [field, own(renames, field) ?? columnName(field)]),
    ...Object.entries(pluginFields).map(([field, def]): [string, string] => [
      field,
      own(renames, field) ?? columnOf(field, def),
    ]),
  ]);
}

/** The table with its `fields` renames as each field's `columnName`. */
function renamed(owner: string, def: TableDef, renames: ColumnNames | undefined): TableDef {
  if (!renames || !def?.fields) return def;
  checkRenames(owner, renames, (field) => Object.hasOwn(def.fields, field), "the table");
  return {
    ...def,
    fields: Object.fromEntries(
      Object.entries(def.fields).map(([field, fd]) => {
        const column = own(renames, field);
        return [field, column === undefined ? fd : { ...fd, columnName: column }];
      }),
    ),
  };
}

/** `audit_delivery` -> `auditDelivery`, the variable name for a table. */
export function camelName(table: string): string {
  const name = table.replace(/_+([A-Za-z0-9])/g, (_, c: string) => c.toUpperCase()).replace(/_/g, "");
  return name.charAt(0).toLowerCase() + name.slice(1);
}

/** The table the rate limit keeps its counts in, with `rateLimit: { storage: "database" }`. */
export const DEFAULT_RATE_LIMIT_TABLE = "audit_rate_limit";

/** One count of the rate limit: a client's requests to one route in the current window. */
export function rateLimitTable() {
  return {
    primaryKey: "key",
    fields: {
      /** The client's IP, an IPv6 address's /64, and the route. */
      key: { type: "string", required: true },
      /** Requests counted in this window. */
      count: { type: "number", required: true },
      /** When the window ends and the count starts again. */
      resetAt: { type: "date", required: true },
      /** New on every write, so two servers counting at once don't lose a request. */
      token: { type: "string" },
    },
  } satisfies TableDef;
}

/**
 * The delivery mark table: one row per sink, holding how far it has sent.
 * `recent` keeps the ids sent within the re-read window, so an event that
 * commits a little late is still sent, once. `failedBatch` keeps the ids of a
 * batch that failed, so it is sent again just as it was.
 */
export function deliveryTable() {
  return {
    primaryKey: "sinkId",
    fields: {
      sinkId: { type: "string", required: true },
      /** The highest event id sent so far. Empty until the first send. */
      position: { type: "string" },
      recent: { type: "json", required: true },
      /** The ids of the batch whose send failed, sent again just as they were. Empty once a send works. */
      failedBatch: { type: "json" },
      /** Failed tries in a row. */
      attempts: { type: "number", required: true },
      nextAttemptAt: { type: "date" },
      lastError: { type: "string" },
      updatedAt: { type: "date", required: true },
      /** New on every write by the process sending to this sink, so only one process sends to it at a time. */
      leaseToken: { type: "string" },
      /** Until when that process has the sink. Empty when no process has it. */
      leaseUntil: { type: "date" },
    },
  } satisfies TableDef;
}

/**
 * The dead letter table: one row for each event a sink passed over because
 * its receiver refused it for good, with `onRejected: "skip"`. It holds the
 * event id, not the event, so erasing a person's data reaches it too.
 */
export function deadLetterTable() {
  return {
    primaryKey: "id",
    fields: {
      /** `<sink id>:<event id>`. */
      id: { type: "string", required: true },
      sinkId: { type: "string", required: true },
      eventId: { type: "string", required: true },
      /** Why the receiver refused the event. */
      error: { type: "string", required: true },
      skippedAt: { type: "date", required: true },
      /** When `redeliver()` last sent the event. */
      resentAt: { type: "date" },
    },
  } satisfies TableDef;
}

/** The delivery mark table's fields, for `delivery.fields`. */
export type DeliveryField = keyof ReturnType<typeof deliveryTable>["fields"];
/** The dead letter table's fields, for `delivery.deadLetterFields`. */
export type DeadLetterField = keyof ReturnType<typeof deadLetterTable>["fields"];
/** The rate limit table's fields, for `rateLimit.fields`. */
export type RateLimitField = keyof ReturnType<typeof rateLimitTable>["fields"];

function checkField(owner: string, name: string, def: FieldDef): void {
  if (!FIELD_NAME_PATTERN.test(name)) {
    throw new OpentrailError(
      "CONFIG",
      `${owner}: field "${name}" must be camelCase, starting with a lower-case letter.`,
    );
  }
  if (!def || !FIELD_TYPES.includes(def.type)) {
    throw new OpentrailError("CONFIG", `${owner}: field "${name}" needs a type: ${FIELD_TYPES.join(", ")}.`);
  }
  if (def.columnName !== undefined) checkColumnName(owner, name, def.columnName);
}

export interface SchemaOptions {
  plugins?: readonly OpentrailPlugin[];
  /** The delivery mark table, and the dead letter table when a sink has `onRejected: "skip"`. */
  delivery?: {
    tableName?: string;
    fields?: ColumnNames<DeliveryField>;
    deadLetterTableName?: string;
    deadLetterFields?: ColumnNames<DeadLetterField>;
  };
  /** Adds the checkpoint table. */
  checkpoints?: { tableName?: string; fields?: ColumnNames<CheckpointField> };
  /** Adds the legal hold table, and with checkpoints on, the retention record table. */
  retention?: {
    tableName?: string;
    fields?: ColumnNames<RetentionField>;
    holdTableName?: string;
    holdFields?: ColumnNames<HoldField>;
  };
  /** Adds the table of personal data keys. */
  personalData?: { tableName?: string; fields?: ColumnNames<SubjectKeyField> };
  /** Adds the rate limit's table with `storage: "database"`, unless `customStorage` is set. */
  rateLimit?: {
    storage?: "memory" | "database";
    tableName?: string;
    fields?: ColumnNames<RateLimitField>;
    customStorage?: unknown;
  };
}

/**
 * Everything the plugins add to the database: extra event columns from
 * `schema`, tables from `tables`, the delivery mark table when a plugin
 * has a `sink`, the dead letter table when a sink has `onRejected: "skip"`, the checkpoint table when `checkpoints` is set, and the legal
 * hold and retention record tables when `retention` is set, the personal
 * data key table when `personalData` is set, and the rate limit table with
 * `rateLimit: { storage: "database" }`. The CLI writes
 * these; adapters get them through `configure`.
 */
export function opentrailSchema(options: SchemaOptions): OpentrailSchema {
  const fields: Record<string, FieldDef> = {};
  const tables: Record<string, TableDef> = {};
  const owners = new Map<string, string>();
  const addTable = (owner: string, name: string, given: TableDef, renames?: ColumnNames) => {
    if (!TABLE_NAME_PATTERN.test(name)) {
      throw new OpentrailError(
        "CONFIG",
        `${owner}: invalid table name "${name}". Use letters, digits and underscores.`,
      );
    }
    const other = owners.get(name);
    if (other) throw new OpentrailError("CONFIG", `${owner} and ${other} both add a table named "${name}".`);
    if (!given?.fields || !Object.hasOwn(given.fields, given.primaryKey)) {
      throw new OpentrailError("CONFIG", `${owner}: table "${name}" needs a primaryKey that is one of its fields.`);
    }
    const where = `${owner}, table "${name}"`;
    const def = renamed(where, given, renames);
    for (const [field, fd] of Object.entries(def.fields)) checkField(where, field, fd);
    columnMap(
      where,
      Object.entries(def.fields).map(([field, fd]): [string, string] => [field, columnOf(field, fd)]),
    );
    owners.set(name, owner);
    tables[name] = def;
  };

  // Sink ids by their lower case form: MySQL and SQL Server may compare the
  // delivery table's keys ignoring case, and two such sinks would share one mark.
  const ids = new Map<string, string>();
  let sinks = 0;
  let skipping = 0;
  for (const p of options.plugins ?? []) {
    const owner = `Plugin "${p.id}"`;
    for (const [name, def] of Object.entries(p.schema ?? {})) {
      checkField(owner, name, def);
      if (EVENT_FIELDS.has(name)) throw new OpentrailError("CONFIG", `${owner}: "${name}" is already an event field.`);
      if (Object.hasOwn(fields, name)) {
        throw new OpentrailError("CONFIG", `${owner}: another plugin already adds the field "${name}".`);
      }
      fields[name] = def;
    }
    for (const [name, def] of Object.entries(p.tables ?? {})) addTable(owner, name, def);
    if (p.sink) {
      const taken = ids.get(p.id.toLowerCase());
      if (taken === p.id) {
        throw new OpentrailError("CONFIG", `Two sinks have the id "${p.id}". Pass a different id to one of them.`);
      }
      if (taken !== undefined) {
        throw new OpentrailError(
          "CONFIG",
          `Sink ids "${taken}" and "${p.id}" differ only in case. MySQL and SQL Server may read them as the same id, so the sinks would share one delivery mark. Rename one of them.`,
        );
      }
      ids.set(p.id.toLowerCase(), p.id);
      sinks++;
      if (p.sink.onRejected === "skip") skipping++;
    }
  }
  const { delivery, checkpoints, retention, personalData, rateLimit } = options;
  if (sinks > 0) {
    addTable("Delivery", delivery?.tableName ?? DEFAULT_DELIVERY_TABLE, deliveryTable(), delivery?.fields);
  }
  if (skipping > 0) {
    const name = delivery?.deadLetterTableName ?? DEFAULT_DEAD_LETTER_TABLE;
    addTable("Delivery", name, deadLetterTable(), delivery?.deadLetterFields);
  }
  if (checkpoints) {
    const name = checkpoints.tableName ?? DEFAULT_CHECKPOINT_TABLE;
    addTable("Checkpoints", name, checkpointTable(), checkpoints.fields);
  }
  if (retention) {
    addTable("Retention", retention.holdTableName ?? DEFAULT_HOLD_TABLE, holdTable(), retention.holdFields);
    if (checkpoints) {
      addTable("Retention", retention.tableName ?? DEFAULT_RETENTION_TABLE, retentionTable(), retention.fields);
    }
  }
  if (personalData) {
    addTable("Personal data", personalData.tableName ?? DEFAULT_KEY_TABLE, subjectKeyTable(), personalData.fields);
  }
  if (rateLimit?.storage === "database" && !rateLimit.customStorage) {
    addTable("Rate limit", rateLimit.tableName ?? DEFAULT_RATE_LIMIT_TABLE, rateLimitTable(), rateLimit.fields);
  }
  return { fields, tables };
}

function isJsonSafe(value: unknown): boolean {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}

/** Checks an event's `fields` against the plugin columns. Returns an error message, or `undefined`. */
export function checkFieldValues(
  values: Record<string, FieldValue> | undefined,
  defs: Record<string, FieldDef>,
): string | undefined {
  for (const [name, value] of Object.entries(values ?? {})) {
    const def = Object.hasOwn(defs, name) ? defs[name] : undefined;
    if (!def) return `Unknown field "${name}". Add it to a plugin's schema first.`;
    if (value === null || value === undefined) continue;
    const ok =
      def.type === "string"
        ? typeof value === "string"
        : def.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : def.type === "boolean"
            ? typeof value === "boolean"
            : def.type === "date"
              ? value instanceof Date && !Number.isNaN(value.getTime())
              : isJsonSafe(value);
    if (!ok) return `Field "${name}" must be a ${def.type === "date" ? "valid Date" : def.type}.`;
  }
  for (const [name, def] of Object.entries(defs)) {
    if (def.required && (values?.[name] === undefined || values[name] === null)) {
      return `Field "${name}" is required. Set it in a before hook or in log({ fields }).`;
    }
  }
  return undefined;
}
