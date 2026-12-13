import { afterAll, describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { appendOnlyGuard } from "../../src/guard";
import { definePlugin, opentrail, opentrailSchema } from "../../src/index";
import { openDatabase, sql, type TestDatabase, testDatabases } from "./setup/databases";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";
const TABLE = "proof_event";
const CHECKPOINTS = "proof_checkpoint";

const region = definePlugin({
  id: "region",
  schema: { region: { type: "string" }, reviewedAt: { type: "date" } },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const target of testDatabases) {
  const options = { plugins: [region], checkpoints: { tableName: CHECKPOINTS } };
  const schema = opentrailSchema(options);
  const events = auditTable(target.provider, TABLE, schema.fields);
  const checkpoints = pluginTable(target.provider, CHECKPOINTS, schema.tables[CHECKPOINTS] as never);
  const guardSql = appendOnlyGuard({
    provider: target.provider,
    tableName: TABLE,
    schema,
    checkpointTable: CHECKPOINTS,
  });
  let tdb: TestDatabase | undefined;

  /** Fresh tables each time: the guard blocks the DELETE a truncate would use. */
  const setup = async (guard: boolean) => {
    if (!tdb) {
      tdb = await openDatabase(target);
      open.push(tdb);
    }
    await tdb.createTables({ events, checkpoints });
    if (guard) for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.exec(statement);
    const make = () =>
      opentrail({
        database: drizzleAdapter(tdb?.db, { tableName: TABLE }),
        plugins: [region],
        checkpoints: { secret: SECRET, tableName: CHECKPOINTS, delay: 0, maxEvents: 3 },
      });
    return { db: tdb.db, exec: tdb.exec, audit: make(), make };
  };

  const logSome = async (audit: Awaited<ReturnType<typeof setup>>["audit"], n: number) => {
    for (let i = 0; i < n; i++) {
      await audit.log({
        action: "invoice.updated",
        target: { type: "invoice", id: `inv_${i}` },
        changes: { amount: { before: i, after: i + 1 } },
        metadata: { note: "ünïcode ✓", nested: { b: [1, 2], a: null } },
        fields: i === 0 ? { reviewedAt: new Date("2026-12-01T10:00:00.123Z") } : {},
      });
    }
    await sleep(5);
  };

  describe(`checkpoints with Drizzle on ${target.name}`, () => {
    it("writes a checkpoint chain that verifies after reading back", async () => {
      const { audit } = await setup(false);
      await logSome(audit, 7);
      const { created } = await audit.checkpoint();
      expect(created.map((c) => c.count)).toEqual([3, 3, 1]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 3, events: 7 });
      expect((await audit.checkpoint()).created).toEqual([]);
    });

    it("names an event changed in the database", async () => {
      const { audit, exec } = await setup(false);
      await logSome(audit, 4);
      await audit.checkpoint();
      const [row] = await audit.query({ limit: 1 }).then((r) => r.events);
      const q = target.provider === "mysql" ? "`" : '"';
      await exec(`UPDATE ${q}${TABLE}${q} SET ${q}action${q} = 'invoice.deleted' WHERE ${q}id${q} = '${row?.id}'`);
      expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: row?.id });
    });

    it("makes one chain from two runs at once", async () => {
      const { audit, make } = await setup(false);
      await logSome(audit, 6);
      await Promise.all([audit.checkpoint(), make().checkpoint()]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 6 });
    });
  });

  describe(`append-only guard on ${target.name}`, () => {
    it("blocks updates and deletes but not writes, repeats or checkpoints", async () => {
      const { audit, db } = await setup(true);
      await logSome(audit, 4);
      const first = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      const again = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      expect(again?.id).toBe(first?.id);
      await sleep(5);
      expect((await audit.checkpoint()).created).toHaveLength(2);
      expect(await audit.verify()).toMatchObject({ ok: true, events: 5 });

      await expect(db.update(events).set({ action: "invoice.deleted" })).rejects.toThrow();
      await expect(db.delete(events)).rejects.toThrow();
      await expect(db.update(checkpoints).set({ count: 9 })).rejects.toThrow();
      await expect(db.delete(checkpoints)).rejects.toThrow();
      if (target.provider === "pg") await expect(db.execute(sql.raw(`TRUNCATE "${TABLE}"`))).rejects.toThrow();
      expect(await audit.verify()).toMatchObject({ ok: true, events: 5 });
    });
  });
}
