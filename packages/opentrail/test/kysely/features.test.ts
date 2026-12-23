import { CamelCasePlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendOnlyGuard } from "../../src/guard";
import { idTimestamp, minIdAt } from "../../src/id";
import {
  definePlugin,
  type OpentrailOptions,
  type OpentrailPlugin,
  opentrail,
  type StoredEvent,
} from "../../src/index";
import { kyselyAdapter } from "../../src/kysely/index";
import { opentrailSchema } from "../../src/schema";
import type { AuditEvent } from "../../src/types";
import { RENAMED_CHECKS, RENAMED_EVENT_FIELDS, renamedOptions, renamedTables } from "../core/column-checks";
import { checkDeadLetters, skippingSink } from "../core/dead-letter-checks";
import { checkHoldGuard } from "../core/hold-guard-checks";
import { checkJsonNull, checkJsonValues, notesPlugin } from "../core/json-checks";
import { checkOneSender, checkUpdateRow } from "../core/lease-checks";
import { oldEvents } from "../core/old-events";
import { checkDeleteRow, checkSharedCount, pingPlugin } from "../core/rate-limit-checks";
import { type KyselyTestDatabase, kyselyDatabases, openKysely } from "./setup/databases";

const open: KyselyTestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SECRET = "a-checkpoint-secret-of-at-least-32-chars";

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

/** 62 characters: the names of its indexes and triggers are longer than Postgres keeps. */
const LONG = `lx_${"a".repeat(59)}`;

/** Every table these tests make, so each run starts clean. */
const TABLES = [
  // SQL Server's guard adds these, with foreign keys to the tables after them: they go first.
  "k_event_no_truncate",
  "k_checkpoint_no_truncate",
  "k_retention_no_truncate",
  "k_hold_no_truncate",
  "audit_event",
  "team_audit",
  "k_event",
  LONG,
  "k_delivery",
  "k_dead_letter",
  "k_checkpoint",
  "k_retention",
  "k_hold",
  "k_subject_key",
  "k_note",
  "k_rate_limit",
  "m_event",
  "m_delivery",
];

for (const target of kyselyDatabases) {
  // SQL Server's guard adds a table for the long name too; elsewhere that name is too long even to drop.
  const tables = target.provider === "mssql" ? [`${LONG}_no_truncate`, ...TABLES] : TABLES;
  let tdb: KyselyTestDatabase | undefined;
  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openKysely(target);
      open.push(db);
      await db.drop(tables);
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
  const fresh = async (options: Omit<OpentrailOptions, "database">, tableName: string) => {
    const { db, drop } = await connect();
    await drop(tables.filter((t) => t.startsWith(tableName.slice(0, 2))));
    const audit = opentrail({ ...options, database: kyselyAdapter(db, { tableName }) });
    await (await audit.options.database.schema?.migrate?.())?.run();
    return audit;
  };
  /** Runs the guard's SQL one statement, or on SQL Server one batch, at a time. */
  const runGuard = async (guard: string) => {
    const { exec } = await connect();
    const parts = target.provider === "mssql" ? guard.split(/^GO$/m) : guard.split("--> statement-breakpoint");
    for (const part of parts) {
      // A batch of nothing but comments is left out.
      if (part.replace(/--.*$/gm, "").trim()) await exec(part);
    }
  };
  const q = (name: string) =>
    target.provider === "mysql" ? `\`${name}\`` : target.provider === "mssql" ? `[${name}]` : `"${name}"`;

  describe(`migrate with Kysely on ${target.name}`, () => {
    it("works on a db with CamelCasePlugin", async () => {
      const { db, drop } = await connect();
      await drop(["k_event"]);
      const database = kyselyAdapter(db.withPlugin(new CamelCasePlugin()), { tableName: "k_event" });
      const audit = opentrail({ database, onError: "throw" });
      await (await database.schema?.migrate?.())?.run();
      expect((await database.schema?.migrate?.())?.statements).toEqual([]);
      const metadata = { snake_key: 1, camelKey: { a_b: 2 } };
      await audit.log({ action: "invoice.sent", target: { type: "invoice", id: "i1" }, metadata, idempotencyKey: "k" });
      const [event] = (await audit.query({})).events;
      expect(event).toMatchObject({ target: { type: "invoice", id: "i1" }, metadata, idempotencyKey: "k" });
      expect(event?.occurredAt).toBeInstanceOf(Date);
    });

    it.skipIf(target.provider !== "pg" && target.provider !== "mssql")(
      "looks at the table the app's queries reach, not one of the same name in another schema",
      async () => {
        const { db, drop, exec } = await connect();
        await drop(["k_event"]);
        await exec(`DROP TABLE IF EXISTS other_app.k_event`).catch(() => {});
        await exec("CREATE SCHEMA other_app").catch(() => {});
        await exec("CREATE TABLE other_app.k_event (id varchar(64) PRIMARY KEY)");
        await exec(`CREATE INDEX k_event_occurred_at_idx ON other_app.k_event (id)`);
        try {
          const database = kyselyAdapter(db, { tableName: "k_event" });
          const plan = await database.schema?.migrate?.();
          expect(plan?.statements[0]).toMatch(/^CREATE TABLE/);
          await plan?.run();
          await opentrail({ database, onError: "throw" }).log({ action: "invoice.sent" });
          expect((await database.schema?.migrate?.())?.statements).toEqual([]);
        } finally {
          await exec("DROP TABLE other_app.k_event");
          await exec("DROP SCHEMA other_app");
        }
      },
    );

    it("says so when the db writes to a schema of its own", async () => {
      const { db } = await connect();
      const database = kyselyAdapter(db.withSchema("audit"), { tableName: "k_event" });
      await expect(database.schema?.migrate?.()).rejects.toThrow(/withSchema\("audit"\)/);
    });
  });

  describe(`renamed columns with Kysely on ${target.name}`, () => {
    // SQL Server's guard adds a table with a foreign key to each guarded one: those go first.
    const krTables = [
      ...["event", "checkpoint", "retention"].map((t) => `kr_${t}_no_truncate`),
      ...renamedTables("kr"),
    ];
    for (const [name, check] of Object.entries(RENAMED_CHECKS)) {
      it(name, async () => {
        const { db, drop } = await connect();
        await drop(krTables);
        const { options, sink } = renamedOptions("kr");
        const audit = opentrail({
          ...options,
          database: kyselyAdapter(db, { tableName: "kr_event", fields: RENAMED_EVENT_FIELDS }),
        });
        await (await audit.options.database.schema?.migrate?.())?.run();
        const columns = async (table: string) =>
          ((await db.introspection.getTables()) as { name: string; columns: { name: string }[] }[])
            .find((t) => t.name === table)
            ?.columns.map((c) => c.name) ?? [];
        await check({ audit, sink, prefix: "kr", columns });
      });
    }

    it("guards the renamed tables, and lets prune remove old events", async () => {
      const { db, drop } = await connect();
      await drop(krTables);
      const { options } = renamedOptions("kr");
      const audit = opentrail({
        ...options,
        database: kyselyAdapter(db, { tableName: "kr_event", fields: RENAMED_EVENT_FIELDS }),
      });
      await (await audit.options.database.schema?.migrate?.())?.run();
      await audit.options.database.insert(oldEvents(3, 400, { fields: { region: "eu-west" } }));
      await runGuard(
        appendOnlyGuard({
          provider: target.provider,
          tableName: "kr_event",
          schema: opentrailSchema(options),
          fields: RENAMED_EVENT_FIELDS,
          checkpointTable: "kr_checkpoint",
          retentionTable: "kr_retention",
          keep: "365d",
        }),
      );
      const first = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      expect((await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" }))?.id).toBe(first?.id);
      await sleep(5);
      await audit.checkpoint();
      await audit.deliver();
      await expect(db.updateTable("kr_event").set({ e_action: "invoice.deleted" }).execute()).rejects.toThrow(
        /append-only/,
      );
      await expect(
        db
          .deleteFrom("kr_event")
          .where("e_id", "=", first?.id as string)
          .execute(),
      ).rejects.toThrow(/append-only/);
      await expect(db.deleteFrom("kr_checkpoint").execute()).rejects.toThrow(/append-only/);
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 3 });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 3 });
    });
  });

  describe(`plugin tables with Kysely on ${target.name}`, () => {
    it("stores every kind of plugin column and reads it back", async () => {
      const audit = await fresh({ plugins: [region] }, "k_event");
      const reviewedAt = new Date("2026-12-01T10:00:00.123Z");
      const fields = { reviewedAt, score: 4.5, flagged: true, tags: ["a", { b: [1, null] }] };
      const logged = await audit.log({ action: "invoice.updated", fields });
      expect((await audit.get(logged?.id as string))?.fields).toEqual({ region: "eu-west", ...fields });
      const other = await audit.log({ action: "invoice.updated", fields: { flagged: false } });
      expect((await audit.get(other?.id as string))?.fields).toEqual({
        region: "eu-west",
        flagged: false,
      });
    });

    it("keeps a dead letter for a refused event and sends it again", async () => {
      const sink = skippingSink();
      const audit = await fresh(
        {
          plugins: [region, sink.plugin],
          delivery: { tableName: "k_delivery", deadLetterTableName: "k_dead_letter" },
          logger: { warn: () => {} },
        },
        "k_event",
      );
      await checkDeadLetters(audit, sink);
    });

    it("insertRow keeps one row, without an error, when many writers insert the same key at once", async () => {
      const rateLimit = { storage: "database" as const, tableName: "k_rate_limit" };
      const audit = await fresh({ rateLimit }, "k_event");
      // On a server, four pools, so sixteen writers really run at once.
      const pools = target.server ? await Promise.all([1, 2, 3].map(() => target.connect())) : [];
      try {
        const adapters = [
          audit.options.database,
          ...pools.map(
            (db) => opentrail({ database: kyselyAdapter(db, { tableName: "k_event" }), rateLimit }).options.database,
          ),
        ];
        for (let round = 0; round < 30; round++) {
          const key = `race-${round}`;
          const row = (i: number) => ({ key, count: i, resetAt: new Date(), token: `t${i}` });
          const results = await Promise.allSettled(
            Array.from({ length: 16 }, (_, i) => adapters[i % adapters.length]?.insertRow?.("k_rate_limit", row(i))),
          );
          expect(results.filter((r) => r.status === "rejected")).toEqual([]);
          expect(await audit.options.database.getRow?.("k_rate_limit", key)).toMatchObject({ key });
        }
      } finally {
        for (const db of pools) await db.destroy();
      }
    });

    it("deleteRow removes a rate limit count only while its token still holds the value", async () => {
      const audit = await fresh({ rateLimit: { storage: "database", tableName: "k_rate_limit" } }, "k_event");
      await checkDeleteRow(audit.options.database, "k_rate_limit");
    });

    it("counts two servers' requests together in the rate limit table, exactly", async () => {
      const rateLimit = { storage: "database" as const, tableName: "k_rate_limit" };
      await fresh({ rateLimit, plugins: [pingPlugin] }, "k_event");
      const { db } = await connect();
      await checkSharedCount(
        (o) => opentrail({ ...o, database: kyselyAdapter(db, { tableName: "k_event" }) }),
        "k_rate_limit",
      );
    });

    it("updateRow changes a mark only while a field still holds the value", async () => {
      const audit = await fresh(
        { plugins: [region, sinkPlugin().plugin], delivery: { tableName: "k_delivery" }, logger: { warn: () => {} } },
        "k_event",
      );
      await checkUpdateRow(audit.options.database, "k_delivery");
    });

    it("keeps JSON values as they went in, strings that look like JSON too", async () => {
      const audit = await fresh(
        { plugins: [region, sinkPlugin().plugin], delivery: { tableName: "k_delivery" }, logger: { warn: () => {} } },
        "k_event",
      );
      await checkJsonValues(audit.options.database, "k_delivery");
      for (const tags of ["[1]", '{"a":1}', ["a", { b: 1 }]]) {
        const logged = await audit.log({ action: "invoice.updated", fields: { tags } });
        expect((await audit.get(logged?.id as string))?.fields?.tags).toEqual(tags);
      }
    });

    it("sets an optional JSON field of a plugin table back to null", async () => {
      const audit = await fresh({ plugins: [notesPlugin("k_note")] }, "k_event");
      await checkJsonNull(audit.options.database, "k_note");
    });

    it("sends each event once when two processes deliver at the same time", async () => {
      await fresh(
        { plugins: [region, sinkPlugin().plugin], delivery: { tableName: "k_delivery" }, logger: { warn: () => {} } },
        "k_event",
      );
      const { db } = await connect();
      const make = (sink: OpentrailPlugin) =>
        opentrail({
          database: kyselyAdapter(db, { tableName: "k_event" }),
          plugins: [region, sink],
          delivery: { tableName: "k_delivery" },
          logger: { warn: () => {} },
        });
      await checkOneSender(make, 10);
    });

    it("delivers every event once and catches up after a failure", async () => {
      const sink = sinkPlugin();
      const audit = await fresh(
        { plugins: [region, sink.plugin], delivery: { tableName: "k_delivery" }, logger: { warn: () => {} } },
        "k_event",
      );
      for (let i = 0; i < 6; i++)
        await audit.log({ action: "invoice.updated", target: { type: "invoice", id: `${i}` } });
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 6, caughtUp: true });
      expect(sink.received.map((e) => e.target?.id)).toEqual(["0", "1", "2", "3", "4", "5"]);
      sink.state.fail = true;
      await audit.log({ action: "invoice.paid" });
      expect((await audit.deliver()).sinks[0]?.error).toBeInstanceOf(Error);
      expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({
        id: "webhook-test",
        status: "failing",
        started: true,
        pending: 1,
        failures: 1,
        lastError: "down",
      });
      sink.state.fail = false;
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
      expect((await audit.deliver()).sinks[0]?.sent).toBe(0);
      expect(sink.received).toHaveLength(7);
      expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ status: "ok", pending: 0, lag: 0, failures: 0 });
    });

    it("signs checkpoints that verify, and names an event changed in the database", async () => {
      const audit = await fresh(
        { plugins: [region], secret: SECRET, checkpoints: { tableName: "k_checkpoint", delay: 0, maxEvents: 3 } },
        "k_event",
      );
      for (let i = 0; i < 7; i++) {
        await audit.log({ action: "invoice.updated", metadata: { note: "ünïcode ✓", i }, fields: { score: i } });
      }
      await sleep(5);
      expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([3, 3, 1]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 3, events: 7 });
      const [row] = (await audit.query({ limit: 1 })).events;
      await (await connect()).exec(
        `UPDATE ${q("k_event")} SET ${q("action")} = 'invoice.deleted' WHERE ${q("id")} = '${row?.id}'`,
      );
      expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: row?.id });
    });

    it("accepts a late event with a revision that reads back right after its checkpoint", async () => {
      const audit = await fresh(
        { plugins: [region], secret: SECRET, checkpoints: { tableName: "k_checkpoint", delay: 0, maxEvents: 3 } },
        "k_event",
      );
      for (let i = 0; i < 3; i++) await audit.log({ action: "invoice.updated", fields: { score: i } });
      await sleep(5);
      await audit.checkpoint();
      // A transaction that began before the checkpoint commits now, with an id inside its range.
      const adapter = audit.options.database;
      const first = ((await adapter.readAfter?.({ limit: 1 })) ?? [])[0] as StoredEvent;
      const late = { ...first, id: minIdAt(idTimestamp(first.id)), targetId: "inv_late" };
      await adapter.insert([late]);
      expect((await audit.verify()).problem).toMatchObject({ kind: "late", checkpoint: 1, eventId: late.id });
      await audit.acceptLate({ events: [late.id], reason: "An import that ran long" });
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 1, events: 4, accepted: 1 });
      // The revision of the newest checkpoint sorts after it; the next checkpoint follows the checkpoint.
      await audit.log({ action: "invoice.updated", fields: { score: 9 } });
      await sleep(5);
      expect((await audit.checkpoint()).created.map((c) => c.seq)).toEqual([2]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 5, accepted: 1 });
    });

    it("locks one person's data, erases it, and verify still passes", async () => {
      const options = {
        secret: SECRET,
        checkpoints: { tableName: "k_checkpoint", delay: 0 },
        personalData: { tableName: "k_subject_key", cacheTtl: 0 },
      } as const;
      const audit = await fresh(options, "k_event");
      for (const [id, name] of [
        ["user_1", "Ada"],
        ["user_2", "Alan"],
      ] as const) {
        await audit.log({
          action: "user.updated",
          actor: { type: "user", id, name },
          target: { type: "user", id, name },
          changes: { email: { before: `${id}@old.test`, after: `${id}@new.test` } },
        });
      }
      const { db } = await connect();
      const rows = await db.selectFrom("k_event").selectAll().execute();
      // With its quotes: random ciphertext can hold the three letters.
      expect(JSON.stringify(rows)).not.toContain('"Ada"');
      expect(JSON.stringify(rows)).not.toContain("user_1@old.test");
      await sleep(5);
      await audit.checkpoint();
      await audit.erase("user_1");
      const events = (await audit.query()).events;
      const ada = events.find((e) => e.actor?.id === "user_1");
      expect(ada?.erased).toEqual(["actor", "target"]);
      expect(ada?.changes?.email).toEqual({ before: "[ERASED]", after: "[ERASED]" });
      expect(ada?.actor?.name).toBeUndefined();
      expect(events.find((e) => e.actor?.id === "user_2")?.actor?.name).toBe("Alan");
      await sleep(5);
      await audit.checkpoint();
      expect(await audit.verify()).toMatchObject({ ok: true, events: 3 });
    });

    it("rewraps every person's key with a new secret, so the old one can go", async () => {
      const OLD = "a-personal-data-secret-of-32-chars!";
      const personalData = { tableName: "k_subject_key", cacheTtl: 0 };
      const audit = await fresh({ secret: OLD, personalData }, "k_event");
      for (const [id, name] of [
        ["user_1", "Ada"],
        ["user_2", "Alan"],
      ] as const) {
        await audit.log({ action: "user.updated", actor: { type: "user", id, name } });
      }
      await audit.erase("user_1");
      const { db } = await connect();
      const NEW = "a-brand-new-secret-of-at-least-32-chars";
      const make = (secret: string | string[]) =>
        opentrail({ database: kyselyAdapter(db, { tableName: "k_event" }), secret, personalData });
      expect(await make([NEW, OLD]).rewrapKeys()).toEqual({ checked: 1, rewrapped: 1 });
      expect((await make(NEW).query()).events.find((e) => e.actor?.id === "user_2")?.actor?.name).toBe("Alan");
      await expect(make(OLD).query()).rejects.toThrow(/None of the secrets opens the personal data key/);
    });

    it("prunes old events, keeps held ones, and verify still passes", async () => {
      const audit = await fresh(
        {
          retention: { keep: "365d", tableName: "k_retention", holdTableName: "k_hold" },
          secret: SECRET,
          checkpoints: { tableName: "k_checkpoint", delay: 0, maxEvents: 3 },
        },
        "k_event",
      );
      const old = oldEvents(6, 400);
      await audit.options.database.insert(old);
      await audit.log({ action: "invoice.created" });
      await audit.log({ action: "invoice.created" });
      await sleep(5);
      await audit.checkpoint();
      await audit.holds.place({ reason: "Case 7", target: { type: "invoice", id: "inv_4" } });
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 5, held: 1 });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 5 });
      expect(await audit.get(old[4]?.id as string)).not.toBeNull();
      const csv = await new Response(await audit.export({ format: "csv" })).text();
      expect(csv.trim().split("\r\n").length).toBeGreaterThan(3);
    });

    it("lets a legal hold be released and nothing else under the guard", async () => {
      const audit = await fresh({ retention: { keep: "365d", holdTableName: "k_hold" } }, "k_event");
      await runGuard(appendOnlyGuard({ provider: target.provider, tableName: "k_event", holdTable: "k_hold" }));
      await checkHoldGuard(audit, (await connect()).exec, "k_hold", target.provider);
    });

    it("creates the indexes and the guard of a table with a long name", async () => {
      const audit = await fresh({ plugins: [region] }, LONG);
      await runGuard(
        appendOnlyGuard({
          provider: target.provider,
          tableName: LONG,
          schema: { fields: region.schema ?? {}, tables: {} },
        }),
      );
      const first = await audit.log({ action: "invoice.paid", idempotencyKey: "long-1" });
      expect((await audit.log({ action: "invoice.paid", idempotencyKey: "long-1" }))?.id).toBe(first?.id);
      const { db } = await connect();
      await expect(db.deleteFrom(LONG).execute()).rejects.toThrow(/append-only/);
    });

    it("works under the append-only guard", async () => {
      const options = {
        plugins: [region],
        secret: SECRET,
        checkpoints: { tableName: "k_checkpoint", delay: 0, maxEvents: 3 },
      };
      const audit = await fresh(options, "k_event");
      await runGuard(
        appendOnlyGuard({
          provider: target.provider,
          tableName: "k_event",
          schema: { fields: region.schema ?? {}, tables: {} },
          checkpointTable: "k_checkpoint",
        }),
      );
      const { db, exec } = await connect();
      const first = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      expect((await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" }))?.id).toBe(first?.id);
      await sleep(5);
      await audit.checkpoint();
      await expect(db.updateTable("k_event").set({ action: "invoice.deleted" }).execute()).rejects.toThrow(
        /append-only/,
      );
      await expect(db.deleteFrom("k_event").execute()).rejects.toThrow(/append-only/);
      await expect(db.deleteFrom("k_checkpoint").execute()).rejects.toThrow(/append-only/);
      if (target.provider === "pg" || target.provider === "mssql") {
        // Postgres has a TRUNCATE trigger; SQL Server refuses to truncate a table a foreign key points at.
        const truncate = target.provider === "pg" ? /append-only/ : /FOREIGN KEY/;
        await expect(exec(`TRUNCATE TABLE ${q("k_event")}`)).rejects.toThrow(truncate);
        await expect(exec(`TRUNCATE TABLE ${q("k_checkpoint")}`)).rejects.toThrow(truncate);
      }
      if (target.provider === "mssql") {
        await expect(exec(`INSERT INTO [k_event_no_truncate] ([id]) VALUES (N'${first?.id}')`)).rejects.toThrow(
          /stays empty/,
        );
      }
      // An update or delete that matches no row changes nothing, so it passes.
      await db.deleteFrom("k_event").where("id", "=", "nothing").execute();
      expect(await audit.verify()).toMatchObject({ ok: true });
      expect((await audit.query({})).events).toHaveLength(1);
      // Running the guard again replaces it.
      await runGuard(
        appendOnlyGuard({ provider: target.provider, tableName: "k_event", checkpointTable: "k_checkpoint" }),
      );
      await expect(db.deleteFrom("k_event").execute()).rejects.toThrow(/append-only/);
      // The guard's triggers block DROP TABLE on nothing, but remove them so the next run starts clean.
      await (await connect()).drop(TABLES.filter((t) => t.startsWith("k_")));
    });

    it("keeps old events a sink hasn't sent, and removes them once it has", async () => {
      const sink = sinkPlugin();
      const audit = await fresh(
        {
          plugins: [sink.plugin],
          delivery: { tableName: "k_delivery" },
          retention: { keep: "365d", holdTableName: "k_hold" },
          logger: { warn: () => {} },
        },
        "k_event",
      );
      await audit.options.database.insert(oldEvents(6, 400));
      sink.state.fail = true;
      await audit.deliver();
      expect(await audit.prune()).toMatchObject({
        removed: 0,
        undelivered: 6,
        undeliveredBySink: { "webhook-test": 6 },
      });
      sink.state.fail = false;
      await audit.deliver({ maxBatches: 1 });
      expect(await audit.prune({ dryRun: true })).toMatchObject({ dryRun: true, removed: 4, undelivered: 2 });
      expect(await audit.prune()).toMatchObject({ removed: 4, undelivered: 2 });
      await audit.deliver();
      expect(await audit.prune()).toMatchObject({ removed: 2, undelivered: 0 });
    });

    it("lets prune remove old events under the guard with a keep, and nothing newer", async () => {
      const audit = await fresh(
        {
          retention: { keep: "365d", tableName: "k_retention", holdTableName: "k_hold" },
          secret: SECRET,
          checkpoints: { tableName: "k_checkpoint", delay: 0, maxEvents: 3 },
        },
        "k_event",
      );
      await runGuard(
        appendOnlyGuard({
          provider: target.provider,
          tableName: "k_event",
          checkpointTable: "k_checkpoint",
          retentionTable: "k_retention",
          keep: "365d",
        }),
      );
      const old = oldEvents(6, 400);
      await audit.options.database.insert(old);
      const recent = oldEvents(1, 10);
      await audit.options.database.insert(recent);
      await audit.log({ action: "invoice.created" });
      await sleep(5);
      await audit.checkpoint();
      expect(await audit.prune({ dryRun: true })).toMatchObject({ ok: true, dryRun: true, removed: 6 });
      expect(await audit.prune()).toMatchObject({ ok: true, removed: 6, held: 0 });
      expect(await audit.verify()).toMatchObject({ ok: true, removed: 6 });
      const { db } = await connect();
      // Events newer than keep, and retention records, stay blocked.
      await expect(
        db
          .deleteFrom("k_event")
          .where("id", "=", recent[0]?.id as string)
          .execute(),
      ).rejects.toThrow(/append-only/);
      await expect(db.deleteFrom("k_retention").execute()).rejects.toThrow(/append-only/);
      expect((await audit.query({})).events.length).toBeGreaterThanOrEqual(2);
      await (await connect()).drop(TABLES.filter((t) => t.startsWith("k_")));
    });
  });
}
