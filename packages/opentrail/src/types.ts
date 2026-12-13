/** Who did it. */
export type ActorType = "user" | "system" | "api_key" | "agent";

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

/** How a context header from another process checked out. */
export type ContextHeaderStatus = "verified" | "invalid" | "expired";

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
  schemaVersion: 1;
}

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
  changes: JsonObject | null;
  context: JsonObject | null;
  metadata: JsonObject | null;
  schemaVersion: number;
}

/** A query after the core has validated it. */
export interface NormalizedQuery {
  targetType?: string;
  targetId?: string;
  actorType?: ActorType;
  actorId?: string;
  actions?: string[];
  organizationId?: string;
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
  insert(events: StoredEvent[], opts?: { tx?: unknown }): Promise<void>;
  query(q: NormalizedQuery): Promise<AdapterQueryResult>;
  get(id: string): Promise<StoredEvent | null>;
  /** Used by the CLI to generate the table. */
  schema?: { generate(opts: { tableName: string }): string };
}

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
  required?: boolean;
  index?: boolean;
}
