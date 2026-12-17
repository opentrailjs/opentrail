import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as kit from "drizzle-kit/api";
import { describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { generateDrizzleSchema } from "../../src/drizzle/generate";
import { auditTable, type DrizzleProvider } from "../../src/drizzle/schema";
import { definePlugin } from "../../src/plugin";
import { camelName, opentrailSchema } from "../../src/schema";
import { RENAMED_EVENT_FIELDS, renamedOptions } from "../core/column-checks";

/** Every field type, a required one and an index, plus a sink so the delivery table is added. */
const schema = opentrailSchema({
  plugins: [
    definePlugin({
      id: "everything",
      schema: {
        region: { type: "string", required: true, index: true },
        score: { type: "number" },
        flagged: { type: "boolean" },
        reviewedAt: { type: "date" },
        extra: { type: "json" },
      },
      tables: {
        audit_checkpoint: {
          primaryKey: "id",
          fields: {
            id: { type: "string", required: true },
            hash: { type: "string", required: true, index: true },
            count: { type: "number", required: true },
            sealed: { type: "boolean" },
            createdAt: { type: "date", required: true },
            proof: { type: "json" },
          },
        },
      },
      sink: { send: async () => {} },
    }),
  ],
});

async function snapshot(provider: DrizzleProvider, tables: Record<string, unknown>) {
  const json =
    provider === "pg"
      ? kit.generateDrizzleJson(tables)
      : provider === "mysql"
        ? await kit.generateMySQLDrizzleJson(tables)
        : await kit.generateSQLiteDrizzleJson(tables);
  return (json as { tables: unknown }).tables;
}

const dir = join(import.meta.dirname, ".generated");

describe("generateDrizzleSchema", () => {
  for (const provider of ["pg", "mysql", "sqlite"] as const) {
    it(`matches the adapter's own ${provider} table`, async () => {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${provider}-audit.ts`);
      writeFileSync(file, generateDrizzleSchema({ provider, tableName: "audit_log", exportName: "auditLog" }));
      const generated = await import(file);
      expect(await snapshot(provider, { auditLog: generated.auditLog })).toEqual(
        await snapshot(provider, { auditLog: auditTable(provider, "audit_log") }),
      );
    });
  }

  for (const provider of ["pg", "mysql", "sqlite"] as const) {
    it(`matches the adapter's ${provider} tables with plugin columns and tables`, async () => {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${provider}-plugins.ts`);
      writeFileSync(file, generateDrizzleSchema({ provider, schema }));
      const generated = await import(file);
      expect(Object.keys(generated)).toEqual(["auditEvent", "auditCheckpoint", "auditDelivery"]);
      expect(
        await snapshot(provider, {
          auditEvent: generated.auditEvent,
          auditCheckpoint: generated.auditCheckpoint,
          auditDelivery: generated.auditDelivery,
        }),
      ).toEqual(
        await snapshot(provider, {
          auditEvent: auditTable(provider, "audit_event", schema.fields),
          auditCheckpoint: pluginTable(provider, "audit_checkpoint", schema.tables.audit_checkpoint as never),
          auditDelivery: pluginTable(provider, "audit_delivery", schema.tables.audit_delivery as never),
        }),
      );
    });
  }

  for (const provider of ["pg", "mysql", "sqlite"] as const) {
    it(`matches the adapter's ${provider} tables with every column renamed`, async () => {
      mkdirSync(dir, { recursive: true });
      const { options } = renamedOptions("gr");
      const renamed = opentrailSchema(options);
      const file = join(dir, `${provider}-renamed.ts`);
      writeFileSync(
        file,
        generateDrizzleSchema({
          provider,
          tableName: "gr_event",
          exportName: "grEvent",
          schema: renamed,
          fields: RENAMED_EVENT_FIELDS,
        }),
      );
      const generated = await import(file);
      const ours: Record<string, unknown> = {
        grEvent: auditTable(provider, "gr_event", renamed.fields, RENAMED_EVENT_FIELDS),
      };
      for (const [table, def] of Object.entries(renamed.tables))
        ours[camelName(table)] = pluginTable(provider, table, def);
      expect(Object.keys(generated).sort()).toEqual(Object.keys(ours).sort());
      expect(await snapshot(provider, generated)).toEqual(await snapshot(provider, ours));
      // The names are the renamed ones, not just the same on both sides.
      const columns = (await snapshot(provider, { grEvent: generated.grEvent })) as Record<
        string,
        { columns: Record<string, unknown> }
      >;
      expect(Object.keys(Object.values(columns)[0]?.columns ?? {})).toContain("e_occurred_at");
    });
  }

  it("refuses unsafe names", () => {
    expect(() => generateDrizzleSchema({ provider: "pg", tableName: "a-b" })).toThrow(/table name/);
    expect(() => generateDrizzleSchema({ provider: "pg", exportName: "1x" })).toThrow(/export name/);
    // @ts-expect-error an unknown provider
    expect(() => generateDrizzleSchema({ provider: "oracle" })).toThrow(/provider/);
  });
});
