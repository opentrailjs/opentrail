import { expect } from "vitest";
import { definePlugin, type OpentrailAdapter, type OpentrailPlugin, type TableDef } from "../../src/index";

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

/**
 * A plugin table with an optional JSON field, as a plugin may declare one.
 * Opentrail's own tables have none.
 */
export const NOTE_TABLE: TableDef = {
  primaryKey: "id",
  fields: {
    id: { type: "string", required: true },
    owner: { type: "string" },
    data: { type: "json" },
  },
};

/** A plugin that declares `table` as a NOTE_TABLE. */
export function notesPlugin(table: string): OpentrailPlugin {
  return definePlugin({ id: "notes", tables: { [table]: NOTE_TABLE } });
}

/** An optional JSON field of a plugin table goes back to null, through `upsertRow` and `updateRow`. */
export async function checkJsonNull(adapter: OpentrailAdapter, table: string): Promise<void> {
  const note = (data: unknown) => ({ id: "n1", owner: null, data });
  await adapter.upsertRow?.(table, note(null));
  expect((await adapter.getRow?.(table, "n1"))?.data).toBeNull();
  await adapter.upsertRow?.(table, note(["a"]));
  expect((await adapter.getRow?.(table, "n1"))?.data).toEqual(["a"]);
  await adapter.upsertRow?.(table, note(null));
  expect((await adapter.getRow?.(table, "n1"))?.data).toBeNull();

  await adapter.upsertRow?.(table, note({ b: 1 }));
  const unowned = { where: { field: "owner", equals: null } };
  expect(await adapter.updateRow?.(table, "n1", { data: null }, unowned)).toBe(true);
  expect((await adapter.getRow?.(table, "n1"))?.data).toBeNull();
}
