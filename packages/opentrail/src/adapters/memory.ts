import { type AdapterRow, createAdapter } from "../adapter";
import type { NormalizedQuery, OpentrailAdapter, StoredEvent } from "../types";

export interface MemoryAdapter extends OpentrailAdapter {
  /** Every stored event, oldest first. For tests. */
  readonly events: readonly StoredEvent[];
  /** Removes every event. For tests. */
  clear(): void;
}

function matches(e: StoredEvent, q: NormalizedQuery): boolean {
  if (q.targetType !== undefined && e.targetType !== q.targetType) return false;
  if (q.targetId !== undefined && e.targetId !== q.targetId) return false;
  if (q.actorType !== undefined && e.actorType !== q.actorType) return false;
  if (q.actorId !== undefined && e.actorId !== q.actorId) return false;
  if (q.actions !== undefined && !q.actions.includes(e.action)) return false;
  if (q.organizationId !== undefined && e.organizationId !== q.organizationId) return false;
  if (q.from !== undefined && e.occurredAt.getTime() < q.from.getTime()) return false;
  if (q.to !== undefined && e.occurredAt.getTime() >= q.to.getTime()) return false;
  if (q.cursor !== undefined && !(e.id < q.cursor)) return false;
  return true;
}

/** Keeps events in memory. For tests and examples. Transactions are ignored. */
export function memoryAdapter(): MemoryAdapter {
  let rows: StoredEvent[] = [];
  const base = createAdapter({
    id: "memory",
    async insert(newRows) {
      rows.push(...(structuredClone(newRows) as StoredEvent[]));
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
  });
  return {
    ...base,
    get events() {
      return rows;
    },
    clear() {
      rows = [];
    },
  };
}
