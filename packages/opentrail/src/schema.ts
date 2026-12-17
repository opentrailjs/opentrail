import { checkpointTable, DEFAULT_CHECKPOINT_TABLE } from "./checkpoint-config";
import { OpentrailError } from "./errors";
import { TABLE_NAME_PATTERN } from "./identifier";
import { DEFAULT_KEY_TABLE, subjectKeyTable } from "./personal-data-config";
import type { OpentrailPlugin } from "./plugin";
import { DEFAULT_HOLD_TABLE, DEFAULT_RETENTION_TABLE, holdTable, retentionTable } from "./retention-config";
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

/** `audit_delivery` -> `auditDelivery`, the variable name for a table. */
export function camelName(table: string): string {
  const name = table.replace(/_+([A-Za-z0-9])/g, (_, c: string) => c.toUpperCase()).replace(/_/g, "");
  return name.charAt(0).toLowerCase() + name.slice(1);
}

/**
 * The delivery mark table: one row per sink, holding how far it has sent.
 * `recent` keeps the ids sent within the re-read window, so an event that
 * commits a little late is still sent, once. `failedBatch` keeps the ids of a
 * batch that failed, so it is sent again just as it was.
 */
/** The table the rate limit keeps its counts in, with `rateLimit: { storage: "database" }`. */
export const DEFAULT_RATE_LIMIT_TABLE = "audit_rate_limit";

/** One count of the rate limit: a client's requests to one route in the current window. */
export function rateLimitTable(): TableDef {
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
  };
}

export function deliveryTable(): TableDef {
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
  };
}

/**
 * The dead letter table: one row for each event a sink passed over because
 * its receiver refused it for good, with `onRejected: "skip"`. It holds the
 * event id, not the event, so erasing a person's data reaches it too.
 */
export function deadLetterTable(): TableDef {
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
  };
}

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
}

export interface SchemaOptions {
  plugins?: readonly OpentrailPlugin[];
  /** The delivery mark table, and the dead letter table when a sink has `onRejected: "skip"`. */
  delivery?: { tableName?: string; deadLetterTableName?: string };
  /** Adds the checkpoint table. */
  checkpoints?: { tableName?: string };
  /** Adds the legal hold table, and with checkpoints on, the retention record table. */
  retention?: { tableName?: string; holdTableName?: string };
  /** Adds the table of personal data keys. */
  personalData?: { tableName?: string };
  /** Adds the rate limit's table with `storage: "database"`, unless `customStorage` is set. */
  rateLimit?: { storage?: "memory" | "database"; tableName?: string; customStorage?: unknown };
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
  const addTable = (owner: string, name: string, def: TableDef) => {
    if (!TABLE_NAME_PATTERN.test(name)) {
      throw new OpentrailError(
        "CONFIG",
        `${owner}: invalid table name "${name}". Use letters, digits and underscores.`,
      );
    }
    const other = owners.get(name);
    if (other) throw new OpentrailError("CONFIG", `${owner} and ${other} both add a table named "${name}".`);
    if (!def?.fields || !Object.hasOwn(def.fields, def.primaryKey)) {
      throw new OpentrailError("CONFIG", `${owner}: table "${name}" needs a primaryKey that is one of its fields.`);
    }
    for (const [field, fd] of Object.entries(def.fields)) checkField(`${owner}, table "${name}"`, field, fd);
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
  if (sinks > 0) addTable("Delivery", options.delivery?.tableName ?? DEFAULT_DELIVERY_TABLE, deliveryTable());
  if (skipping > 0) {
    addTable("Delivery", options.delivery?.deadLetterTableName ?? DEFAULT_DEAD_LETTER_TABLE, deadLetterTable());
  }
  if (options.checkpoints) {
    addTable("Checkpoints", options.checkpoints.tableName ?? DEFAULT_CHECKPOINT_TABLE, checkpointTable());
  }
  if (options.retention) {
    addTable("Retention", options.retention.holdTableName ?? DEFAULT_HOLD_TABLE, holdTable());
    if (options.checkpoints) {
      addTable("Retention", options.retention.tableName ?? DEFAULT_RETENTION_TABLE, retentionTable());
    }
  }
  if (options.personalData) {
    addTable("Personal data", options.personalData.tableName ?? DEFAULT_KEY_TABLE, subjectKeyTable());
  }
  if (options.rateLimit?.storage === "database" && !options.rateLimit.customStorage) {
    addTable("Rate limit", options.rateLimit.tableName ?? DEFAULT_RATE_LIMIT_TABLE, rateLimitTable());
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
