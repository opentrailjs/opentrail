import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { opentrail } from "../../src/index";
import { prismaAdapter } from "../../src/prisma/index";
import { adapterTestSchema, makeEvent, runAdapterTests } from "../../src/test-utils/index";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";
import { ADAPTER_TEST_SCHEMA } from "./setup/prepare-schema";

it("generates the suite's plugin tables from adapterTestSchema", () => {
  // prepare.ts can't import the suite, so it keeps its own copy: the two must match.
  expect(ADAPTER_TEST_SCHEMA).toEqual(adapterTestSchema);
});

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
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
  const ready = async () => {
    tdb ??= await openOnce();
    return tdb;
  };

  runAdapterTests(async () => prismaAdapter((await ready()).prisma), {
    name: `prisma on ${target.name}`,
    reset: async () => (await ready()).truncate(),
    // The at_event model has adapterTestPlugin's columns, next to its adapter_test_row model.
    plugin: async () => prismaAdapter((await ready()).prisma, { tableName: "at_event" }),
    transaction: async (fn) => {
      await (await ready()).prisma.$transaction(async (tx: unknown) => fn(tx));
    },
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

    // A year past 9999, or before 1, is a valid date in JavaScript and one the databases refuse.
    it("answers a feed request for dates the database can't hold", async () => {
      const { prisma } = await ready();
      const audit = opentrail({ database: prismaAdapter(prisma), authorize: () => ({ all: true }) });
      const id = crypto.randomUUID(); // drivers of one database share its tables
      await audit.log({ action: "doc.viewed", target: { type: "doc", id }, organizationId: id });
      const read = async (query: string) => {
        const res = await audit.handler(new Request(`https://app.test/api/audit/feed?${query}`));
        return [res.status, ((await res.json()) as { events?: unknown[] }).events?.length];
      };
      const late = encodeURIComponent("9999-12-31T23:59:59-05:00");
      const early = encodeURIComponent("0000-01-01T00:00:00+05:00");
      for (const scope of [`organizationId=${id}`, `targetType=doc&targetId=${id}`]) {
        expect(await read(`${scope}&to=${late}`)).toEqual([200, 1]);
        expect(await read(`${scope}&from=${late}`)).toEqual([200, 0]);
        expect(await read(`${scope}&from=${early}`)).toEqual([200, 1]);
        expect(await read(`${scope}&to=${early}`)).toEqual([200, 0]);
      }
      // Without a filter the feed is read by id.
      expect(await read(`from=${late}`)).toEqual([200, 0]);
      expect(await read(`to=${early}`)).toEqual([200, 0]);
      expect((await read(`from=${early}&to=${late}&limit=1`))[1]).toBe(1);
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
        target: { type: "invoice", id: "inv_e2e" },
        changes: { price: { before: 100, after: 120 }, password: { before: "a", after: "b" } },
      });
      const { events } = await audit.query({ target: { type: "invoice", id: "inv_e2e" } });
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

    it("reads only the page's rows when a search holds % or _", async () => {
      const { prisma } = await ready();
      // Counts the rows Prisma hands back from the events model.
      let read = 0;
      const counted = new Proxy(prisma, {
        get(client, prop) {
          const value = Reflect.get(client, prop);
          if (prop !== "teamAudit") return typeof value === "function" ? value.bind(client) : value;
          return new Proxy(value, {
            get(d, method) {
              const fn = Reflect.get(d, method);
              if (method !== "findMany") return typeof fn === "function" ? fn.bind(d) : fn;
              return async (...args: unknown[]) => {
                const rows = await fn.apply(d, args);
                read += rows.length;
                return rows;
              };
            },
          });
        },
      });
      const adapter = prismaAdapter(counted, { tableName: "team_audit" });
      await prisma.teamAudit.deleteMany();
      const sale = makeEvent({ targetName: "50% off" });
      const key = makeEvent({ targetId: "a_b" });
      await adapter.insert([sale, key, ...Array.from({ length: 150 }, () => makeEvent({ targetName: "Plain" }))]);
      read = 0;

      expect((await adapter.query({ limit: 5, search: "50%" })).events.map((e) => e.id)).toEqual([sale.id]);
      expect((await adapter.query({ limit: 5, search: "%" })).events.map((e) => e.id)).toEqual([sale.id]);
      expect((await adapter.query({ limit: 5, search: "a_b" })).events.map((e) => e.id)).toEqual([key.id]);
      expect(read).toBe(3);
    });

    it("refuses a client without the model, and a bad model name", async () => {
      const { prisma } = await ready();
      expect(() => prismaAdapter(prisma, { model: "Missing" })).toThrow(/no "Missing" model/);
      expect(() => prismaAdapter(prisma, { model: "bad name" })).toThrow(/Invalid model name/);
    });
  });
}
