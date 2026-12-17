import { type AdapterRow, createAdapter, memoryAdapter, SEARCH_FIELDS } from "../../src/index";
import { runAdapterTests } from "../../src/test-utils/index";

runAdapterTests(() => memoryAdapter(), { name: "memory", plugin: () => memoryAdapter() });

/**
 * A database with no JSON or date types, like SQLite: createAdapter stores
 * JSON and dates as text, and the suite must still pass.
 */
let textRows: AdapterRow[] = [];
const textOnly = () =>
  createAdapter({
    id: "text-only",
    supportsJSON: false,
    supportsDates: false,
    async insert(rows) {
      for (const r of rows) {
        if (typeof r.occurredAt !== "string") throw new Error("expected a date as text");
        if (r.changes !== null && typeof r.changes !== "string") throw new Error("expected JSON as text");
      }
      textRows.push(...rows);
    },
    async query(q) {
      return textRows
        .filter((r) => {
          const t = new Date(r.occurredAt).getTime();
          return (
            (q.targetType === undefined || r.targetType === q.targetType) &&
            (q.targetId === undefined || r.targetId === q.targetId) &&
            (q.actorType === undefined || r.actorType === q.actorType) &&
            (q.actorId === undefined || r.actorId === q.actorId) &&
            (q.actions === undefined || q.actions.includes(r.action)) &&
            (q.organizationId === undefined || r.organizationId === q.organizationId) &&
            (q.traceId === undefined || r.traceId === q.traceId) &&
            (q.onBehalfOf === undefined || r.onBehalfOf === q.onBehalfOf) &&
            (q.outcome === undefined || r.outcome === q.outcome) &&
            (q.search === undefined ||
              SEARCH_FIELDS.some((f) =>
                String(r[f] ?? "")
                  .toLowerCase()
                  .includes((q.search as string).toLowerCase()),
              )) &&
            (q.from === undefined || t >= q.from.getTime()) &&
            (q.to === undefined || t < q.to.getTime()) &&
            (q.cursor === undefined || r.id < q.cursor)
          );
        })
        .sort((a, b) => (a.id < b.id ? 1 : -1))
        .slice(0, q.limit);
    },
    async get(id) {
      return textRows.find((r) => r.id === id) ?? null;
    },
  });

runAdapterTests(textOnly, {
  name: "text-only (SQLite-style) via createAdapter",
  plugin: textOnly,
  reset: () => {
    textRows = [];
  },
});
