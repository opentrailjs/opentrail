import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as kit from "drizzle-kit/api";
import { describe, expect, it } from "vitest";
import { generateDrizzleSchema } from "../../src/drizzle/generate";
import { auditTable, type DrizzleProvider } from "../../src/drizzle/schema";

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

  it("refuses unsafe names", () => {
    expect(() => generateDrizzleSchema({ provider: "pg", tableName: "a-b" })).toThrow(/table name/);
    expect(() => generateDrizzleSchema({ provider: "pg", exportName: "1x" })).toThrow(/export name/);
    // @ts-expect-error an unknown provider
    expect(() => generateDrizzleSchema({ provider: "oracle" })).toThrow(/provider/);
  });
});
