import { afterAll, describe, expect, it } from "vitest";
import { appendOnlyGuard } from "../../src/guard";
import { opentrail, opentrailSchema } from "../../src/index";
import { prismaAdapter } from "../../src/prisma/index";
import { oldEvents } from "../core/old-events";
import { KEPT_TABLES, openDatabase, type TestDatabase, testDatabases } from "./setup/databases";
import { KEPT_SCHEMA } from "./setup/prepare-schema";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";
const TABLE = "kept_event";
const options = {
  checkpoints: { tableName: "kept_checkpoint" },
  retention: { tableName: "kept_retention", holdTableName: "kept_hold" },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("the retention test schema matches opentrailSchema()", () => {
  expect(opentrailSchema(options)).toEqual(KEPT_SCHEMA);
});

for (const target of testDatabases) {
  let tdb: TestDatabase | undefined;
  const setup = async () => {
    if (!tdb) {
      tdb = await openDatabase(target);
      open.push(tdb);
    }
    await tdb.recreateProofTables(KEPT_TABLES);
    const guardSql = appendOnlyGuard({
      provider: target.provider,
      tableName: TABLE,
      schema: KEPT_SCHEMA,
      checkpointTable: "kept_checkpoint",
      retentionTable: "kept_retention",
      keep: "365d",
    });
    for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.migrate(statement);
    const prisma = tdb.prisma;
    const database = prismaAdapter(prisma, { tableName: TABLE });
    const audit = opentrail({
      database,
      checkpoints: { secret: SECRET, tableName: "kept_checkpoint", delay: 0, maxEvents: 3 },
      retention: { keep: "365d", tableName: "kept_retention", holdTableName: "kept_hold" },
    });
    const old = oldEvents(6, 400);
    await database.insert(old);
    const fresh = await audit.log({ action: "invoice.created", organizationId: "org_1" });
    await sleep(5);
    return { prisma, audit, old, fresh };
  };

  describe(`retention with Prisma on ${target.name}`, () => {
    it("prunes under the guard, keeps held events, and verify still passes", async () => {
      const { prisma, audit, old, fresh } = await setup();
      expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([3, 3, 1]);
      const hold = await audit.holds.place({ reason: "Case 7", organizationId: "org_1" });
      // org_1 has old events 0 and 3.
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 4, held: 2 });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 4 });
      expect(await audit.get(old[3]?.id as string)).not.toBeNull();

      await expect(prisma.keptEvent.delete({ where: { id: fresh?.id } })).rejects.toThrow();
      await expect(prisma.keptEvent.updateMany({ data: { action: "invoice.deleted" } })).rejects.toThrow();
      await expect(prisma.keptRetention.deleteMany({})).rejects.toThrow();

      await audit.holds.release(hold.id, { reason: "Closed" });
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 2, held: 0 });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 6 });
      const [listed] = await audit.holds.list();
      expect(listed).toMatchObject({ active: false, releaseReason: "Closed", organizationId: "org_1" });
      expect(listed?.createdAt).toBeInstanceOf(Date);

      const csv = await new Response(await audit.export({ format: "csv" })).text();
      expect(csv.split("\r\n")[0]).toMatch(/^id,occurred_at,action/);
    });
  });
}
