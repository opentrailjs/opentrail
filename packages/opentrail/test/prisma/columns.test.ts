import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { opentrail, opentrailSchema } from "../../src/index";
import { generatePrismaModel } from "../../src/prisma/generate";
import { prismaAdapter } from "../../src/prisma/index";
import { RENAMED_CHECKS, RENAMED_EVENT_FIELDS, renamedOptions } from "../core/column-checks";
import { openDatabase, RENAMED_TABLES, type TestDatabase, testDatabases } from "./setup/databases";
import { RENAMED_FIELDS, RENAMED_SCHEMA } from "./setup/prepare-schema";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

describe("the renamed Prisma model", () => {
  it("is the one opentrailSchema makes for the renamed options", () => {
    // prepare.ts can't import the source, so it keeps its own copy: the two must match.
    expect(RENAMED_SCHEMA).toEqual(opentrailSchema(renamedOptions("pr").options));
    expect(RENAMED_FIELDS).toEqual(RENAMED_EVENT_FIELDS);
  });

  it("maps each renamed column, and names indexes after the columns", () => {
    const source = generatePrismaModel({
      provider: "pg",
      tableName: "pr_event",
      schema: RENAMED_SCHEMA,
      fields: RENAMED_FIELDS,
    });
    expect(source).toMatch(/^ {2}id +String +@id @map\("e_id"\)$/m);
    expect(source).toMatch(/^ {2}occurredAt +DateTime +@map\("e_occurred_at"\)/m);
    expect(source).toMatch(/^ {2}region +String +@map\("e_area"\)$/m);
    expect(source).toMatch(/^ {2}reviewedAt +DateTime\? +@map\("checked_on"\)/m);
    expect(source).toContain('@@index([region], map: "pr_event_e_area_idx")');
    // Plugin tables take each field's columnName.
    expect(source).toMatch(/^ {2}sinkId +String +@id @map\("sink"\)$/m);
    expect(source).toMatch(/^ {2}noteId +String +@id @map\("nid"\)$/m);
  });

  it("gives MySQL's key collation to the renamed key columns", async () => {
    const { prismaMysqlKeyCollation } = await import("../../src/prisma/generate");
    const sql = prismaMysqlKeyCollation("pr_event", RENAMED_FIELDS);
    expect(sql).toContain("MODIFY `e_idempotency_key`");
    expect(sql).not.toContain("`idempotency_key`");
  });

  it("refuses a rename of a field the table doesn't have, and two fields on one column", () => {
    expect(() => generatePrismaModel({ provider: "pg", fields: { occuredAt: "x" } })).toThrow(
      /"occuredAt" is not a field of the event table/,
    );
    expect(() => generatePrismaModel({ provider: "pg", fields: { occurredAt: "action" } })).toThrow(
      /both use the column "action"/,
    );
  });
});

for (const target of testDatabases) {
  let tdb: TestDatabase | undefined;
  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openDatabase(target);
      open.push(db);
      return db;
    })());
  beforeAll(async () => {
    await openOnce();
  }, 120_000);
  const ready = async () => {
    tdb ??= await openOnce();
    return tdb;
  };

  /** The table's column names, as the database has them. */
  const columns = async (table: string): Promise<string[]> => {
    const { prisma } = await ready();
    const rows = (
      target.provider === "sqlite"
        ? await prisma.$queryRawUnsafe(`PRAGMA table_info("${table}")`)
        : target.provider === "mysql"
          ? await prisma.$queryRawUnsafe(
              "SELECT column_name AS name FROM information_schema.columns WHERE table_name = ? AND table_schema = DATABASE()",
              table,
            )
          : await prisma.$queryRawUnsafe(
              "SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1",
              table,
            )
    ) as { name: string }[];
    return rows.map((r) => String(r.name));
  };

  describe(`renamed columns with Prisma on ${target.name}`, () => {
    for (const [name, check] of Object.entries(RENAMED_CHECKS)) {
      it(name, async () => {
        const { prisma, recreateProofTables } = await ready();
        await recreateProofTables(RENAMED_TABLES);
        const { options, sink } = renamedOptions("pr");
        const audit = opentrail({
          ...options,
          database: prismaAdapter(prisma, { tableName: "pr_event", fields: RENAMED_EVENT_FIELDS }),
        });
        await check({ audit, sink, prefix: "pr", columns });
      });
    }
  });
}
