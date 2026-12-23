/**
 * Exact text matching on top of any database.
 *
 * MySQL's and SQL Server's default collations compare text ignoring case,
 * and SQL Server's `=` ignores trailing spaces under every collation. The
 * tables Opentrail generates give key columns a binary collation, but a table
 * made another way (Prisma Migrate, a hand-written migration) may still ignore
 * case. There a read of organization "org_a" would also return the events of
 * "ORG_A". So every read is checked again here, in JavaScript, where text
 * compares exactly.
 */

import type { AdapterQueryResult, NormalizedQuery, OpentrailAdapter, StoredEvent } from "./types";

/** Whether an event matches every filter of a query that names an exact value. `search` is left out: it ignores case on purpose. */
export function exactMatch(q: NormalizedQuery, e: StoredEvent): boolean {
  if (q.organizationId !== undefined && e.organizationId !== q.organizationId) return false;
  if (q.actorId !== undefined && e.actorId !== q.actorId) return false;
  if (q.actorType !== undefined && e.actorType !== q.actorType) return false;
  if (q.targetType !== undefined && e.targetType !== q.targetType) return false;
  if (q.targetId !== undefined && e.targetId !== q.targetId) return false;
  if (q.traceId !== undefined && e.traceId !== q.traceId) return false;
  if (q.onBehalfOf !== undefined && e.onBehalfOf !== q.onBehalfOf) return false;
  if (q.actions !== undefined && !q.actions.includes(e.action)) return false;
  if (q.outcome !== undefined && e.outcome !== q.outcome) return false;
  return true;
}

/**
 * The adapter, with `query` returning only exact matches. When the database
 * returned rows that match only by its own looser rules, they are dropped and
 * the next pages are read, so a page is still full and its cursor still right.
 */
export function withExactQuery(adapter: OpentrailAdapter): OpentrailAdapter {
  async function query(q: NormalizedQuery): Promise<AdapterQueryResult> {
    const first = await adapter.query(q);
    // Postgres, SQLite and the memory adapter compare exactly: nothing to drop.
    if (first.events.every((e) => exactMatch(q, e))) return first;
    const events = first.events.filter((e) => exactMatch(q, e));
    let next = first.nextCursor;
    while (events.length < q.limit && next !== undefined) {
      const page = await adapter.query({ ...q, cursor: next });
      for (const e of page.events) if (exactMatch(q, e)) events.push(e);
      next = page.nextCursor;
    }
    if (events.length > q.limit) {
      const kept = events.slice(0, q.limit);
      return { events: kept, nextCursor: (kept[kept.length - 1] as StoredEvent).id };
    }
    // The rows past the last one kept, up to `next`, were all dropped: the next page starts there.
    return next === undefined ? { events } : { events, nextCursor: next };
  }
  return new Proxy(adapter, {
    get(target, prop) {
      if (prop === "query") return query;
      const value = Reflect.get(target, prop, target);
      // Called on the adapter itself: a class's private fields don't exist on the proxy.
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
