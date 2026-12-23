import type { ColumnNames } from "./schema";

/** Who did it. */
export type ActorType = "user" | "system" | "api_key" | "agent";

/** An id as your database gives it. Numbers, such as a serial primary key, are stored as text. */
export type Id = string | number | bigint;

/** An `Actor` as you pass it in. */
export type ActorInput = Omit<Actor, "id" | "onBehalfOf"> & { id: Id; onBehalfOf?: Id };

/** A `Target` as you pass it in. */
export type TargetInput<T extends string = string> = Omit<Target<T>, "id"> & { id: Id };

export interface Actor {
  type: ActorType;
  id: string;
  /** Display name at the time of the event. */
  name?: string;
  /** User id when an agent or admin acts for someone. */
  onBehalfOf?: string;
}

/** The record an event happened to. */
export interface Target<T extends string = string> {
  type: T;
  id: string;
  /** Display name at the time of the event. */
  name?: string;
}

/** Field-level before and after values. */
export type Changes = Record<string, { before: unknown; after: unknown }>;

/**
 * How a context header from another process checked out: `verified`;
 * `invalid` (changed, malformed or made with another secret); `expired`
 * (older than `contextMaxAge`); `wrong_audience` (made for another
 * `contextAudience`); or `wrong_message` (bound to another message).
 */
export type ContextHeaderStatus = "verified" | "invalid" | "expired" | "wrong_audience" | "wrong_message";

/** Where an event came from. */
export interface EventContext {
  ip?: string;
  userAgent?: string;
  requestId?: string;
  /** Shared by every event of one piece of work, across requests, queues and workers. */
  traceId?: string;
  source?: string;
  /** Set on events inside `audit.withHeaders`, when a context header was present. */
  contextHeader?: ContextHeaderStatus;
}

export type Outcome = "success" | "failure";

/** The one record Opentrail stores. Append-only. */
export interface AuditEvent<A extends string = string> {
  /** UUIDv7: sorts by time and is used as the cursor. */
  id: string;
  occurredAt: Date;
  /** `resource.verb`, lower case, past tense, e.g. `invoice.updated`. */
  action: A;
  outcome: Outcome;
  actor: Actor;
  target?: Target;
  changes?: Changes;
  context?: EventContext;
  /** The tenant. Every query can be scoped by it. */
  organizationId?: string;
  metadata?: Record<string, unknown>;
  /** Values for the extra columns that plugins add with `schema`. */
  fields?: Record<string, FieldValue>;
  /**
   * Names one piece of work, so it is logged once however often it runs. A
   * second event with the same key is not stored: `log()` returns the first.
   */
  idempotencyKey?: string;
  /**
   * Set when `personalData` is on and a person this event names was erased
   * with `audit.erase()`. `"actor"`: the actor's name, IP address and user
   * agent are gone. `"target"`: the target's name and the metadata are gone,
   * and every value in `changes` reads `"[ERASED]"`. Ids stay.
   */
  erased?: ("actor" | "target")[];
  schemaVersion: 1;
}

/** A value for a plugin column: text, a number, true or false, a date, or JSON. */
export type FieldValue = string | number | boolean | Date | JsonValue | null;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/**
 * The event flattened to columns, as adapters store it.
 * JSON fields hold JSON-safe values; absent values are `null`.
 */
export interface StoredEvent {
  id: string;
  occurredAt: Date;
  action: string;
  outcome: Outcome;
  actorType: ActorType;
  actorId: string;
  actorName: string | null;
  onBehalfOf: string | null;
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  organizationId: string | null;
  /** `context.traceId`, kept in its own column so a trace can be read with an index. */
  traceId: string | null;
  /** Unique when set: an adapter never stores two events with the same key. */
  idempotencyKey: string | null;
  changes: JsonObject | null;
  /** The rest of the context. `traceId` is in its own column, not here. */
  context: JsonObject | null;
  metadata: JsonObject | null;
  schemaVersion: number;
  /** Values for plugin columns (`schema`), when there are any. */
  fields?: Record<string, FieldValue>;
}

/** A query after the core has validated it. */
export interface NormalizedQuery {
  targetType?: string;
  targetId?: string;
  actorType?: ActorType;
  actorId?: string;
  /** Events an actor did for this person, from `actor.onBehalfOf`. */
  onBehalfOf?: string;
  actions?: string[];
  organizationId?: string;
  /** Events of one trace, from `context.traceId`. */
  traceId?: string;
  /** Only events with this outcome. */
  outcome?: Outcome;
  /**
   * Text to look for, trimmed and 1 to 100 characters. An event matches when
   * one of `SEARCH_FIELDS` contains it, ignoring case. SQL adapters compare
   * `LOWER(column) LIKE LOWER(searchPattern(search)) ESCAPE '!'`.
   */
  search?: string;
  /** Inclusive. */
  from?: Date;
  /** Exclusive. */
  to?: Date;
  /** 1 to 100. */
  limit: number;
  /** Return only events with an id lower than this one (already decoded). */
  cursor?: string;
}

export interface AdapterQueryResult {
  /** Newest first. */
  events: StoredEvent[];
  /** Raw id of the last event, when more events follow. */
  nextCursor?: string;
}

export interface OpentrailAdapter {
  /** "drizzle", "prisma", "memory", ... */
  id: string;
  /** The event table's name, when the adapter has one. The CLI's `generate` and `guard` default to it. */
  tableName?: string;
  /**
   * The event table's renamed columns, by field name, from the adapter's
   * `fields` option. `opentrail()` checks them against the plugins' fields,
   * and the CLI's `guard` writes its triggers with them.
   */
  fields?: ColumnNames;
  /**
   * Stores events. An event whose `idempotencyKey` is already stored, or comes
   * twice in `events`, is skipped without an error, inside a transaction too.
   */
  insert(events: StoredEvent[], opts?: { tx?: unknown }): Promise<void>;
  query(q: NormalizedQuery): Promise<AdapterQueryResult>;
  get(id: string): Promise<StoredEvent | null>;
  /**
   * The stored events with these idempotency keys. `opentrail()` calls it after
   * an insert to tell a new event from one that was already there. An adapter
   * without it can't store events that have an `idempotencyKey`.
   */
  getByIdempotencyKeys?(keys: string[], opts?: { tx?: unknown }): Promise<StoredEvent[]>;
  /** Used by the CLI to generate the table, and by `opentrail migrate` when the adapter can change the database. */
  schema?: {
    generate(opts: { tableName: string }): string;
    /** Prisma only: the model that holds the events, for `opentrail generate --adapter prisma`. */
    model?: string;
    /** The database the adapter writes to, for `opentrail generate` and `guard` with `--config`. */
    provider?: "pg" | "mysql" | "sqlite" | "mssql";
    /** What the database is missing (tables, columns), as SQL, and a way to apply it. */
    migrate?(): Promise<{ statements: string[]; notes: string[]; run(): Promise<void> }>;
  };
  /**
   * Called once by `opentrail()` with the plugins' extra columns and tables,
   * so the adapter can read and write them.
   */
  configure?(schema: OpentrailSchema): void;
  /** Events with an id above `after` (all events when it is left out), oldest first. Used by delivery. */
  readAfter?(opts: { after?: string; limit: number }): Promise<StoredEvent[]>;
  /** Reads one row of a plugin table by its primary key. With `tx`, inside the caller's transaction. */
  getRow?(table: string, key: string, opts?: { tx?: unknown }): Promise<Record<string, unknown> | null>;
  /** Inserts a row into a plugin table, or replaces the row with the same primary key. */
  upsertRow?(table: string, row: Record<string, unknown>): Promise<void>;
  /**
   * Rows of a plugin table in primary key order, ascending or with `order:
   * "desc"` descending. `after` is the key to start past, in that order. Used by checkpoints.
   */
  readRows?(table: string, opts: RowReadOptions): Promise<Record<string, unknown>[]>;
  /**
   * Inserts a row into a plugin table. When a row with the same primary key is
   * already stored, it is kept as it is, without an error. Used by checkpoints,
   * and with `tx` by personal data keys made inside the caller's transaction.
   */
  insertRow?(table: string, row: Record<string, unknown>, opts?: { tx?: unknown }): Promise<void>;
  /**
   * Changes some fields of one row of a plugin table, but only while the
   * string field `where.field` still holds `where.equals` (`null`: is empty),
   * in one statement.
   * Returns `true` when it wrote the row, even with values it already had,
   * and `false` when no row has that key or the field holds something else. Used by delivery, so that only one
   * process sends to a sink at a time.
   */
  updateRow?(table: string, key: string, values: Record<string, unknown>, opts: RowUpdateOptions): Promise<boolean>;
  /**
   * Deletes one row of a plugin table, but only while the string field
   * `where.field` still holds `where.equals` (`null`: is empty), in one
   * statement. Returns whether it deleted a row. Used by the rate limit's
   * database storage, to drop counts whose window has ended.
   */
  deleteRow?(table: string, key: string, opts: RowUpdateOptions): Promise<boolean>;
  /**
   * Deletes the events with these ids and returns how many were deleted. Used
   * only by retention (`audit.prune()`), never by `log()` or the feed.
   */
  deleteEvents?(ids: string[]): Promise<number>;
}

/**
 * The condition for `updateRow` and `deleteRow`: the row changes only while
 * `field` holds `equals`, or is empty when it is `null`.
 */
export interface RowUpdateOptions {
  where: { field: string; equals: string | null };
}

/** Which rows of a plugin table `readRows` returns. */
export interface RowReadOptions {
  /** Start past this primary key, in the order asked for. */
  after?: string;
  limit: number;
  /** By primary key. Default `"asc"`. */
  order?: "asc" | "desc";
}

/** A `RequestContext` as you pass it to `withContext`. */
export type RequestContextInput = Omit<RequestContext, "actor" | "organizationId"> & {
  actor?: ActorInput;
  organizationId?: Id;
};

/** What `withContext` holds for the length of a request or job. */
export interface RequestContext {
  actor?: Actor;
  organizationId?: string;
  ip?: string;
  userAgent?: string;
  requestId?: string;
  /** Shared by every event of one piece of work, across requests, queues and workers. */
  traceId?: string;
  source?: string;
  /** Set by `audit.withHeaders` when a context header was present. */
  contextHeader?: ContextHeaderStatus;
}

/** An extra column a plugin needs. The CLI adds it to the table. */
export interface FieldDef {
  type: "string" | "number" | "boolean" | "date" | "json";
  /** NOT NULL. Every event, or row, must have a value. */
  required?: boolean;
  /** Adds an index on this column. */
  index?: boolean;
  /**
   * The column's name, as Better Auth's `fieldName`. Defaults to the field's
   * name in snake_case: `reviewedAt` is `reviewed_at`.
   */
  columnName?: string;
}

/**
 * A table a plugin keeps next to the event table. The CLI creates it, and
 * adapters read and write it with `getRow` and `upsertRow`.
 */
export interface TableDef {
  /** Columns by field name. Field names are camelCase; columns get the snake_case name unless `columnName` is set. */
  fields: Record<string, FieldDef>;
  /** The field that identifies a row. It is stored as text. */
  primaryKey: string;
}

/** Everything plugins add to the database: columns on the event table and their own tables. */
export interface OpentrailSchema {
  /** Extra columns on the event table, by field name. */
  fields: Record<string, FieldDef>;
  /** Plugin tables, by table name. */
  tables: Record<string, TableDef>;
}
