import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_REDACT_KEYS, definePlugin, type OpentrailOptions, opentrail } from "../../src/index";
import { kyselyAdapter } from "../../src/kysely/index";
import { adapterTestSchema, makeEvent, runAdapterTests } from "../../src/test-utils/index";
import type { AuditEvent } from "../../src/types";
import { RENAMED_OWN_FIELDS } from "../core/column-checks";
import { checkFeedPlans } from "../core/plan-checks";
import { type KyselyTestDatabase, kyselyDatabases, openKysely } from "./setup/databases";

const open: KyselyTestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const _sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const _SECRET = "a-checkpoint-secret-of-at-least-32-chars";

const region = definePlugin({
  id: "region",
  schema: {
    region: { type: "string", required: true, index: true },
    reviewedAt: { type: "date" },
    score: { type: "number" },
    flagged: { type: "boolean" },
    tags: { type: "json" },
  },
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
      async send(events) {
        if (state.fail) throw new Error("down");
        received.push(...events);
      },
    },
  });
  return { plugin, received, state };
}

/** Every table these tests make, so each run starts clean. */
const TABLES = [
  "audit_event",
  "team_audit",
  "k_event",
  "k_delivery",
  "k_checkpoint",
  "k_retention",
  "k_hold",
  "m_event",
  "m_delivery",
];

for (const target of kyselyDatabases) {
  let tdb: KyselyTestDatabase | undefined;
  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openKysely(target);
      open.push(db);
      await db.drop(TABLES);
      for (const tableName of ["audit_event", "team_audit"]) {
        const plan = await opentrail({
          database: kyselyAdapter(db.db, { tableName }),
        }).options.database.schema?.migrate?.();
        await plan?.run();
      }
      return db;
    })());
  beforeAll(async () => {
    await openOnce();
  }, 120_000);
  const connect = async () => {
    tdb ??= await openOnce();
    return tdb;
  };
  /** Makes an instance and creates its tables with `migrate`, from nothing. */
  const _fresh = async (options: Omit<OpentrailOptions, "database">, tableName: string) => {
    const { db, drop } = await connect();
    await drop(TABLES.filter((t) => t.startsWith(tableName.slice(0, 2))));
    const audit = opentrail({ ...options, database: kyselyAdapter(db, { tableName }) });
    await (await audit.options.database.schema?.migrate?.())?.run();
    return audit;
  };
  const quote = (name: string) =>
    target.provider === "mysql" ? `\`${name}\`` : target.provider === "mssql" ? `[${name}]` : `"${name}"`;

  const transaction = async (fn: (tx: unknown) => Promise<void>) => {
    const { db } = await connect();
    await db.transaction().execute(fn);
  };
  /**
   * The suite's plugin checks run on an event table with adapterTestPlugin's
   * columns, next to its table, both made by `migrate` the first time.
   */
  const pluginTables = (tableName: string, fields?: Record<string, string>) => {
    let ready = false;
    return async () => {
      const { db, drop } = await connect();
      const make = () => kyselyAdapter(db, { tableName, ...(fields ? { fields } : {}) });
      if (!ready) {
        await drop([tableName, "adapter_test_row"]);
        const adapter = make();
        adapter.configure?.(adapterTestSchema);
        await (await adapter.schema?.migrate?.())?.run();
        ready = true;
      }
      return make();
    };
  };

  runAdapterTests(async () => kyselyAdapter((await connect()).db), {
    name: `kysely on ${target.name}`,
    reset: async () => {
      const { db } = await connect();
      for (const t of ["audit_event", "team_audit"]) await db.deleteFrom(t).execute();
    },
    plugin: pluginTables("at_event"),
    transaction,
  });

  // The whole suite again, on a table whose every column is renamed.
  const renamed = async () =>
    kyselyAdapter((await connect()).db, { tableName: "kr_plain", fields: RENAMED_OWN_FIELDS });
  let renamedReady = false;
  runAdapterTests(renamed, {
    name: `kysely with renamed columns on ${target.name}`,
    reset: async () => {
      const { db, drop } = await connect();
      if (!renamedReady) {
        await drop(["kr_plain"]);
        await (await (await renamed()).schema?.migrate?.())?.run();
        renamedReady = true;
      }
      await db.deleteFrom("kr_plain").execute();
    },
    plugin: pluginTables("kr_at_event", { ...RENAMED_OWN_FIELDS, region: "e_area", reviewedAt: "e_reviewed" }),
    transaction,
  });

  describe(`kyselyAdapter on ${target.name}`, () => {
    if (target.provider !== "mssql")
      it("reads the feed through an index, with or without a filter", async () => {
        const { db } = await connect();
        await db.deleteFrom("audit_event").execute();
        const executor = db.getExecutor();
        await checkFeedPlans({
          provider: target.provider,
          adapter: kyselyAdapter(db),
          table: "audit_event",
          async record(run) {
            const spy = vi.spyOn(executor, "executeQuery");
            await run();
            const sent = spy.mock.calls.map(([query]) => query);
            spy.mockRestore();
            return sent;
          },
          rows: async (statement) => (await sql.raw(statement).execute(db)).rows,
        });
        await db.deleteFrom("audit_event").execute();
      });

    it("writes inside the caller's transaction and rolls back with it", async () => {
      const { db } = await connect();
      const adapter = kyselyAdapter(db);
      const kept = makeEvent();
      const dropped = makeEvent();
      await db.transaction().execute(async (tx) => {
        await adapter.insert([kept], { tx });
      });
      await db
        .transaction()
        .execute(async (tx) => {
          await adapter.insert([dropped], { tx });
          throw new Error("roll back");
        })
        .catch(() => {});
      expect(await adapter.get(kept.id)).not.toBeNull();
      expect(await adapter.get(dropped.id)).toBeNull();
    });

    it("stores one event, without an error, when many writers log the same idempotency key at once", async () => {
      const { db } = await connect();
      // On a server, four pools, so sixteen writers really run at once.
      const pools = target.server ? await Promise.all([1, 2, 3].map(() => target.connect())) : [];
      try {
        const audits = [db, ...pools].map((d) => opentrail({ database: kyselyAdapter(d) }));
        for (let round = 0; round < 30; round++) {
          const idempotencyKey = `race-job-${round}-${crypto.randomUUID()}`;
          const results = await Promise.allSettled(
            Array.from({ length: 16 }, (_, i) =>
              audits[i % audits.length]?.log({ action: "invoice.charged", idempotencyKey }),
            ),
          );
          expect(results.filter((r) => r.status === "rejected")).toEqual([]);
          expect(await kyselyAdapter(db).getByIdempotencyKeys?.([idempotencyKey])).toHaveLength(1);
        }
      } finally {
        for (const d of pools) await d.destroy();
      }
    });

    it("skips a repeated idempotency key inside a transaction, which goes on and commits", async () => {
      const { db } = await connect();
      const audit = opentrail({ database: kyselyAdapter(db) });
      const first = await audit.log({ action: "invoice.charged", idempotencyKey: "tx-job:charged" });
      const after = makeEvent();
      const adapter = kyselyAdapter(db);
      const again = await db.transaction().execute(async (tx) => {
        const repeat = await audit.log({ action: "invoice.charged", idempotencyKey: "tx-job:charged" }, { tx });
        await adapter.insert([after], { tx });
        return repeat;
      });
      expect(again?.id).toBe(first?.id);
      expect(await adapter.get(after.id)).not.toBeNull();
      expect(await adapter.getByIdempotencyKeys?.(["tx-job:charged"])).toHaveLength(1);
    });

    it("skips a stored key without an error, so a transaction with XACT_ABORT ON goes on", async () => {
      const { db } = await connect();
      const adapter = kyselyAdapter(db);
      await adapter.insert([makeEvent({ idempotencyKey: "xact-job" })], {});
      // With XACT_ABORT ON, SQL Server rolls the whole transaction back at any error, even one
      // the code catches, and runs what comes after it outside the transaction.
      const aborting = target.connectAborting ? await target.connectAborting() : undefined;
      try {
        const before = makeEvent();
        const after = makeEvent();
        await (aborting ?? db).transaction().execute(async (tx) => {
          await adapter.insert([before], { tx });
          await adapter.insert([makeEvent({ idempotencyKey: "xact-job" })], { tx });
          await adapter.insert([after], { tx });
        });
        expect(await adapter.get(before.id)).not.toBeNull();
        expect(await adapter.get(after.id)).not.toBeNull();
        expect(await adapter.getByIdempotencyKeys?.(["xact-job"])).toHaveLength(1);
      } finally {
        await aborting?.destroy();
      }
    });

    it("logs a job delivered twice at the same time once", async () => {
      const { db } = await connect();
      const audit = opentrail({ database: kyselyAdapter(db) });
      const results = await Promise.all(
        Array.from({ length: 5 }, () => audit.log({ action: "invoice.charged", idempotencyKey: "race:charged" })),
      );
      expect(new Set(results.map((e) => e?.id)).size).toBe(1);
      expect(await kyselyAdapter(db).getByIdempotencyKeys?.(["race:charged"])).toHaveLength(1);
    });

    it("stores many events in one call, past the driver's parameter limit", async () => {
      const { db } = await connect();
      const adapter = kyselyAdapter(db);
      const events = Array.from({ length: 300 }, (_, i) => makeEvent({ targetId: `bulk_${i}` }));
      await adapter.insert(events);
      const ids = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await adapter.query(cursor ? { limit: 100, cursor } : { limit: 100 });
        for (const e of page.events) ids.add(e.id);
        cursor = page.nextCursor;
      } while (cursor);
      expect(events.every((e) => ids.has(e.id))).toBe(true);
    });

    it("splits a large insert to stay under maxParameters, all or nothing", async () => {
      const { db } = await connect();
      await db.deleteFrom("team_audit").execute();
      // 18 columns: 2 rows per statement.
      const adapter = kyselyAdapter(db, { tableName: "team_audit", maxParameters: 40 });
      expect(adapter.tableName).toBe("team_audit");
      const events = Array.from({ length: 7 }, (_, i) => makeEvent({ idempotencyKey: i === 6 ? "dup" : `k${i}` }));
      await adapter.insert([...events, makeEvent({ idempotencyKey: "dup" })]);
      expect((await adapter.query({ limit: 20 })).events).toHaveLength(7);
      expect(await adapter.deleteEvents?.(events.map((e) => e.id))).toBe(7);
      // The last statement fails on a repeated id: the earlier ones roll back with it.
      const batch = Array.from({ length: 5 }, () => makeEvent());
      await expect(adapter.insert([...batch, batch[0] as (typeof batch)[0]])).rejects.toThrow();
      expect((await adapter.query({ limit: 20 })).events).toEqual([]);
      expect(() => kyselyAdapter(db, { maxParameters: 1.5 })).toThrow(/maxParameters/);
    });

    it("uses a custom table name", async () => {
      const { db } = await connect();
      const adapter = kyselyAdapter(db, { tableName: "team_audit" });
      const event = makeEvent();
      await adapter.insert([event]);
      expect(await adapter.get(event.id)).toEqual(event);
      expect(await kyselyAdapter(db).get(event.id)).toBeNull();
    });

    // A year past 9999, or before 1, is a valid date in JavaScript and one the databases refuse.
    it("answers a feed request for dates the database can't hold", async () => {
      const { db } = await connect();
      const audit = opentrail({ database: kyselyAdapter(db), authorize: () => ({ all: true }) });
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

    it("works end to end with opentrail(), and never stores a redacted value", async () => {
      const { db } = await connect();
      const audit = opentrail({ database: kyselyAdapter(db) });
      const secrets = Object.fromEntries(DEFAULT_REDACT_KEYS.map((k) => [k, `leak-${k}`]));
      const logged = await audit.log({
        action: "invoice.updated",
        actor: { type: "user", id: "user_1", name: "Abebe" },
        target: { type: "invoice", id: "inv_e2e" },
        changes: { price: { before: 100, after: 120 }, password: { before: "a", after: "b" } },
        metadata: { request: { headers: secrets } },
      });
      const { events } = await audit.query({ target: { type: "invoice", id: "inv_e2e" } });
      expect(events[0]?.id).toBe(logged?.id);
      expect(events[0]?.changes).toEqual({
        price: { before: 100, after: 120 },
        password: { before: "[REDACTED]", after: "[REDACTED]" },
      });
      const rows = await db.selectFrom("audit_event").selectAll().execute();
      expect(JSON.stringify(rows)).not.toContain("leak-");
    });

    it("rejects a provider that doesn't match the database, and an unsafe table name", async () => {
      const { db } = await connect();
      expect(() => kyselyAdapter(db, { provider: target.provider === "pg" ? "mysql" : "pg" })).toThrow(/provider/);
      expect(() => kyselyAdapter(db, { tableName: 'x"; drop table y' })).toThrow(/table name/);
    });
  });

  describe(`opentrail migrate on ${target.name}`, () => {
    it("creates the tables, then has nothing left to do, then adds a new plugin column", async () => {
      const { db } = await connect();
      const options = { plugins: [sinkPlugin().plugin], delivery: { tableName: "m_delivery" } };
      const first = opentrail({ ...options, database: kyselyAdapter(db, { tableName: "m_event" }) });
      await connect().then((d) => d.drop(["m_event", "m_delivery"]));
      const plan = await first.options.database.schema?.migrate?.();
      expect(plan?.statements.filter((s) => s.startsWith("CREATE TABLE"))).toHaveLength(2);
      await plan?.run();
      expect((await first.options.database.schema?.migrate?.())?.statements).toEqual([]);

      const second = opentrail({
        ...options,
        plugins: [...options.plugins, region],
        database: kyselyAdapter(db, { tableName: "m_event" }),
      });
      const added = await second.options.database.schema?.migrate?.();
      expect(added?.statements.filter((s) => s.startsWith("ALTER TABLE"))).toHaveLength(5);
      expect(added?.statements.filter((s) => s.startsWith("CREATE INDEX"))).toHaveLength(1);
      expect(added?.notes.join(" ")).toMatch(/region/);
      await added?.run();
      const logged = await second.log({ action: "invoice.updated", fields: { tags: ["a", { b: 1 }] } });
      expect((await second.get(logged?.id as string))?.fields).toMatchObject({
        region: "eu-west",
        tags: ["a", { b: 1 }],
      });

      // An index dropped by hand, and one for a column that gains index: true, are created again.
      const index = quote("m_event_actor_idx");
      const dropIndex =
        target.provider === "pg" || target.provider === "sqlite"
          ? `DROP INDEX ${index}`
          : `DROP INDEX ${index} ON ${quote("m_event")}`;
      await sql.raw(dropIndex).execute(db);
      const indexed = definePlugin({ ...region, schema: { ...region.schema, score: { type: "number", index: true } } });
      const third = opentrail({
        ...options,
        plugins: [...options.plugins, indexed],
        database: kyselyAdapter(db, { tableName: "m_event" }),
      });
      const missing = await third.options.database.schema?.migrate?.();
      expect(missing?.statements).toHaveLength(2);
      expect(missing?.statements.join("\n")).toMatch(/m_event_actor_idx/);
      expect(missing?.statements.join("\n")).toMatch(/m_event_score_idx/);
      await missing?.run();
      expect((await third.options.database.schema?.migrate?.())?.statements).toEqual([]);
    });
  });
}
