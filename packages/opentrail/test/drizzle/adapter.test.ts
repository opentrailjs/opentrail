import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { DEFAULT_REDACT_KEYS, opentrail } from "../../src/index";
import { adapterTestSchema, makeEvent, runAdapterTests } from "../../src/test-utils/index";
import { RENAMED_OWN_FIELDS } from "../core/column-checks";
import { checkFeedPlans } from "../core/plan-checks";
import { openDatabase, sql, type TestDatabase, testDatabases } from "./setup/databases";

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

for (const target of testDatabases) {
  let tdb: TestDatabase | undefined;
  const table = auditTable(target.provider);
  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openDatabase(target);
      open.push(db);
      await db.createTables({ auditEvent: table, renamed: auditTable(target.provider, "team_audit") });
      return db;
    })());
  beforeAll(async () => {
    await openOnce();
  }, 120_000);
  const ready = async () => {
    tdb ??= await openOnce();
    return tdb;
  };

  const transaction = target.sync
    ? undefined
    : async (fn: (tx: unknown) => Promise<void>) => {
        await (await ready()).db.transaction(async (tx: unknown) => fn(tx));
      };
  /**
   * The suite's plugin checks run on an event table with adapterTestPlugin's
   * columns, next to its table, both made the first time.
   */
  const pluginTables = (tableName: string, fields?: Record<string, string>) => {
    let created = false;
    return async () => {
      const d = await ready();
      if (!created) {
        await d.createTables({
          event: auditTable(target.provider, tableName, adapterTestSchema.fields, fields),
          ...Object.fromEntries(
            Object.entries(adapterTestSchema.tables).map(([t, def]) => [t, pluginTable(target.provider, t, def)]),
          ),
        });
        created = true;
      }
      return drizzleAdapter(d.db, { tableName, ...(fields ? { fields } : {}) });
    };
  };

  runAdapterTests(async () => drizzleAdapter((await ready()).db), {
    name: `drizzle on ${target.name}`,
    reset: async () => (await ready()).truncate([table, auditTable(target.provider, "team_audit")]),
    plugin: pluginTables("at_event"),
    ...(transaction ? { transaction } : {}),
  });

  // The whole suite again, on a table whose every column is renamed.
  const renamedTable = auditTable(target.provider, "dr_plain", {}, RENAMED_OWN_FIELDS);
  let renamedReady = false;
  runAdapterTests(
    async () => drizzleAdapter((await ready()).db, { tableName: "dr_plain", fields: RENAMED_OWN_FIELDS }),
    {
      name: `drizzle with renamed columns on ${target.name}`,
      reset: async () => {
        const d = await ready();
        if (!renamedReady) {
          await d.createTables({ renamedTable });
          renamedReady = true;
        }
        await d.truncate([renamedTable]);
      },
      plugin: pluginTables("dr_at_event", { ...RENAMED_OWN_FIELDS, region: "e_area", reviewedAt: "e_reviewed" }),
      ...(transaction ? { transaction } : {}),
    },
  );

  describe(`drizzleAdapter on ${target.name}`, () => {
    it("reads the feed through an index, with or without a filter", async () => {
      const { db } = await ready();
      await db.delete(table);
      await checkFeedPlans({
        provider: target.provider,
        adapter: drizzleAdapter(db),
        table: "audit_event",
        async record(run) {
          const spy = vi.spyOn(db.session, "prepareQuery");
          await run();
          const sent = spy.mock.calls.map(([query]) => query as { sql: string; params: unknown[] });
          spy.mockRestore();
          return sent.map((q) => ({ sql: q.sql, parameters: q.params }));
        },
        rows: async (statement) =>
          target.provider === "sqlite" ? db.all(sql.raw(statement)) : db.execute(sql.raw(statement)),
      });
      await db.delete(table);
    });

    it("writes inside the caller's transaction and rolls back with it", async (t) => {
      const { db, syncTransactions } = await ready();
      if (syncTransactions) t.skip();
      const adapter = drizzleAdapter(db);
      const kept = makeEvent();
      const dropped = makeEvent();
      await db.transaction(async (tx: unknown) => {
        await adapter.insert([kept], { tx });
      });
      await db
        .transaction(async (tx: unknown) => {
          await adapter.insert([dropped], { tx });
          throw new Error("roll back");
        })
        .catch(() => {});
      expect(await adapter.get(kept.id)).not.toBeNull();
      expect(await adapter.get(dropped.id)).toBeNull();
    });

    it("skips a repeated idempotency key inside a transaction, which goes on and commits", async (t) => {
      const { db, syncTransactions } = await ready();
      if (syncTransactions) t.skip();
      const audit = opentrail({ database: drizzleAdapter(db, { provider: target.provider }) });
      const first = await audit.log({ action: "invoice.charged", idempotencyKey: "tx-job:charged" });
      const after = makeEvent();
      const adapter = drizzleAdapter(db, { provider: target.provider });
      const again = await db.transaction(async (tx: unknown) => {
        const repeat = await audit.log({ action: "invoice.charged", idempotencyKey: "tx-job:charged" }, { tx });
        // A unique violation would have aborted a Postgres transaction here.
        await adapter.insert([after], { tx });
        return repeat;
      });
      expect(again?.id).toBe(first?.id);
      expect(await adapter.get(after.id)).not.toBeNull();
      expect(await adapter.getByIdempotencyKeys?.(["tx-job:charged"])).toHaveLength(1);
    });

    it("logs a job delivered twice at the same time once", async () => {
      const { db } = await ready();
      const audit = opentrail({ database: drizzleAdapter(db, { provider: target.provider }) });
      const results = await Promise.all(
        Array.from({ length: 5 }, () => audit.log({ action: "invoice.charged", idempotencyKey: "race:charged" })),
      );
      const ids = new Set(results.map((e) => e?.id));
      expect(ids.size).toBe(1);
      expect(await drizzleAdapter(db).getByIdempotencyKeys?.(["race:charged"])).toHaveLength(1);
    });

    // Postgres refuses a NUL character, and half an emoji in jsonb. A user who puts one in a title,
    // or an app that cuts text inside an emoji, must not lose the event.
    it("stores and finds events with text the database would refuse", async () => {
      const { db } = await ready();
      const logger = { warn: vi.fn() };
      const audit = opentrail({ database: drizzleAdapter(db, { provider: target.provider }), logger });
      const nul = "a\u0000b";
      const half = "hi 😀".slice(0, 4);
      const logged = await audit.logMany([
        { action: "doc.viewed", target: { type: "doc", id: "plain" } },
        {
          action: "doc.updated",
          actor: { type: "user", id: `user_${nul}`, name: half },
          target: { type: "doc", id: `doc_${nul}`, name: nul },
          organizationId: `org_${half}`,
          changes: { title: { before: "hello 😀", after: half }, [nul]: { before: nul, after: [half] } },
          metadata: { nested: { [half]: nul } },
          context: { userAgent: nul, source: half },
          idempotencyKey: `key_${nul}`,
        },
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logged).toHaveLength(2);
      const stored = await audit.get(logged[1]?.id as string);
      expect(stored).toEqual(logged[1]);
      expect(stored).toMatchObject({
        actor: { id: "user_a\uFFFDb", name: "hi \uFFFD" },
        target: { id: "doc_a\uFFFDb", name: "a\uFFFDb" },
        organizationId: "org_hi \uFFFD",
        changes: {
          title: { before: "hello 😀", after: "hi \uFFFD" },
          "a\uFFFDb": { before: "a\uFFFDb", after: ["hi \uFFFD"] },
        },
        metadata: { nested: { "hi \uFFFD": "a\uFFFDb" } },
        context: { userAgent: "a\uFFFDb", source: "hi \uFFFD" },
      });
      // The same text in a filter finds it, and never makes the query fail.
      for (const query of [
        { actor: { id: `user_${nul}` } },
        { target: { type: "doc", id: `doc_${nul}` } },
        { organizationId: `org_${half}` },
        { organizationId: `org_${half}`, search: nul },
      ]) {
        expect((await audit.query(query)).events.map((e) => e.id)).toEqual([stored?.id]);
      }
      const none = { action: nul, onBehalfOf: nul, traceId: half };
      expect((await audit.query(none)).events).toEqual([]);
    });

    // A year past 9999, or before 1, is a valid date in JavaScript and one the databases refuse.
    it("answers a feed request for dates the database can't hold", async () => {
      const { db } = await ready();
      const audit = opentrail({
        database: drizzleAdapter(db, { provider: target.provider }),
        authorize: () => ({ all: true }),
      });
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

    it("uses a custom table name", async () => {
      const { db } = await ready();
      const adapter = drizzleAdapter(db, { tableName: "team_audit" });
      const event = makeEvent();
      await adapter.insert([event]);
      expect(await adapter.get(event.id)).toEqual(event);
      expect(await drizzleAdapter(db).get(event.id)).toBeNull();
    });

    it("works end to end with opentrail()", async () => {
      const { db } = await ready();
      const audit = opentrail({ database: drizzleAdapter(db, { provider: target.provider }) });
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

    it("never lets a default-redacted key reach the database", async () => {
      const { db } = await ready();
      const audit = opentrail({ database: drizzleAdapter(db, { provider: target.provider }) });
      // Each key in its usual spellings, at the top and nested in metadata.
      const spellings = (k: string) => [k, k.toLowerCase(), k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
      const secrets = Object.fromEntries(DEFAULT_REDACT_KEYS.flatMap(spellings).map((k) => [k, `leak-${k}`]));
      await audit.log({
        action: "user.updated",
        target: { type: "user", id: "u_safety" },
        changes: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, { before: v, after: `${v}-2` }])),
        metadata: { request: { headers: secrets, body: [{ nested: secrets }] } },
      });
      const rows = await db.select().from(table);
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain("leak-");
    });

    it("rejects a provider that doesn't match the database", async () => {
      const { db } = await ready();
      const other = target.provider === "pg" ? "mysql" : "pg";
      expect(() => drizzleAdapter(db, { provider: other })).toThrow(/provider/);
    });

    it("splits a large insert to stay under maxParameters, all or nothing", async () => {
      const { db, truncate } = await ready();
      await truncate([table]);
      // 18 columns: 2 rows per statement.
      const adapter = drizzleAdapter(db, { maxParameters: 40 });
      expect(adapter.tableName).toBe("audit_event");
      const events = Array.from({ length: 7 }, (_, i) => makeEvent({ idempotencyKey: i === 6 ? "dup" : `k${i}` }));
      await adapter.insert([...events, makeEvent({ idempotencyKey: "dup" })]);
      expect((await adapter.query({ limit: 20 })).events).toHaveLength(7);
      expect(await adapter.deleteEvents?.(events.map((e) => e.id))).toBe(7);
      // The last statement fails on a repeated id: the earlier ones roll back with it.
      const batch = Array.from({ length: 5 }, () => makeEvent());
      await expect(adapter.insert([...batch, batch[0] as (typeof batch)[0]])).rejects.toThrow();
      expect((await adapter.query({ limit: 20 })).events).toEqual([]);
      expect(() => drizzleAdapter(db, { maxParameters: 0 })).toThrow(/maxParameters/);
    });

    it.runIf(target.provider === "pg")("inserts more than 65535 values in one call", async () => {
      const { db } = await ready();
      const adapter = drizzleAdapter(db);
      const events = Array.from({ length: 3700 }, () => makeEvent());
      await adapter.insert(events);
      expect(await adapter.deleteEvents?.(events.map((e) => e.id))).toBe(3700);
    });

    it("rejects an unsafe table name", async () => {
      const { db } = await ready();
      expect(() => drizzleAdapter(db, { tableName: 'x"; drop table y' })).toThrow(/table name/);
    });
  });
}
