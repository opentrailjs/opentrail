import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { makeEvent } from "../../src/test-utils/index";
import type { NormalizedQuery, OpentrailAdapter } from "../../src/types";

/** A statement with its parameters written into it, for EXPLAIN. */
function inlined(statement: string, parameters: readonly unknown[]): string {
  const literal = (v: unknown) =>
    typeof v === "number" ? String(v) : `'${(v instanceof Date ? v.toISOString() : String(v)).replace(/'/g, "''")}'`;
  let next = 0;
  return statement.replace(/\$(\d+)|\?/g, (_, n?: string) => literal(parameters[n ? Number(n) - 1 : next++]));
}

export interface PlanTarget {
  provider: string;
  adapter: OpentrailAdapter;
  table: string;
  /** Runs `run` and gives the statements it sent, with their parameters. */
  record(run: () => Promise<unknown>): Promise<{ sql: string; parameters: readonly unknown[] }[]>;
  /** Runs one statement and gives its rows. */
  rows(statement: string): Promise<unknown>;
}

/**
 * Checks how the database runs the feed's queries on a table with events:
 * by an index that has them in order, never by reading and sorting them all.
 * An index that isn't used, or a sort of everything, takes longer with every event.
 */
export async function checkFeedPlans({ provider, adapter, table, record, rows }: PlanTarget): Promise<void> {
  // Some 30 days of events. Each filter below finds hundreds: of a few, sorting them all is as good a plan.
  const start = Date.now() - 30 * 24 * 3600 * 1000;
  const { generateId } = await import("../../src/id");
  const events = Array.from({ length: 3000 }, (_, i) => {
    const { id, ms } = generateId(start + i * 800_000);
    return makeEvent({
      id,
      occurredAt: new Date(ms),
      organizationId: `org_${i % 4}`,
      actorId: `user_${i % 7}`,
      action: i % 2 ? "invoice.paid" : "invoice.updated",
      outcome: i % 5 ? "success" : "failure",
    });
  });
  for (let i = 0; i < events.length; i += 500) await adapter.insert(events.slice(i, i + 500));
  if (provider === "pg") await rows(`ANALYZE ${table}`);
  if (provider === "mysql") await rows(`ANALYZE TABLE ${table}`);

  const plan = async (query: Partial<NormalizedQuery>) => {
    const [sent] = await record(() => adapter.query({ limit: 20, ...query }));
    const explain =
      provider === "sqlite" ? "EXPLAIN QUERY PLAN" : provider === "mysql" ? "EXPLAIN FORMAT=TREE" : "EXPLAIN";
    return JSON.stringify(await rows(`${explain} ${inlined(sent?.sql as string, sent?.parameters ?? [])}`));
  };
  // Postgres's "Incremental Sort" and SQLite's "last term" sort only the events of one millisecond, by id, as they read.
  const readsAll = /Seq Scan|(?<!Incremental )Sort {2}\(|Sort: |Table scan|TEMP B-TREE FOR ORDER BY/;
  const day = 24 * 3600 * 1000;
  const cases: Record<string, Partial<NormalizedQuery>> = {
    everything: {},
    "some days": { from: new Date(start + 5 * day), to: new Date(start + 20 * day) },
    "one outcome": { outcome: "failure" },
    // SQLite keeps no statistics, so it takes the action index for these, however many events have them.
    ...(provider === "sqlite" ? {} : { "two actions": { actions: ["invoice.paid", "invoice.updated"] } }),
    "the page after": { cursor: events[2000]?.id as string },
    "one organization": { organizationId: "org_3" },
    "one action": { actions: ["invoice.paid"] },
  };
  for (const [name, query] of Object.entries(cases)) expect(await plan(query), name).not.toMatch(readsAll);

  // The index the docs give for a search on Postgres, taken from the page. PGlite has no pg_trgm.
  const trigrams = provider === "pg" ? await rows("CREATE EXTENSION IF NOT EXISTS pg_trgm").catch(() => null) : null;
  if (trigrams) {
    const page = readFileSync(new URL("../../../../apps/docs/content/docs/explorer.mdx", import.meta.url), "utf8");
    const [index] = /CREATE INDEX audit_event_search_idx[^;]+;/.exec(page) as RegExpExecArray;
    await rows(index.replace("ON audit_event", `ON ${table}`).replace("audit_event_search_idx", `${table}_search_idx`));
    try {
      await rows(`ANALYZE ${table}`);
      // A short text no event has: with a long one, reading 3,000 events is as cheap.
      expect(await plan({ search: "zqx" })).toContain(`${table}_search_idx`);
    } finally {
      await rows(`DROP INDEX ${table}_search_idx`);
    }
  }

  // The same events in the same order as before, to the millisecond at both ends.
  const newest = [...events].reverse();
  const inRange = newest.filter((e) => +e.occurredAt >= start + 5 * day && +e.occurredAt < start + 20 * day);
  const read = async (query: Partial<NormalizedQuery>) =>
    (await adapter.query({ limit: 100, ...query })).events.map((e) => e.id);
  expect(await read({})).toEqual(newest.slice(0, 100).map((e) => e.id));
  expect(await read({ from: new Date(start + 5 * day), to: new Date(start + 20 * day), limit: 100 })).toEqual(
    inRange.slice(0, 100).map((e) => e.id),
  );
  const [first, last] = [inRange.at(-1), inRange[0]];
  expect(await read({ from: first?.occurredAt as Date, to: last?.occurredAt as Date })).toEqual(
    inRange.slice(1, 101).map((e) => e.id),
  );
  // As wide as a database's dates go, for "no end".
  expect(await read({ from: new Date(0), to: new Date("9999-12-31") })).toHaveLength(100);
}
