import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { definePlugin, type OpentrailPlugin, opentrail, opentrailSchema, rejected } from "../../src/index";
import { toStoredEvent } from "../../src/stored";
import type { AuditEvent } from "../../src/types";
import { checkDeadLetters, skippingSink } from "../core/dead-letter-checks";
import { checkJsonNull, checkJsonValues, NOTE_TABLE, notesPlugin } from "../core/json-checks";
import { checkOneSender, checkUpdateRow } from "../core/lease-checks";
import { idAt } from "../core/old-events";
import { checkDeleteRow, checkSharedCount } from "../core/rate-limit-checks";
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
  schema: {
    region: { type: "string", required: true, index: true },
    reviewedAt: { type: "date" },
    tags: { type: "json" },
  },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

const TABLE = "outbox_event";
const MARKS = "outbox_delivery";
const LETTERS = "outbox_dead_letter";
const NOTES = "outbox_note";
const RATES = "outbox_rate_limit";

for (const target of testDatabases) {
  const schema = opentrailSchema({
    plugins: [region, sinkPlugin().plugin, skippingSink().plugin],
    delivery: { tableName: MARKS, deadLetterTableName: LETTERS },
    rateLimit: { storage: "database", tableName: RATES },
  });
  const events = auditTable(target.provider, TABLE, schema.fields);
  const marks = pluginTable(target.provider, MARKS, schema.tables[MARKS] as never);
  const letters = pluginTable(target.provider, LETTERS, schema.tables[LETTERS] as never);
  const notes = pluginTable(target.provider, NOTES, NOTE_TABLE as never);
  const rates = pluginTable(target.provider, RATES, schema.tables[RATES] as never);
  let tdb: TestDatabase | undefined;
  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openDatabase(target);
      open.push(db);
      await db.createTables({ events, marks, letters, notes, rates });
      return db;
    })());
  beforeAll(async () => {
    await openOnce();
  }, 120_000);
  const ready = async () => {
    tdb ??= await openOnce();
    await tdb.truncate([events, marks, letters, notes, rates]);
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
    it("keeps a dead letter for a refused event and sends it again", async () => {
      const { db } = await setup();
      const sink = skippingSink();
      const audit = opentrail({
        database: drizzleAdapter(db, { tableName: TABLE }),
        plugins: [region, sink.plugin],
        delivery: { tableName: MARKS, deadLetterTableName: LETTERS },
        logger: { warn: () => {} },
      });
      await checkDeadLetters(audit, sink);
    });

    it("updateRow changes a mark only while a field still holds the value", async () => {
      const { audit } = await setup();
      await checkUpdateRow(audit.options.database, MARKS);
    });

    it("deleteRow removes a rate limit count only while its token still holds the value", async () => {
      const { db } = await setup();
      await checkDeleteRow(
        opentrail({
          database: drizzleAdapter(db, { tableName: TABLE }),
          ...{ rateLimit: { storage: "database", tableName: RATES } },
        }).options.database,
        RATES,
      );
    });

    it("counts two servers' requests together in the rate limit table, exactly", async () => {
      const { db } = await setup();
      await checkSharedCount((o) => opentrail({ database: drizzleAdapter(db, { tableName: TABLE }), ...o }), RATES);
    });

    it("keeps JSON values as they went in, strings that look like JSON too", async () => {
      const { audit } = await setup();
      await checkJsonValues(audit.options.database, MARKS);
      for (const tags of ["[1]", '{"a":1}', ["a", { b: 1 }]]) {
        const logged = await audit.log({ action: "invoice.updated", fields: { tags } });
        expect((await audit.get(logged?.id as string))?.fields?.tags).toEqual(tags);
      }
    });

    it("sets an optional JSON field of a plugin table back to null", async () => {
      const { db } = await ready();
      const audit = opentrail({ database: drizzleAdapter(db, { tableName: TABLE }), plugins: [notesPlugin(NOTES)] });
      await checkJsonNull(audit.options.database, NOTES);
    });

    it("sends each event once when two processes deliver at the same time", async () => {
      const { db } = await setup();
      const make = (sink: OpentrailPlugin) =>
        opentrail({
          database: drizzleAdapter(db, { tableName: TABLE }),
          plugins: [region, sink],
          delivery: { tableName: MARKS },
          logger: { warn: () => {} },
        });
      await checkOneSender(make, 10);
    });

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
      expect(mark).toMatchObject({ sinkId: "webhook-test", attempts: 0 });
      // The events are younger than the window: the position stays below them, and they are remembered.
      expect(String(mark.position) < String(received[0]?.id)).toBe(true);
      expect(mark.recent).toHaveLength(6);

      state.fail = true;
      await audit.log({ action: "invoice.paid" });
      await audit.log({ action: "invoice.paid" });
      const failed = await audit.deliver();
      expect(failed.sinks[0]?.error).toBeInstanceOf(Error);
      const [failedMark] = await db.select().from(marks);
      expect(failedMark).toMatchObject({ attempts: 1, lastError: "down", position: mark.position });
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

    it("sends each event once with more than 2000 in the window, and skips a refused one", async () => {
      const { db } = await ready();
      const received = new Map<string, number>();
      const plugin = definePlugin({
        id: "webhook-test",
        sink: {
          batchSize: 500,
          onRejected: "skip",
          async send(batch) {
            if (batch.some((e) => e.action === "bad.event")) throw rejected("413 Payload Too Large");
            for (const e of batch) received.set(e.id, (received.get(e.id) ?? 0) + 1);
          },
        },
      });
      const database = drizzleAdapter(db, { tableName: TABLE });
      const audit = opentrail({
        database,
        plugins: [region, plugin],
        delivery: { tableName: MARKS, deadLetterTableName: LETTERS, window: "3s" },
        logger: { warn: () => {} },
      });
      const first = toStoredEvent((await audit.log({ action: "invoice.updated" })) as AuditEvent);
      const now = Date.now();
      await database.insert(
        Array.from({ length: 2200 }, (_, i) => ({
          ...first,
          id: idAt(now - 2_000 + Math.floor(i / 2)),
          idempotencyKey: null,
        })),
      );
      await audit.log({ action: "bad.event" });
      // More than 2000 events are younger than the window: those past the remembered ones wait until they are older.
      const firstRun = (await audit.deliver({ maxBatches: 50 })).sinks[0];
      await new Promise((resolve) => setTimeout(resolve, 3_100));
      const secondRun = (await audit.deliver({ maxBatches: 50 })).sinks[0];
      expect((firstRun?.sent ?? 0) + (secondRun?.sent ?? 0)).toBe(2201);
      expect((firstRun?.skipped ?? 0) + (secondRun?.skipped ?? 0)).toBe(1);
      expect(secondRun).toMatchObject({ caughtUp: true });
      expect((await audit.deliver({ maxBatches: 50 })).sinks[0]).toMatchObject({ sent: 0, caughtUp: true });
      await audit.log({ action: "invoice.paid" });
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
      expect(received.size).toBe(2202);
      expect([...received.values()].every((n) => n === 1)).toBe(true);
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
