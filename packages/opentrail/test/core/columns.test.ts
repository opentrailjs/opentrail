import { describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrail } from "../../src/opentrail";
import { definePlugin } from "../../src/plugin";
import { EVENT_COLUMN_FIELDS, eventColumns, opentrailSchema } from "../../src/schema";

const noop = { send: async () => {} };

describe("column names, as Better Auth's fields", () => {
  it("names the event table's columns in snake_case unless renamed", () => {
    const columns = eventColumns({ region: { type: "string" } }, { occurredAt: "created_at", region: "area" });
    expect(columns.get("occurredAt")).toBe("created_at");
    expect(columns.get("actorId")).toBe("actor_id");
    expect(columns.get("region")).toBe("area");
    expect([...columns.keys()]).toEqual([...EVENT_COLUMN_FIELDS, "region"]);
  });

  it("takes a plugin field's columnName, which the adapter's fields can still rename", () => {
    const fields = { reviewedAt: { type: "date" as const, columnName: "reviewed" } };
    expect(eventColumns(fields).get("reviewedAt")).toBe("reviewed");
    expect(eventColumns(fields, { reviewedAt: "checked_at" }).get("reviewedAt")).toBe("checked_at");
  });

  it("refuses a rename of a field the table doesn't have, a bad column name, or two fields on one column", () => {
    expect(() => eventColumns({}, { occuredAt: "created_at" })).toThrow(
      /"occuredAt" is not a field of the event table/,
    );
    expect(() => eventColumns({}, { occurredAt: "created at" })).toThrow(/invalid column name "created at"/);
    expect(() => eventColumns({}, { occurredAt: "x".repeat(64) })).toThrow(/at most 63/);
    expect(() => eventColumns({}, { occurredAt: "action" })).toThrow(
      /"occurredAt" and "action" both use the column "action"/,
    );
    // MySQL and SQL Server compare column names ignoring case.
    expect(() => eventColumns({}, { occurredAt: "ACTION" })).toThrow(/both use the column/);
    expect(() => eventColumns({ region: { type: "string", columnName: "actor_id" } })).toThrow(
      /both use the column "actor_id"/,
    );
  });

  it("renames the columns of Opentrail's own tables with fields next to each tableName", () => {
    const schema = opentrailSchema({
      plugins: [definePlugin({ id: "hook", sink: { ...noop, onRejected: "skip" } })],
      delivery: { fields: { sinkId: "sink", nextAttemptAt: "retry_at" }, deadLetterFields: { skippedAt: "skipped" } },
      checkpoints: { fields: { createdAt: "made_at" } },
      retention: { fields: { removed: "removed_count" }, holdFields: { createdAt: "held_at" } },
      personalData: { fields: { createdAt: "key_made_at" } },
      rateLimit: { storage: "database", fields: { resetAt: "resets" } },
    });
    const column = (table: string, field: string) => schema.tables[table]?.fields[field]?.columnName;
    expect(column("audit_delivery", "sinkId")).toBe("sink");
    expect(column("audit_delivery", "nextAttemptAt")).toBe("retry_at");
    expect(column("audit_delivery", "position")).toBeUndefined();
    expect(column("audit_dead_letter", "skippedAt")).toBe("skipped");
    expect(column("audit_checkpoint", "createdAt")).toBe("made_at");
    expect(column("audit_retention", "removed")).toBe("removed_count");
    expect(column("audit_hold", "createdAt")).toBe("held_at");
    expect(column("audit_subject_key", "createdAt")).toBe("key_made_at");
    expect(column("audit_rate_limit", "resetAt")).toBe("resets");
  });

  it("refuses a rename of an unknown column of Opentrail's own tables", () => {
    expect(() =>
      opentrailSchema({
        plugins: [definePlugin({ id: "hook", sink: noop })],
        // @ts-expect-error not a delivery field
        delivery: { fields: { sinkID: "sink" } },
      }),
    ).toThrow(/Delivery, table "audit_delivery": "sinkID" is not a field of the table/);
    expect(() => opentrailSchema({ rateLimit: { storage: "database", fields: { count: "key" } } })).toThrow(
      /"key" and "count" both use the column "key"/,
    );
  });

  it("checks a plugin's columnName", () => {
    expect(() =>
      opentrailSchema({
        plugins: [definePlugin({ id: "p", schema: { region: { type: "string", columnName: "a-b" } } })],
      }),
    ).toThrow(/Plugin "p": field "region" has an invalid column name "a-b"/);
    expect(() =>
      opentrailSchema({
        plugins: [
          definePlugin({
            id: "p",
            tables: {
              p_counts: {
                primaryKey: "id",
                fields: { id: { type: "string" }, total: { type: "number", columnName: "id" } },
              },
            },
          }),
        ],
      }),
    ).toThrow(/"id" and "total" both use the column "id"/);
  });

  it("checks the adapter's fields against the plugins' fields when opentrail() starts", () => {
    const database = { ...memoryAdapter(), fields: { regoin: "area" } };
    expect(() =>
      opentrail({ database, plugins: [definePlugin({ id: "p", schema: { region: { type: "string" } } })] }),
    ).toThrow(/"regoin" is not a field of the event table/);
    const ok = { ...memoryAdapter(), fields: { region: "area" } };
    expect(() =>
      opentrail({ database: ok, plugins: [definePlugin({ id: "p", schema: { region: { type: "string" } } })] }),
    ).not.toThrow();
  });
});
