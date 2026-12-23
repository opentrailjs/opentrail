import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  personalData: { tableName: "kept_subject_key" },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("the retention test schema matches opentrailSchema()", () => {
  expect(opentrailSchema(options)).toEqual(KEPT_SCHEMA);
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
  const setup = async () => {
    tdb ??= await openOnce();
    await tdb.recreateProofTables(KEPT_TABLES);
    const guardSql = appendOnlyGuard({
      provider: target.provider,
      tableName: TABLE,
      schema: KEPT_SCHEMA,
      checkpointTable: "kept_checkpoint",
      retentionTable: "kept_retention",
      holdTable: "kept_hold",
      keep: "365d",
    });
    for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.migrate(statement);
    const prisma = tdb.prisma;
    const database = prismaAdapter(prisma, { tableName: TABLE });
    /** An instance on these tables, as one server has. */
    const server = () =>
      opentrail({
        database: prismaAdapter(prisma, { tableName: TABLE }),
        secret: SECRET,
        checkpoints: { tableName: "kept_checkpoint", delay: 0, maxEvents: 3 },
        retention: { keep: "365d", tableName: "kept_retention", holdTableName: "kept_hold" },
        personalData: { tableName: "kept_subject_key", cacheTtl: 0 },
      });
    const audit = server();
    const old = oldEvents(6, 400);
    await database.insert(old);
    const fresh = await audit.log({ action: "invoice.created", organizationId: "org_1" });
    await sleep(5);
    return { prisma, audit, old, fresh, server };
  };

  describe(`retention with Prisma on ${target.name}`, () => {
    it("erases a person from several servers at the same moment", async () => {
      // Nothing was logged for this person, so no server finds a key row: each one writes it.
      const { server } = await setup();
      const servers = Array.from({ length: 4 }, server);
      const results = await Promise.all(servers.map((s) => s.erase("user_never_seen")));
      expect(results.map((r) => r.subjectId)).toEqual(Array(4).fill("user_never_seen"));
      for (const s of servers) expect(await s.erase("user_never_seen")).toMatchObject({ alreadyErased: true });
    });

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

    it("locks one person's data, keeps it while a hold names them, then erases it", async () => {
      const { prisma, audit } = await setup();
      const logged = await audit.log({
        action: "user.updated",
        actor: { type: "user", id: "user_1", name: "Ada" },
        target: { type: "user", id: "user_1", name: "Ada" },
        context: { ip: "10.0.0.1" },
        changes: { email: { before: "ada@old.test", after: "ada@new.test" } },
      });
      expect(logged?.actor?.name).toBe("Ada");
      const row = await prisma.keptEvent.findUnique({ where: { id: logged?.id } });
      // With its quotes: encrypted values are random base64, which holds "Ada" now and then.
      expect(JSON.stringify(row)).not.toContain('"Ada"');
      expect(JSON.stringify(row)).not.toContain("ada@old.test");
      expect(await prisma.keptSubjectKey.count()).toBe(1);

      const hold = await audit.holds.place({ reason: "Case 9", actor: { id: "user_1" } });
      await expect(audit.erase("user_1")).rejects.toMatchObject({ code: "LEGAL_HOLD" });
      await audit.holds.release(hold.id, { reason: "Closed" });
      await audit.checkpoint();
      expect(await audit.erase("user_1", { reason: "Request 7" })).toMatchObject({ alreadyErased: false });
      const read = await audit.get(logged?.id as string);
      expect(read?.erased).toEqual(["actor", "target"]);
      expect(read?.context?.ip).toBeUndefined();
      expect(read?.changes?.email).toEqual({ before: "[ERASED]", after: "[ERASED]" });
      await sleep(5);
      await audit.checkpoint();
      expect(await audit.verify()).toMatchObject({ ok: true });
    });
  });
}
