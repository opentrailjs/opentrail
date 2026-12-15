import { expect } from "vitest";
import type { OpentrailAdapter } from "../../src/index";

/** JSON values of every kind, with strings that look like JSON among them. */
export const JSON_VALUES: unknown[] = [
  "[1]",
  '{"a":1}',
  " [2]",
  "plain",
  "",
  ["a", { b: [1, null] }],
  { a: "[1]" },
  5,
  true,
];

/**
 * A JSON field of a delivery mark table keeps each value as it went in,
 * through `upsertRow`, `updateRow` and `getRow`: a string stays a string.
 */
export async function checkJsonValues(adapter: OpentrailAdapter, table: string): Promise<void> {
  const at = new Date("2026-12-16T10:00:00.123Z");
  for (const recent of JSON_VALUES) {
    await adapter.upsertRow?.(table, {
      sinkId: "json",
      position: null,
      recent,
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      updatedAt: at,
      leaseToken: null,
      leaseUntil: null,
    });
    expect((await adapter.getRow?.(table, "json"))?.recent).toEqual(recent);
  }
  const unleased = { where: { field: "leaseToken", equals: null } };
  expect(await adapter.updateRow?.(table, "json", { recent: "[2]" }, unleased)).toBe(true);
  expect((await adapter.getRow?.(table, "json"))?.recent).toBe("[2]");
  const rows = await adapter.readRows?.(table, { limit: 10 });
  expect(rows?.find((r) => r.sinkId === "json")?.recent).toBe("[2]");
}
