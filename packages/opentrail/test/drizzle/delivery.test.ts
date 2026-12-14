import { afterAll, describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { definePlugin, opentrail, opentrailSchema } from "../../src/index";
import type { AuditEvent } from "../../src/types";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

function sinkPlugin() {
  const received: AuditEvent[] = [];
  const state = { fail: false };
  const plugin = definePlugin({
    id: "webhook-test",
    sink: {
      batchSize: 4,
      retry: { base: 0 },
      async send(events) {
        if (state.fail) throw new Error("down");
        received.push(...events);
      },
    },
  });
  return { plugin, received, state };
}

const region = definePlugin({
  id: "region",
  schema: { region: { type: "string", required: true, index: true }, reviewedAt: { type: "date" } },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

const TABLE = "outbox_event";
const MARKS = "outbox_delivery";

for (const target of testDatabases) {
  const schema = opentrailSchema({ plugins: [region, sinkPlugin().plugin], delivery: { tableName: MARKS } });
  const events = auditTable(target.provider, TABLE, schema.fields);
  const marks = pluginTable(target.provider, MARKS, schema.tables[MARKS] as never);
  let tdb: TestDatabase | undefined;
  const ready = async () => {
    if (!tdb) {
      tdb = await openDatabase(target);
      open.push(tdb);
      await tdb.createTables({ events, marks });
    }
    await tdb.truncate([events, marks]);
    return tdb;
  };
  const setup = async () => {
    const { db, syncTransactions } = await ready();
    const sink = sinkPlugin();
    const audit = opentrail({
      database: drizzleAdapter(db, { tableName: TABLE }),
      plugins: [region, sink.plugin],
      delivery: { tableName: MARKS },
      logger: { warn: () => {} },
    });
    return { db, syncTransactions, audit, ...sink };
  };

  describe(`delivery with Drizzle on ${target.name}`, () => {
    it("stores plugin columns and reads them back", async () => {
      const { audit } = await setup();
      const reviewedAt = new Date("2026-12-01T10:00:00.123Z");
      const logged = await audit.log({ action: "invoice.updated", fields: { reviewedAt } });
      const read = await audit.get(logged?.id as string);
      expect(read?.fields).toEqual({ region: "eu-west", reviewedAt });
      expect((await audit.query()).events[0]?.fields).toEqual({ region: "eu-west", reviewedAt });
    });

    it("sends every event once, keeps the mark, and catches up after a failure", async () => {
      const { audit, received, state, db } = await setup();
      for (let i = 0; i < 6; i++)
        await audit.log({ action: "invoice.updated", target: { type: "invoice", id: `${i}` } });
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 6, caughtUp: true });
      expect(received.map((e) => e.target?.id)).toEqual(["0", "1", "2", "3", "4", "5"]);
      expect(received[0]?.fields).toEqual({ region: "eu-west" });

      const [mark] = await db.select().from(marks);
      expect(mark).toMatchObject({ sinkId: "webhook-test", position: received[5]?.id, attempts: 0 });
      expect(mark.recent).toHaveLength(6);

      state.fail = true;
      await audit.log({ action: "invoice.paid" });
      await audit.log({ action: "invoice.paid" });
      const failed = await audit.deliver();
      expect(failed.sinks[0]?.error).toBeInstanceOf(Error);
      const [failedMark] = await db.select().from(marks);
      expect(failedMark).toMatchObject({ attempts: 1, lastError: "down", position: received[5]?.id });
      expect(failedMark.nextAttemptAt).toBeInstanceOf(Date);
      expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({
        id: "webhook-test",
        status: "failing",
        started: true,
        pending: 2,
        failures: 1,
        lastError: "down",
      });

      state.fail = false;
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 2, caughtUp: true });
      expect(new Set(received.map((e) => e.id)).size).toBe(8);
      expect(received).toHaveLength(8);
      expect((await audit.deliver()).sinks[0]?.sent).toBe(0);
      expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ status: "ok", pending: 0, lag: 0, failures: 0 });
    });

    it("never sends an event whose transaction rolled back, and sends one once it commits", async (t) => {
      const { audit, received, db, syncTransactions } = await setup();
      if (syncTransactions) t.skip();
      await db
        .transaction(async (tx: unknown) => {
          await audit.log({ action: "invoice.deleted" }, { tx });
          throw new Error("roll back");
        })
        .catch(() => {});
      await db.transaction(async (tx: unknown) => {
        await audit.log({ action: "invoice.created" }, { tx });
        // Not committed yet: a delivery run that happens now (outside the transaction) can't see it.
      });
      await audit.deliver();
      expect(received.map((e) => e.action)).toEqual(["invoice.created"]);
    });
  });
}
