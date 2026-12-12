import type { JsonObject, NormalizedQuery, OpentrailAdapter, StoredEvent } from "./types";

/** A stored event as a database may hand it back: JSON as text, dates as text or numbers. */
export type AdapterRow = Omit<StoredEvent, "occurredAt" | "changes" | "context" | "metadata"> & {
  occurredAt: Date | string | number;
  changes: JsonObject | string | null;
  context: JsonObject | string | null;
  metadata: JsonObject | string | null;
};

export interface AdapterOptions {
  /** Table name. Default `audit_event`. */
  tableName?: string;
}

export interface CreateAdapterConfig {
  id: string;
  /** Table name. Default `audit_event`. */
  tableName?: string;
  /** Set to `false` when the database has no JSON type (SQLite). JSON is then stored as text. */
  supportsJSON?: boolean;
  /** Set to `false` when the database has no date type. Dates are then stored as ISO text. */
  supportsDates?: boolean;
  insert(rows: AdapterRow[], opts: { tx?: unknown; tableName: string }): Promise<void>;
  /** Return at most `q.limit` rows matching the query, newest first (by `id`, descending). */
  query(q: NormalizedQuery, opts: { tableName: string }): Promise<AdapterRow[]>;
  get(id: string, opts: { tableName: string }): Promise<AdapterRow | null>;
  schema?: OpentrailAdapter["schema"];
}

function parseJson(value: JsonObject | string | null): JsonObject | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? (JSON.parse(value) as JsonObject) : value;
}

function parseDate(value: Date | string | number): Date {
  return value instanceof Date ? value : new Date(value);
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

  const toRow = (e: StoredEvent): AdapterRow => ({
    ...e,
    occurredAt: dates ? e.occurredAt : e.occurredAt.toISOString(),
    changes: json || e.changes === null ? e.changes : JSON.stringify(e.changes),
    context: json || e.context === null ? e.context : JSON.stringify(e.context),
    metadata: json || e.metadata === null ? e.metadata : JSON.stringify(e.metadata),
  });

  const fromRow = (r: AdapterRow): StoredEvent => ({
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
    changes: parseJson(r.changes),
    context: parseJson(r.context),
    metadata: parseJson(r.metadata),
    schemaVersion: Number(r.schemaVersion),
  });

  const adapter: OpentrailAdapter = {
    id: config.id,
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
  };
  if (config.schema) adapter.schema = config.schema;
  return adapter;
}
