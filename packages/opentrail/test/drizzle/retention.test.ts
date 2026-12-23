import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { appendOnlyGuard } from "../../src/guard";
import { opentrail, opentrailSchema } from "../../src/index";
import { checkHoldGuard } from "../core/hold-guard-checks";
import { oldEvents } from "../core/old-events";
import { openDatabase, sql, type TestDatabase, testDatabases } from "./setup/databases";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";
const TABLE = "kept_event";
const CHECKPOINTS = "kept_checkpoint";
const RECORDS = "kept_retention";
const HOLDS = "kept_hold";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const target of testDatabases) {
  const options = {
    checkpoints: { tableName: CHECKPOINTS },
    retention: { tableName: RECORDS, holdTableName: HOLDS },
  };
  const schema = opentrailSchema(options);
  const events = auditTable(target.provider, TABLE, schema.fields);
  const tables = {
    events,
    checkpoints: pluginTable(target.provider, CHECKPOINTS, schema.tables[CHECKPOINTS] as never),
    records: pluginTable(target.provider, RECORDS, schema.tables[RECORDS] as never),
    holds: pluginTable(target.provider, HOLDS, schema.tables[HOLDS] as never),
  };
  const guardSql = appendOnlyGuard({
    provider: target.provider,
    tableName: TABLE,
    schema,
    checkpointTable: CHECKPOINTS,
    retentionTable: RECORDS,
    holdTable: HOLDS,
    keep: "365d",
  });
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
  const setup = async (opts: { guard: boolean; checkpoints: boolean }) => {
    tdb ??= await openOnce();
    await tdb.createTables(tables);
    if (opts.guard) for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.exec(statement);
    const database = drizzleAdapter(tdb.db, { tableName: TABLE });
    const audit = opentrail({
      database,
      retention: { keep: "365d", tableName: RECORDS, holdTableName: HOLDS },
      ...(opts.checkpoints ? { secret: SECRET, checkpoints: { tableName: CHECKPOINTS, delay: 0, maxEvents: 3 } } : {}),
    });
    const old = oldEvents(6, 400);
    await database.insert(old);
    const fresh = await audit.log({ action: "invoice.created", organizationId: "org_1" });
    await audit.log({ action: "invoice.created", organizationId: "org_2" });
    await sleep(5);
    return { db: tdb.db, exec: tdb.exec, audit, old, fresh };
  };

  describe(`retention with Drizzle on ${target.name}`, () => {
    it("prunes under the guard, keeps held events, and verify still passes", async () => {
      const { audit, db, old, fresh } = await setup({ guard: true, checkpoints: true });
      expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([3, 3, 2]);
      const hold = await audit.holds.place({ reason: "Case 7", target: { type: "invoice", id: "inv_4" } });

      expect(await audit.prune()).toMatchObject({ ok: true, removed: 5, held: 1 });
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 3, removed: 5 });
      expect(await audit.get(old[4]?.id as string)).not.toBeNull();
      expect(await audit.get(old[0]?.id as string)).toBeNull();

      // The guard still blocks new events, updates and the record table.
      await expect(db.delete(events).where(eq(events.id, fresh?.id as string))).rejects.toThrow();
      await expect(db.update(events).set({ action: "invoice.deleted" })).rejects.toThrow();
      await expect(db.delete(tables.records)).rejects.toThrow();

      await audit.holds.release(hold.id);
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 1 });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 6 });
      expect((await audit.holds.list())[0]).toMatchObject({ id: hold.id, active: false, reason: "Case 7" });
    });

    it("keeps a new event from a Postgres role that puts its own clock first", async ({ skip }) => {
      if (target.provider !== "pg") return skip();
      const { db, audit, fresh } = await setup({ guard: true, checkpoints: true });
      const run = (text: string) => db.execute(sql.raw(text));
      await run("DROP SCHEMA IF EXISTS dr_clock CASCADE");
      await run("CREATE SCHEMA dr_clock");
      await run(
        "CREATE FUNCTION dr_clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '2999-01-01'::timestamptz $$",
      );
      const outcome = await db
        .transaction(async (tx: { execute(q: unknown): Promise<unknown> }) => {
          await tx.execute(sql.raw("SET LOCAL search_path = dr_clock, pg_catalog, public"));
          await tx.execute(sql.raw(`DELETE FROM "${TABLE}" WHERE "id" = '${fresh?.id}'`));
          return "deleted";
        })
        .catch((e: Error) => String((e.cause as Error | undefined)?.message ?? e.message));
      await run("DROP SCHEMA dr_clock CASCADE");
      expect(outcome).toMatch(/append-only/);
      expect(await audit.get(fresh?.id as string)).not.toBeNull();
    });

    it("lets a legal hold be released and nothing else under the guard", async () => {
      const { audit, exec } = await setup({ guard: true, checkpoints: false });
      await checkHoldGuard(audit, exec, HOLDS, target.provider);
    });

    it("catches a held event deleted behind its back", async () => {
      const { audit, db, old } = await setup({ guard: true, checkpoints: true });
      await audit.checkpoint();
      await audit.holds.place({ reason: "Case 8", target: { type: "invoice", id: "inv_4" } });
      await audit.prune();
      // The guard lets old events go, but verify knows retention kept this one.
      await db.delete(events).where(eq(events.id, old[4]?.id as string));
      expect((await audit.verify()).problem).toMatchObject({ kind: "deleted", checkpoint: 2 });
    });

    it("removes a checkpoint larger than the database's parameter limit, after a failed delete", async () => {
      tdb ??= await openOnce();
      await tdb.createTables(tables);
      const database = drizzleAdapter(tdb.db, { tableName: TABLE });
      const deleteEvents = database.deleteEvents?.bind(database) as (ids: string[]) => Promise<number>;
      let fail = true;
      const audit = opentrail({
        database: {
          ...database,
          deleteEvents: async (ids) => {
            if (fail) {
              fail = false;
              throw new Error("timeout");
            }
            return deleteEvents(ids);
          },
        },
        retention: { keep: "365d", tableName: RECORDS, holdTableName: HOLDS, maxEvents: 5000 },
        secret: SECRET,
        checkpoints: { tableName: CHECKPOINTS, delay: 0, maxEvents: 2200 },
      });
      // More ids than SQL Server (2100) or older SQLite (999) take in one statement.
      await database.insert(oldEvents(2200, 400));
      expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([2200]);
      await expect(audit.prune()).rejects.toThrow("timeout");
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 2200, done: true });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 2200 });
    });

    it("prunes and exports without checkpoints", async () => {
      const { audit } = await setup({ guard: true, checkpoints: false });
      const before = await new Response(await audit.export({ format: "csv", organizationId: "org_1" })).text();
      // Header, two old events in org_1 and one new one.
      expect(before.trim().split("\r\n")).toHaveLength(4);
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 6 });
      const after = await new Response(await audit.export({ format: "ndjson" })).text();
      expect(
        after
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l).action),
      ).toEqual(["audit_log.pruned", "invoice.created", "invoice.created"]);
    });
  });
}
