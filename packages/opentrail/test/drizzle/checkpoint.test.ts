import { getTableColumns } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { appendOnlyGuard } from "../../src/guard";
import { idTimestamp, minIdAt } from "../../src/id";
import { definePlugin, opentrail, opentrailSchema, type StoredEvent } from "../../src/index";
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
  const setup = async (guard: boolean) => {
    tdb ??= await openOnce();
    await tdb.createTables({ events, checkpoints });
    if (guard) for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.exec(statement);
    const make = () =>
      opentrail({
        database: drizzleAdapter(tdb?.db, { tableName: TABLE }),
        plugins: [region],
        secret: SECRET,
        checkpoints: { tableName: CHECKPOINTS, delay: 0, maxEvents: 3 },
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

    it("keeps stored rows from INSERT OR REPLACE on SQLite", async ({ skip }) => {
      if (target.provider !== "sqlite") return skip();
      const { audit, db, exec } = await setup(true);
      await logSome(audit, 2);
      await audit.checkpoint();
      // REPLACE deletes the stored row and writes the new one, and fires no DELETE trigger doing it.
      for (const [table, change] of [
        [TABLE, `"action" = 'invoice.deleted'`],
        [CHECKPOINTS, `"count" = 9`],
      ]) {
        await exec(`CREATE TABLE "replace_copy" AS SELECT * FROM "${table}"`);
        await exec(`UPDATE "replace_copy" SET ${change}`);
        await exec(`INSERT OR REPLACE INTO "${table}" SELECT * FROM "replace_copy"`);
        await exec(`DROP TABLE "replace_copy"`);
      }
      expect((await db.select().from(events)).map((e: { action: string }) => e.action)).toEqual([
        "invoice.updated",
        "invoice.updated",
      ]);
      expect(await audit.verify()).toMatchObject({ ok: true, events: 2 });
    });

    it("keeps stored rows from INSERT OR REPLACE with the same rowid on SQLite", async ({ skip }) => {
      if (target.provider !== "sqlite") return skip();
      const { audit, db, exec } = await setup(true);
      await logSome(audit, 2);
      await audit.checkpoint();
      // A new key, but the rowid of a stored row: REPLACE would swap that row for this one.
      for (const table of [TABLE, CHECKPOINTS]) {
        await exec(`CREATE TABLE "replace_copy" AS SELECT * FROM "${table}" LIMIT 1`);
        await exec(`UPDATE "replace_copy" SET "id" = '00000000-0000-7000-8000-000000000000'`);
        const columns = Object.values(getTableColumns(table === TABLE ? events : checkpoints))
          .map((c) => `"${(c as { name: string }).name}"`)
          .join(", ");
        await exec(
          `INSERT OR REPLACE INTO "${table}" (rowid, ${columns}) SELECT (SELECT max(rowid) FROM "${table}"), ${columns} FROM "replace_copy"`,
        );
        await exec(`DROP TABLE "replace_copy"`);
      }
      expect(await audit.verify()).toMatchObject({ ok: true, events: 2 });
      // Rows without a rowid of their own still go in.
      await logSome(audit, 1);
      expect(await db.select().from(events)).toHaveLength(3);
    });

    it("refuses an update that changes only the case of a letter on MySQL", async ({ skip }) => {
      if (target.provider !== "mysql") return skip();
      const { audit, exec } = await setup(true);
      await audit.log({ action: "invoice.updated", actor: { type: "user", id: "u1", name: "Abebe Kebede" } });
      // MySQL's default collation says these are equal.
      for (const name of ["ABEBE KEBEDE", "Abébé Kebede"]) {
        await expect(exec(`UPDATE \`${TABLE}\` SET \`actor_name\` = '${name}'`)).rejects.toThrow(/append-only/);
      }
      expect((await audit.query({})).events[0]?.actor.name).toBe("Abebe Kebede");
    });

    it("blocks changes on Postgres with session_replication_role = replica", async ({ skip }) => {
      if (target.provider !== "pg") return skip();
      const { audit, db } = await setup(true);
      await logSome(audit, 1);
      await audit.checkpoint();
      // Replica mode turns ordinary triggers off, for replication tools; a superuser can set it.
      for (const change of [
        `UPDATE "${TABLE}" SET "action" = 'invoice.deleted'`,
        `DELETE FROM "${CHECKPOINTS}"`,
        `TRUNCATE "${TABLE}"`,
      ]) {
        const outcome = await db
          .transaction(async (tx: { execute(q: unknown): Promise<unknown> }) => {
            await tx.execute(sql.raw("SET LOCAL session_replication_role = replica"));
            return tx.execute(sql.raw(change)).then(
              () => "changed",
              () => "blocked",
            );
          })
          .catch(() => "blocked");
        expect(outcome).toBe("blocked");
      }
      expect(await audit.verify()).toMatchObject({ ok: true, events: 1 });
    });

    it("refuses every update on MySQL once a table has a column the guard wasn't made for", async ({ skip }) => {
      if (target.provider !== "mysql") return skip();
      const { audit, exec } = await setup(true);
      await logSome(audit, 1);
      await audit.checkpoint();
      // The guard lets an update through when every column it knows stays the same.
      for (const table of [TABLE, CHECKPOINTS]) {
        await exec(`ALTER TABLE \`${table}\` ADD COLUMN \`extra\` varchar(10) NULL`);
        await expect(exec(`UPDATE \`${table}\` SET \`extra\` = 'x'`)).rejects.toThrow(/Generate the guard again/);
      }
      expect(await audit.verify()).toMatchObject({ ok: true, events: 1 });
    });

    it("accepts a late event with a revision that reads back right after its checkpoint", async () => {
      const { audit, db } = await setup(true);
      await logSome(audit, 3);
      await audit.checkpoint();
      // A transaction that began before the checkpoint commits now, with an id inside its range.
      const adapter = drizzleAdapter(db, { tableName: TABLE });
      const first = ((await adapter.readAfter?.({ limit: 1 })) ?? [])[0] as StoredEvent;
      const late = { ...first, id: minIdAt(idTimestamp(first.id)), targetId: "inv_late" };
      await adapter.insert([late]);
      expect((await audit.verify()).problem).toMatchObject({ kind: "late", checkpoint: 1, eventId: late.id });
      await audit.acceptLate({ events: [late.id], reason: "An import that ran long" });
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 1, events: 4, accepted: 1 });
      // The revision of the newest checkpoint sorts after it; the next checkpoint follows the checkpoint.
      await logSome(audit, 1);
      expect((await audit.checkpoint()).created.map((c) => c.seq)).toEqual([2]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 6, accepted: 1 });
    });
  });
}
