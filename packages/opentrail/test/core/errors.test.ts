import { describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { generateDrizzleSchema } from "../../src/drizzle/generate";
import { OpentrailError } from "../../src/errors";
import { appendOnlyGuard } from "../../src/guard";
import { checkTableName, kyselySchemaPlan } from "../../src/kysely/sql";
import { opentrail } from "../../src/opentrail";
import { definePlugin } from "../../src/plugin";
import { generatePrismaModel } from "../../src/prisma/generate";

/** The error a call throws, or the one its promise rejects with. */
async function thrown(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

const marks = definePlugin({
  id: "marks",
  tables: { marks: { primaryKey: "id", fields: { id: { type: "string" }, note: { type: "string" } } } },
});

describe("errors", () => {
  const cases: [string, () => unknown][] = [
    ["a bad Drizzle table name", () => generateDrizzleSchema({ provider: "pg", tableName: "bad name" })],
    ["a bad Drizzle export name", () => generateDrizzleSchema({ provider: "pg", exportName: "1x" })],
    ["an unknown Drizzle provider", () => generateDrizzleSchema({ provider: "oracle" as never })],
    ["a bad Kysely table name", () => checkTableName("bad name")],
    ["an unknown Kysely provider", () => kyselySchemaPlan({ provider: "oracle" as never })],
    ["a bad Prisma table name", () => generatePrismaModel({ provider: "pg", tableName: "bad name" })],
    ["a bad Prisma model name", () => generatePrismaModel({ provider: "pg", modelName: "1x" })],
    ["an unknown Prisma provider", () => generatePrismaModel({ provider: "oracle" as never })],
    ["a bad guard table name", () => appendOnlyGuard({ provider: "pg", tableName: "bad name" })],
    ["an unknown guard provider", () => appendOnlyGuard({ provider: "oracle" as never })],
    [
      "a row of a table no plugin adds",
      () => opentrail({ database: memoryAdapter() }).options.database.getRow?.("nope", "k"),
    ],
    [
      "updateRow on the key",
      () => {
        const database = memoryAdapter();
        opentrail({ database, plugins: [marks] });
        return database.updateRow?.("marks", "k", { id: "x" }, { where: { field: "note", equals: null } });
      },
    ],
  ];

  it.each(cases)("throws an OpentrailError with a code for %s", async (_name, call) => {
    const error = await thrown(call);
    expect(error).toBeInstanceOf(OpentrailError);
    expect((error as OpentrailError).code).toBe("CONFIG");
    // One prefix: OpentrailError adds it, so the message itself must not.
    expect((error as Error).message).toMatch(/^\[opentrail\] (?!\[opentrail\])/);
  });
});
