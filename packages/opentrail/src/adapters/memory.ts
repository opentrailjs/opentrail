import { type AdapterRow, createAdapter } from "../adapter";
import { SEARCH_FIELDS } from "../search";
import type { NormalizedQuery, OpentrailAdapter, StoredEvent } from "../types";

/**
 * An event as the memory adapter keeps it: a stored event whose plugin
 * columns sit at the top, as in a database row, not under `fields`.
 */
export type MemoryRow = Omit<StoredEvent, "fields"> & { [column: string]: unknown };

export interface MemoryAdapter extends OpentrailAdapter {
  /** Every stored row, oldest first. For tests. */
  readonly events: readonly MemoryRow[];
  /** Rows of the plugin tables, by table name. For tests. */
  readonly tables: ReadonlyMap<string, ReadonlyMap<string, Record<string, unknown>>>;
  /** Removes every event and every plugin row. For tests. */
  clear(): void;
}

function matches(e: AdapterRow, q: NormalizedQuery): boolean {
  if (q.targetType !== undefined && e.targetType !== q.targetType) return false;
  if (q.targetId !== undefined && e.targetId !== q.targetId) return false;
  if (q.actorType !== undefined && e.actorType !== q.actorType) return false;
  if (q.actorId !== undefined && e.actorId !== q.actorId) return false;
  if (q.actions !== undefined && !q.actions.includes(e.action)) return false;
  if (q.organizationId !== undefined && e.organizationId !== q.organizationId) return false;
  if (q.traceId !== undefined && e.traceId !== q.traceId) return false;
  if (q.onBehalfOf !== undefined && e.onBehalfOf !== q.onBehalfOf) return false;
  if (q.outcome !== undefined && e.outcome !== q.outcome) return false;
  if (q.search !== undefined) {
    const needle = q.search.toLowerCase();
    if (
      !SEARCH_FIELDS.some((f) =>
        String(e[f] ?? "")
          .toLowerCase()
          .includes(needle),
      )
    )
      return false;
  }
  const at = new Date(e.occurredAt).getTime();
  if (q.from !== undefined && at < q.from.getTime()) return false;
  if (q.to !== undefined && at >= q.to.getTime()) return false;
  if (q.cursor !== undefined && !(e.id < q.cursor)) return false;
  return true;
}

/** Keeps events in memory. For tests and examples. Transactions are ignored. */
export function memoryAdapter(): MemoryAdapter {
  let rows: AdapterRow[] = [];
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  let primaryKeys: Record<string, string> = {};
  const base = createAdapter({
    id: "memory",
    async insert(newRows) {
      const keys = new Set(rows.map((r) => r.idempotencyKey).filter((k) => k !== null && k !== undefined));
      for (const row of newRows) {
        if (row.idempotencyKey !== null && row.idempotencyKey !== undefined) {
          if (keys.has(row.idempotencyKey)) continue;
          keys.add(row.idempotencyKey);
        }
        rows.push(structuredClone(row));
      }
    },
    async getByIdempotencyKeys(keys) {
      return rows
        .filter((r) => r.idempotencyKey !== null && keys.includes(r.idempotencyKey as string))
        .map((r) => structuredClone(r));
    },
    async query(q) {
      const out: AdapterRow[] = [];
      const sorted = [...rows].sort((a, b) => (a.id < b.id ? 1 : -1));
      for (const e of sorted) {
        if (out.length >= q.limit) break;
        if (matches(e, q)) out.push(structuredClone(e));
      }
      return out;
    },
    async get(id) {
      const found = rows.find((e) => e.id === id);
      return found ? structuredClone(found) : null;
    },
    async deleteEvents(ids) {
      const remove = new Set(ids);
      const before = rows.length;
      rows = rows.filter((r) => !remove.has(r.id));
      return before - rows.length;
    },
    configure(schema) {
      primaryKeys = Object.fromEntries(Object.entries(schema.tables).map(([name, def]) => [name, def.primaryKey]));
    },
    async readAfter({ after, limit }) {
      return [...rows]
        .filter((e) => after === undefined || e.id > after)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((e) => structuredClone(e));
    },
    async getRow(table, key) {
      const found = tables.get(table)?.get(key);
      return found ? structuredClone(found) : null;
    },
    async readRows(table, { after, limit, order }) {
      const pk = primaryKeys[table] as string;
      const desc = order === "desc";
      return [...(tables.get(table)?.values() ?? [])]
        .map((row) => ({ row, key: String(row[pk]) }))
        .filter(({ key }) => after === undefined || (desc ? key < after : key > after))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * (desc ? -1 : 1))
        .slice(0, limit)
        .map(({ row }) => structuredClone(row));
    },
    async insertRow(table, row) {
      const pk = primaryKeys[table] as string;
      let t = tables.get(table);
      if (!t) {
        t = new Map();
        tables.set(table, t);
      }
      const key = String(row[pk]);
      if (!t.has(key)) t.set(key, structuredClone(row));
    },
    async upsertRow(table, row) {
      const pk = primaryKeys[table] as string;
      let t = tables.get(table);
      if (!t) {
        t = new Map();
        tables.set(table, t);
      }
      t.set(String(row[pk]), structuredClone(row));
    },
    async updateRow(table, key, values, { where }) {
      const found = tables.get(table)?.get(key);
      if (!found || (found[where.field] ?? null) !== where.equals) return false;
      Object.assign(found, structuredClone(values));
      return true;
    },
    async deleteRow(table, key, { where }) {
      const found = tables.get(table)?.get(key);
      if (!found || (found[where.field] ?? null) !== where.equals) return false;
      return tables.get(table)?.delete(key) ?? false;
    },
  });
  return {
    ...base,
    get events() {
      // The adapter stores Dates and JSON values as they are, so each row is a MemoryRow.
      return rows as MemoryRow[];
    },
    tables,
    clear() {
      rows = [];
      tables.clear();
    },
  };
}
