import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendOnlyGuard } from "../../src/guard";
import { idTimestamp, minIdAt } from "../../src/id";
import { definePlugin, opentrail, opentrailSchema, type StoredEvent } from "../../src/index";
import { prismaAdapter } from "../../src/prisma/index";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";
import { PROOF_SCHEMA } from "./setup/prepare-schema";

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

it("the test schema matches opentrailSchema()", () => {
  expect(opentrailSchema({ plugins: [region], checkpoints: { tableName: CHECKPOINTS } })).toEqual(PROOF_SCHEMA);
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
  const setup = async (guard: boolean) => {
    tdb ??= await openOnce();
    await tdb.recreateProofTables();
    if (guard) {
      const guardSql = appendOnlyGuard({
        provider: target.provider,
        tableName: TABLE,
        schema: PROOF_SCHEMA,
        checkpointTable: CHECKPOINTS,
      });
      for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.migrate(statement);
    }
    const prisma = tdb.prisma;
    const make = () =>
      opentrail({
        database: prismaAdapter(prisma, { tableName: TABLE }),
        plugins: [region],
        secret: SECRET,
        checkpoints: { tableName: CHECKPOINTS, delay: 0, maxEvents: 3 },
      });
    return { prisma, audit: make(), make };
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

  describe(`checkpoints with Prisma on ${target.name}`, () => {
    it("writes a checkpoint chain that verifies after reading back", async () => {
      const { audit, prisma } = await setup(false);
      await logSome(audit, 7);
      expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([3, 3, 1]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 3, events: 7 });
      expect((await audit.checkpoint()).created).toEqual([]);
      expect(await prisma.proofCheckpoint.count()).toBe(3);
    });

    it("names an event changed in the database", async () => {
      const { audit, prisma } = await setup(false);
      await logSome(audit, 4);
      await audit.checkpoint();
      const row = await prisma.proofEvent.findFirst({ orderBy: { id: "desc" } });
      await prisma.proofEvent.update({ where: { id: row.id }, data: { region: "us-east" } });
      expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: row.id });
    });

    it("makes one chain from two runs at once", async () => {
      const { audit, make } = await setup(false);
      await logSome(audit, 6);
      await Promise.all([audit.checkpoint(), make().checkpoint()]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 6 });
    });
  });

  describe(`append-only guard with Prisma on ${target.name}`, () => {
    it("blocks updates and deletes but not writes, repeats or checkpoints", async () => {
      const { audit, prisma } = await setup(true);
      await logSome(audit, 4);
      const first = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      const again = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      expect(again?.id).toBe(first?.id);
      await sleep(5);
      expect((await audit.checkpoint()).created).toHaveLength(2);
      expect(await audit.verify()).toMatchObject({ ok: true, events: 5 });

      await expect(prisma.proofEvent.updateMany({ data: { action: "invoice.deleted" } })).rejects.toThrow();
      await expect(prisma.proofEvent.deleteMany()).rejects.toThrow();
      await expect(prisma.proofCheckpoint.updateMany({ data: { count: 9 } })).rejects.toThrow();
      await expect(prisma.proofCheckpoint.deleteMany()).rejects.toThrow();
      expect(await audit.verify()).toMatchObject({ ok: true, events: 5 });
    });

    it("accepts a late event with a revision that reads back right after its checkpoint", async () => {
      const { audit, prisma } = await setup(true);
      await logSome(audit, 3);
      await audit.checkpoint();
      // A transaction that began before the checkpoint commits now, with an id inside its range.
      const adapter = prismaAdapter(prisma, { tableName: TABLE });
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
