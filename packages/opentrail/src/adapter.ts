import { OpentrailError } from "./errors";
import type { ColumnNames, EventColumnField } from "./schema";
import type {
  FieldDef,
  FieldValue,
  JsonObject,
  NormalizedQuery,
  OpentrailAdapter,
  OpentrailSchema,
  RowReadOptions,
  RowUpdateOptions,
  StoredEvent,
} from "./types";

/**
 * A stored event as a database may hand it back: JSON as text, dates as text
 * or numbers. Plugin columns (`schema`) sit beside the others, by field name.
 */
export type AdapterRow = Omit<StoredEvent, "occurredAt" | "changes" | "context" | "metadata" | "fields"> & {
  occurredAt: Date | string | number;
  changes: JsonObject | string | null;
  context: JsonObject | string | null;
  metadata: JsonObject | string | null;
  [field: string]: unknown;
};

export interface AdapterOptions {
  /** Table name. Default `audit_event`. */
  tableName?: string;
  /**
   * Renamed columns of the event table, by field name, as Better Auth's
   * `fields`: `{ occurredAt: "created_at" }`. A plugin's fields can be
   * renamed here too. The others keep their snake_case names.
   */
  fields?: ColumnNames<EventColumnField | (string & {})>;
  /**
   * Most bound values the database takes in one statement. Large inserts and
   * id lists are split to stay under it. The default depends on the database:
   * 65535 for Postgres and MySQL, 999 for SQLite and 2100 for SQL Server. Set
   * 100 for Cloudflare D1.
   */
  maxParameters?: number;
}

export interface CreateAdapterConfig {
  id: string;
  /** Table name. Default `audit_event`. */
  tableName?: string;
  /** Renamed columns of the event table, from the adapter's `fields` option. Read them with `eventColumns`. */
  fields?: AdapterOptions["fields"];
  /** Most bound values in one statement. `deleteEvents` and `getByIdempotencyKeys` get at most this many ids at a time. */
  maxParameters?: number;
  /** Set to `false` when the database has no JSON type (SQLite). JSON is then stored as text. */
  supportsJSON?: boolean;
  /** Set to `false` when the database has no date type. Dates are then stored as ISO text. */
  supportsDates?: boolean;
  /**
   * Set when the plugin JSON columns this adapter reads come back as JSON
   * text, for `createAdapter` to parse. Without it, where the database has a
   * JSON type, a value read back as a string is a JSON string and stays one.
   * Select the columns as text when the driver might parse them or not
   * (MariaDB hands JSON back as text, MySQL doesn't).
   */
  readsJSONAsText?: boolean;
  /** Insert the rows. Skip, without an error, a row whose `idempotencyKey` is already stored or comes twice. */
  insert(rows: AdapterRow[], opts: { tx?: unknown; tableName: string }): Promise<void>;
  /** Return at most `q.limit` rows matching the query, newest first (by `id`, descending). */
  query(q: NormalizedQuery, opts: { tableName: string }): Promise<AdapterRow[]>;
  get(id: string, opts: { tableName: string }): Promise<AdapterRow | null>;
  /** Rows whose `idempotencyKey` is one of `keys`. Leave it out if the table has no unique index on that column. */
  getByIdempotencyKeys?(keys: string[], opts: { tx?: unknown; tableName: string }): Promise<AdapterRow[]>;
  schema?: OpentrailAdapter["schema"];
  /** Gets the plugins' columns and tables once, before any read or write. */
  configure?(schema: OpentrailSchema): void;
  /** Rows with an id above `after` (every row when it is left out), oldest first (by `id`, ascending). */
  readAfter?(opts: { after?: string; limit: number }, ctx: { tableName: string }): Promise<AdapterRow[]>;
  /** One row of a plugin table by primary key, with fields named as in its `TableDef`. */
  getRow?(table: string, key: string, opts: { tx?: unknown }): Promise<Record<string, unknown> | null>;
  /** Inserts or replaces one row of a plugin table. */
  upsertRow?(table: string, row: Record<string, unknown>): Promise<void>;
  /** Rows of a plugin table in primary key order, fields named as in its `TableDef`. See `OpentrailAdapter.readRows`. */
  readRows?(table: string, opts: RowReadOptions): Promise<Record<string, unknown>[]>;
  /** Inserts one row of a plugin table, keeping the stored row when the key is taken. */
  insertRow?(table: string, row: Record<string, unknown>, opts: { tx?: unknown }): Promise<void>;
  /**
   * Sets `values` on the row with this key only while `where.field` holds
   * `where.equals`, in one statement, and returns whether it changed a row.
   * See `OpentrailAdapter.updateRow`.
   */
  updateRow?(table: string, key: string, values: Record<string, unknown>, opts: RowUpdateOptions): Promise<boolean>;
  /**
   * Deletes the row with this key only while `where.field` holds
   * `where.equals`, in one statement, and returns whether it deleted a row.
   * See `OpentrailAdapter.deleteRow`.
   */
  deleteRow?(table: string, key: string, opts: RowUpdateOptions): Promise<boolean>;
  /** Deletes the events with these ids (at most 500 at a time) and returns how many were deleted. Used by retention. */
  deleteEvents?(ids: string[], opts: { tableName: string }): Promise<number>;
}

/** Most ids in one DELETE or lookup, so the statement stays well under every database's parameter limit. */
const ID_BATCH = 500;

/** `maxParameters`, checked: a whole number of at least 1. */
export function checkMaxParameters(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new OpentrailError("CONFIG", "maxParameters must be a whole number of at least 1.");
  }
  return value;
}

/** Splits `items` into runs of at most `size`. */
export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function parseJson(value: JsonObject | string | null): JsonObject | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? (JSON.parse(value) as JsonObject) : value;
}

function parseDate(value: Date | string | number): Date {
  return value instanceof Date ? value : new Date(value);
}

/** A plugin value on its way into a database without JSON or date types. */
function encodeValue(def: FieldDef, value: unknown, json: boolean, dates: boolean): unknown {
  if (value === null || value === undefined) return null;
  if (def.type === "json" && !json) return JSON.stringify(value);
  if (def.type === "date" && !dates && value instanceof Date) return value.toISOString();
  return value;
}

/**
 * A plugin value as the database handed it back. `jsonText` says JSON comes
 * back as text; otherwise it comes back parsed, and a string is a JSON string.
 */
function decodeValue(def: FieldDef, value: unknown, jsonText: boolean): FieldValue {
  if (value === null || value === undefined) return null;
  switch (def.type) {
    case "json":
      return (typeof value === "string" && jsonText ? JSON.parse(value) : value) as FieldValue;
    case "date":
      return parseDate(value as Date | string | number);
    case "number":
      return Number(value);
    case "boolean":
      return typeof value === "boolean" ? value : Boolean(Number(value));
    default:
      return String(value);
  }
}

/**
 * Builds an adapter from three small functions. It adds the shared behaviour:
 * table name, JSON and date handling for databases without those types, and
 * cursor paging (it asks for one extra row to know whether more follow).
 */
export function createAdapter(config: CreateAdapterConfig): OpentrailAdapter {
  const tableName = config.tableName ?? "audit_event";
  const json = config.supportsJSON ?? true;
  const dates = config.supportsDates ?? true;
  const jsonText = !json || config.readsJSONAsText === true;
  let schema: OpentrailSchema = { fields: {}, tables: {} };
  const fieldEntries = () => Object.entries(schema.fields);

  const toRow = (e: StoredEvent): AdapterRow => {
    const { fields, ...rest } = e;
    const row: AdapterRow = {
      ...rest,
      occurredAt: dates ? e.occurredAt : e.occurredAt.toISOString(),
      changes: json || e.changes === null ? e.changes : JSON.stringify(e.changes),
      context: json || e.context === null ? e.context : JSON.stringify(e.context),
      metadata: json || e.metadata === null ? e.metadata : JSON.stringify(e.metadata),
    };
    for (const [name, def] of fieldEntries()) row[name] = encodeValue(def, fields?.[name], json, dates);
    return row;
  };

  const fromRow = (r: AdapterRow): StoredEvent => {
    const event = baseFromRow(r);
    const entries = fieldEntries();
    if (entries.length > 0) {
      const fields: Record<string, FieldValue> = {};
      for (const [name, def] of entries) fields[name] = decodeValue(def, r[name], jsonText);
      event.fields = fields;
    }
    return event;
  };

  const tableDef = (table: string) => {
    const def = schema.tables[table];
    if (!def) throw new OpentrailError("CONFIG", `No plugin table named "${table}".`);
    return def;
  };

  const baseFromRow = (r: AdapterRow): StoredEvent => ({
    id: String(r.id),
    occurredAt: parseDate(r.occurredAt),
    action: r.action,
    outcome: r.outcome,
    actorType: r.actorType,
    actorId: String(r.actorId),
    actorName: r.actorName ?? null,
    onBehalfOf: r.onBehalfOf ?? null,
    targetType: r.targetType ?? null,
    targetId: r.targetId === null || r.targetId === undefined ? null : String(r.targetId),
    targetName: r.targetName ?? null,
    organizationId: r.organizationId ?? null,
    traceId: r.traceId === null || r.traceId === undefined ? null : String(r.traceId),
    idempotencyKey: r.idempotencyKey === null || r.idempotencyKey === undefined ? null : String(r.idempotencyKey),
    changes: parseJson(r.changes),
    context: parseJson(r.context),
    metadata: parseJson(r.metadata),
    schemaVersion: Number(r.schemaVersion),
  });

  const adapter: OpentrailAdapter = {
    id: config.id,
    tableName,
    ...(config.fields ? { fields: config.fields } : {}),
    async insert(events, opts) {
      if (events.length === 0) return;
      await config.insert(events.map(toRow), { tx: opts?.tx, tableName });
    },
    async query(q) {
      const rows = await config.query({ ...q, limit: q.limit + 1 }, { tableName });
      const events = rows.map(fromRow).sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      const page = events.slice(0, q.limit);
      const last = page[page.length - 1];
      return events.length > q.limit && last ? { events: page, nextCursor: last.id } : { events: page };
    },
    async get(id) {
      const row = await config.get(id, { tableName });
      return row ? fromRow(row) : null;
    },
    configure(next) {
      schema = next;
      config.configure?.(next);
    },
  };
  if (config.schema) adapter.schema = config.schema;
  const {
    readAfter,
    getRow,
    upsertRow,
    readRows,
    insertRow,
    updateRow,
    deleteRow,
    getByIdempotencyKeys,
    deleteEvents,
  } = config;
  const idBatch = Math.min(ID_BATCH, checkMaxParameters(config.maxParameters, ID_BATCH));
  if (deleteEvents) {
    adapter.deleteEvents = async (ids) => {
      let deleted = 0;
      for (const part of chunks(ids, idBatch)) deleted += await deleteEvents(part, { tableName });
      return deleted;
    };
  }
  if (getByIdempotencyKeys) {
    adapter.getByIdempotencyKeys = async (keys, opts) => {
      const rows: AdapterRow[] = [];
      for (const part of chunks(keys, idBatch)) {
        rows.push(...(await getByIdempotencyKeys(part, { tx: opts?.tx, tableName })));
      }
      return rows.map(fromRow);
    };
  }
  if (readAfter) {
    adapter.readAfter = async (opts) => {
      const rows = await readAfter(opts, { tableName });
      return rows.map(fromRow).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    };
  }
  const decodeRow = (table: string, row: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [name, fd] of Object.entries(tableDef(table).fields)) out[name] = decodeValue(fd, row[name], jsonText);
    return out;
  };
  const encodeRow = (table: string, row: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [name, fd] of Object.entries(tableDef(table).fields)) {
      out[name] = encodeValue(fd, row[name], json, dates);
    }
    return out;
  };
  if (getRow) {
    adapter.getRow = async (table, key, opts) => {
      tableDef(table);
      const row = await getRow(table, key, { tx: opts?.tx });
      return row ? decodeRow(table, row) : null;
    };
  }
  if (upsertRow) {
    adapter.upsertRow = async (table, row) => {
      await upsertRow(table, encodeRow(table, row));
    };
  }
  if (readRows) {
    adapter.readRows = async (table, opts) => {
      tableDef(table);
      const rows = await readRows(table, opts);
      return rows.map((row) => decodeRow(table, row));
    };
  }
  if (insertRow) {
    adapter.insertRow = async (table, row, opts) => {
      await insertRow(table, encodeRow(table, row), { tx: opts?.tx });
    };
  }
  /** The field a conditional write checks: a string field of the table, other than its key. */
  const checkWhere = (method: string, table: string, opts: RowUpdateOptions) => {
    const def = tableDef(table);
    const where = def.fields[opts.where.field];
    if (where?.type !== "string" || opts.where.field === def.primaryKey) {
      throw new OpentrailError(
        "CONFIG",
        `${method} needs a string field of "${table}" other than its key, not "${opts.where.field}".`,
      );
    }
    return def;
  };
  if (deleteRow) {
    adapter.deleteRow = async (table, key, opts) => {
      checkWhere("deleteRow", table, opts);
      return deleteRow(table, key, { where: opts.where });
    };
  }
  if (updateRow) {
    adapter.updateRow = async (table, key, values, opts) => {
      const def = checkWhere("updateRow", table, opts);
      const out: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(values)) {
        const fd = def.fields[name];
        if (!fd || name === def.primaryKey)
          throw new OpentrailError("CONFIG", `updateRow can't set "${name}" of "${table}".`);
        out[name] = encodeValue(fd, value, json, dates);
      }
      return updateRow(table, key, out, { where: opts.where });
    };
  }
  return adapter;
}
