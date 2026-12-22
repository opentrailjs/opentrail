import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definePlugin, type OpentrailPlugin, opentrail, opentrailSchema } from "../../src/index";
import { prismaAdapter } from "../../src/prisma/index";
import type { AuditEvent } from "../../src/types";
import { checkDeadLetters, skippingSink } from "../core/dead-letter-checks";
import { checkJsonNull, checkJsonValues, notesPlugin } from "../core/json-checks";
import { checkOneSender, checkUpdateRow } from "../core/lease-checks";
import { checkDeleteRow, checkSharedCount } from "../core/rate-limit-checks";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";
import { OUTBOX_SCHEMA } from "./setup/prepare-schema";

const RATES = "outbox_rate_limit";
const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const region = definePlugin({
  id: "region",
  schema: { region: { type: "string", required: true, index: true }, reviewedAt: { type: "date" } },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

function sinkPlugin() {
  const received: AuditEvent[] = [];
  const state = { fail: false };
  const plugin = definePlugin({
    id: "webhook-test",
    sink: {
      batchSize: 4,
      retry: { base: 0 },
      onRejected: "skip",
      async send(events) {
        if (state.fail) throw new Error("down");
        received.push(...events);
      },
    },
  });
  return { plugin, received, state };
}

it("the test schema matches what the plugins ask for", () => {
  expect(
    opentrailSchema({
      plugins: [region, sinkPlugin().plugin, notesPlugin("outbox_note")],
      delivery: { tableName: "outbox_delivery", deadLetterTableName: "outbox_dead_letter" },
      rateLimit: { storage: "database", tableName: RATES },
    }),
  ).toEqual(OUTBOX_SCHEMA);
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
    await tdb.truncate();
    const sink = sinkPlugin();
    const audit = opentrail({
      database: prismaAdapter(tdb.prisma, { tableName: "outbox_event" }),
      plugins: [region, sink.plugin],
      delivery: { tableName: "outbox_delivery", deadLetterTableName: "outbox_dead_letter" },
      logger: { warn: () => {} },
    });
    return { prisma: tdb.prisma, audit, ...sink };
  };

  describe(`delivery with Prisma on ${target.name}`, () => {
    it("keeps a dead letter for a refused event and sends it again", async () => {
      const { prisma } = await setup();
      const sink = skippingSink();
      const audit = opentrail({
        database: prismaAdapter(prisma, { tableName: "outbox_event" }),
        plugins: [region, sink.plugin],
        delivery: { tableName: "outbox_delivery", deadLetterTableName: "outbox_dead_letter" },
        logger: { warn: () => {} },
      });
      await checkDeadLetters(audit, sink);
    });

    it("updateRow changes a mark only while a field still holds the value", async () => {
      const { audit } = await setup();
      await checkUpdateRow(audit.options.database, "outbox_delivery");
    });

    it("deleteRow removes a rate limit count only while its token still holds the value", async () => {
      const { prisma } = await setup();
      await checkDeleteRow(
        opentrail({
          database: prismaAdapter(prisma, { tableName: "outbox_event" }),
          ...{ rateLimit: { storage: "database", tableName: RATES } },
        }).options.database,
        RATES,
      );
    });

    it("counts two servers' requests together in the rate limit table, exactly", async () => {
      const { prisma } = await setup();
      await checkSharedCount(
        (o) => opentrail({ database: prismaAdapter(prisma, { tableName: "outbox_event" }), ...o }),
        RATES,
      );
    });

    it("keeps JSON values as they went in, strings that look like JSON too", async () => {
      const { audit } = await setup();
      await checkJsonValues(audit.options.database, "outbox_delivery");
    });

    it("sets an optional JSON field of a plugin table back to null", async () => {
      const { prisma } = await setup();
      const audit = opentrail({
        database: prismaAdapter(prisma, { tableName: "outbox_event" }),
        plugins: [notesPlugin("outbox_note")],
      });
      await checkJsonNull(audit.options.database, "outbox_note");
      // Stored as SQL NULL, which Prisma reads back as null just like the JSON value null.
      const [row] = (await prisma.$queryRawUnsafe("SELECT COUNT(*) AS n FROM outbox_note WHERE data IS NULL")) as {
        n: unknown;
      }[];
      expect(Number(row?.n)).toBe(1);
    });

    it("never stores a value cut short, an event with an idempotency key included", async () => {
      const { prisma } = await setup();
      const audit = opentrail({
        database: prismaAdapter(prisma, { tableName: "outbox_event" }),
        plugins: [region],
        onError: "throw",
      });
      // An indexed string field is VARCHAR(255) on MySQL.
      const long = "r".repeat(300);
      const write = audit.log({ action: "invoice.updated", fields: { region: long }, idempotencyKey: "k-long" });
      if (target.provider === "mysql") {
        await expect(write).rejects.toThrow();
        expect((await audit.query()).events).toHaveLength(0);
      } else {
        await write;
        expect((await audit.query()).events[0]?.fields?.region).toBe(long);
      }
    });

    it("sends each event once when two processes deliver at the same time", async () => {
      const { prisma } = await setup();
      const make = (sink: OpentrailPlugin) =>
        opentrail({
          database: prismaAdapter(prisma, { tableName: "outbox_event" }),
          plugins: [region, sink],
          delivery: { tableName: "outbox_delivery", deadLetterTableName: "outbox_dead_letter" },
          logger: { warn: () => {} },
        });
      await checkOneSender(make, 10);
    });

    it("stores plugin columns and reads them back", async () => {
      const { audit } = await setup();
      const reviewedAt = new Date("2026-12-01T10:00:00.123Z");
      const logged = await audit.log({ action: "invoice.updated", fields: { reviewedAt } });
      expect((await audit.get(logged?.id as string))?.fields).toEqual({ region: "eu-west", reviewedAt });
    });

    it("sends every event once, keeps the mark, and catches up after a failure", async () => {
      const { audit, received, state, prisma } = await setup();
      for (let i = 0; i < 6; i++)
        await audit.log({ action: "invoice.updated", target: { type: "invoice", id: `${i}` } });
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 6, caughtUp: true });
      expect(received.map((e) => e.target?.id)).toEqual(["0", "1", "2", "3", "4", "5"]);

      const mark = await prisma.outboxDelivery.findUnique({ where: { sinkId: "webhook-test" } });
      expect(mark).toMatchObject({ attempts: 0 });
      // The events are younger than the window: the position stays below them.
      expect(String(mark?.position) < String(received[0]?.id)).toBe(true);

      state.fail = true;
      await audit.log({ action: "invoice.paid" });
      expect((await audit.deliver()).sinks[0]?.error).toBeInstanceOf(Error);
      expect(await prisma.outboxDelivery.findUnique({ where: { sinkId: "webhook-test" } })).toMatchObject({
        attempts: 1,
        lastError: "down",
      });
      expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({
        id: "webhook-test",
        status: "failing",
        started: true,
        pending: 1,
        failures: 1,
        lastError: "down",
      });

      state.fail = false;
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
      expect(received).toHaveLength(7);
      expect((await audit.deliver()).sinks[0]?.sent).toBe(0);
      expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ status: "ok", pending: 0, lag: 0, failures: 0 });
    });

    it("never sends an event whose transaction rolled back", async () => {
      const { audit, received, prisma } = await setup();
      await prisma
        .$transaction(async (tx: unknown) => {
          await audit.log({ action: "invoice.deleted" }, { tx });
          throw new Error("roll back");
        })
        .catch(() => {});
      await audit.log({ action: "invoice.created" });
      await audit.deliver();
      expect(received.map((e) => e.action)).toEqual(["invoice.created"]);
    });
  });
}
