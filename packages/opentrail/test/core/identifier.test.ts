import { getTableConfig as mysqlConfig } from "drizzle-orm/mysql-core";
import { getTableConfig as pgConfig } from "drizzle-orm/pg-core";
import { getTableConfig as sqliteConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { generateDrizzleSchema } from "../../src/drizzle/generate";
import { auditTable } from "../../src/drizzle/schema";
import { appendOnlyGuard } from "../../src/guard";
import { identifier, opentrailSchema } from "../../src/index";
import { generateKyselySchema } from "../../src/kysely/sql";
import { generatePrismaModel } from "../../src/prisma/generate";

/** 62 characters: every name made from it is longer than Postgres keeps. */
const LONG = `audit_${"x".repeat(56)}`;
const schema = opentrailSchema({
  plugins: [{ id: "r", schema: { reviewerRegion: { type: "string", index: true } } }],
});
/** Every quoted name made from the table's, but not the table's own. */
const names = (text: string) =>
  [...text.matchAll(/["`[](audit_x[A-Za-z0-9_]*)["`\]]/g)].map((m) => m[1] as string).filter((n) => n !== LONG);
/** Each name fits, and no two of the indexes share one. */
const fits = (list: string[], unique = true) => {
  expect(list.length).toBeGreaterThan(0);
  for (const name of list) expect(name.length, name).toBeLessThanOrEqual(63);
  if (unique) expect(new Set(list).size).toBe(list.length);
};

describe("identifier", () => {
  it("keeps a name of up to 63 characters, and shortens a longer one with a hash of all of it", () => {
    expect(identifier("audit_event_actor_idx")).toBe("audit_event_actor_idx");
    expect(identifier("x".repeat(63))).toBe("x".repeat(63));
    const a = identifier(`${LONG}_organization_idx`);
    const b = identifier(`${LONG}_target_idx`);
    expect(a).toHaveLength(63);
    expect(b).toHaveLength(63);
    expect(a).not.toBe(b);
    expect(identifier(`${LONG}_organization_idx`)).toBe(a);
  });

  it("keeps every index and trigger name within 63 characters, for a long table name", () => {
    for (const provider of ["pg", "mysql", "sqlite"] as const) {
      fits(names(generateDrizzleSchema({ provider, tableName: LONG, schema })));
      fits(names(generatePrismaModel({ provider, tableName: LONG, schema })));
      // The guard drops each trigger before it creates it again: each name comes twice.
      fits(names(appendOnlyGuard({ provider, tableName: LONG, schema })), false);
      const table = auditTable(provider, LONG, schema.fields) as never;
      const config =
        provider === "pg" ? pgConfig(table) : provider === "mysql" ? mysqlConfig(table) : sqliteConfig(table);
      fits((config.indexes as { config: { name?: string } }[]).map((i) => i.config.name ?? ""));
    }
    for (const provider of ["pg", "mysql", "sqlite", "mssql"] as const) {
      fits(names(generateKyselySchema({ provider, tableName: LONG, schema })));
    }
  });
});
