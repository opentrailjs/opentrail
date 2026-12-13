import { afterAll, describe, expect, it } from "vitest";
import { opentrail } from "../../src/index";
import { prismaAdapter } from "../../src/prisma/index";
import { makeEvent, runAdapterTests } from "../../src/test-utils/index";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

for (const target of testDatabases) {
  let tdb: TestDatabase | undefined;
  const ready = async () => {
    if (!tdb) {
      tdb = await openDatabase(target);
      open.push(tdb);
    }
    return tdb;
  };

  runAdapterTests(async () => prismaAdapter((await ready()).prisma), {
    name: `prisma on ${target.name}`,
    reset: async () => (await ready()).truncate(),
    // Prisma can't escape % and _ for SQLite's LIKE.
    searchWildcards: target.provider === "sqlite",
  });

  describe(`prismaAdapter on ${target.name}`, () => {
    it("writes inside the caller's transaction and rolls back with it", async () => {
      const { prisma } = await ready();
      const adapter = prismaAdapter(prisma);
      const kept = makeEvent();
      const dropped = makeEvent();
      await prisma.$transaction(async (tx: unknown) => {
        await adapter.insert([kept], { tx });
      });
      await prisma
        .$transaction(async (tx: unknown) => {
          await adapter.insert([dropped], { tx });
          throw new Error("roll back");
        })
        .catch(() => {});
      expect(await adapter.get(kept.id)).not.toBeNull();
      expect(await adapter.get(dropped.id)).toBeNull();
    });

    it("skips a repeated idempotency key inside a transaction, which goes on and commits", async () => {
      const { prisma } = await ready();
      const audit = opentrail({ database: prismaAdapter(prisma) });
      const adapter = prismaAdapter(prisma);
      const first = await audit.log({ action: "invoice.charged", idempotencyKey: "tx-job:charged" });
      const after = makeEvent();
      const again = await prisma.$transaction(async (tx: unknown) => {
        const repeat = await audit.log({ action: "invoice.charged", idempotencyKey: "tx-job:charged" }, { tx });
        await adapter.insert([after], { tx });
        return repeat;
      });
      expect(again?.id).toBe(first?.id);
      expect(await adapter.get(after.id)).not.toBeNull();
      expect(await adapter.getByIdempotencyKeys?.(["tx-job:charged"])).toHaveLength(1);
    });

    it("logs a job delivered twice at the same time once", async () => {
      const { prisma } = await ready();
      const audit = opentrail({ database: prismaAdapter(prisma) });
      const results = await Promise.all(
        Array.from({ length: 5 }, () => audit.log({ action: "invoice.charged", idempotencyKey: "race:charged" })),
      );
      expect(new Set(results.map((e) => e?.id)).size).toBe(1);
      expect(await prismaAdapter(prisma).getByIdempotencyKeys?.(["race:charged"])).toHaveLength(1);
    });

    it("uses another model, by name or by table name", async () => {
      const { prisma } = await ready();
      const byTable = prismaAdapter(prisma, { tableName: "team_audit" });
      const byModel = prismaAdapter(prisma, { model: "TeamAudit" });
      const event = makeEvent();
      await byTable.insert([event]);
      expect(await byModel.get(event.id)).toEqual(event);
      expect(await prismaAdapter(prisma).get(event.id)).toBeNull();
    });

    it("works end to end with opentrail()", async () => {
      const { prisma } = await ready();
      const audit = opentrail({ database: prismaAdapter(prisma) });
      const logged = await audit.log({
        action: "invoice.updated",
        actor: { type: "user", id: "user_1", name: "Abebe" },
        target: { type: "invoice", id: "inv_1" },
        changes: { price: { before: 100, after: 120 }, password: { before: "a", after: "b" } },
      });
      const { events } = await audit.query({ target: { type: "invoice", id: "inv_1" } });
      expect(events[0]?.id).toBe(logged?.id);
      expect(events[0]?.changes).toEqual({
        price: { before: 100, after: 120 },
        password: { before: "[REDACTED]", after: "[REDACTED]" },
      });
    });

    it("generates the model for the client's own database", async () => {
      const { prisma } = await ready();
      const source = prismaAdapter(prisma).schema?.generate({ tableName: "audit_event" });
      expect(source).toContain("model AuditEvent {");
      expect(source).toContain(target.provider === "pg" ? "@db.Timestamptz(3)" : '@@map("audit_event")');
    });

    it("refuses a client without the model, and a bad model name", async () => {
      const { prisma } = await ready();
      expect(() => prismaAdapter(prisma, { model: "Missing" })).toThrow(/no "Missing" model/);
      expect(() => prismaAdapter(prisma, { model: "bad name" })).toThrow(/Invalid model name/);
    });
  });
}
