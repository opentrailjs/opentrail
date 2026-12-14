import { afterAll, describe, expect, it } from "vitest";
import { appendOnlyGuard } from "../../src/guard";
import { definePlugin, type OpentrailOptions, opentrail } from "../../src/index";
import { kyselyAdapter } from "../../src/kysely/index";
import type { AuditEvent } from "../../src/types";
import { oldEvents } from "../core/old-events";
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

/** Every table these tests make, so each run starts clean. */
const TABLES = [
  "audit_event",
  "team_audit",
  "k_event",
  "k_delivery",
  "k_checkpoint",
  "k_retention",
  "k_hold",
  "k_subject_key",
  "m_event",
  "m_delivery",
];

for (const target of kyselyDatabases) {
  let tdb: KyselyTestDatabase | undefined;
  const connect = async () => {
    if (!tdb) {
      tdb = await openKysely(target);
      open.push(tdb);
      await tdb.drop(TABLES);
      for (const tableName of ["audit_event", "team_audit"]) {
        const plan = await opentrail({
          database: kyselyAdapter(tdb.db, { tableName }),
        }).options.database.schema?.migrate?.();
        await plan?.run();
      }
    }
    return tdb;
  };
  /** Makes an instance and creates its tables with `migrate`, from nothing. */
  const fresh = async (options: Omit<OpentrailOptions, "database">, tableName: string) => {
    const { db, drop } = await connect();
    await drop(TABLES.filter((t) => t.startsWith(tableName.slice(0, 2))));
    const audit = opentrail({ ...options, database: kyselyAdapter(db, { tableName }) });
    await (await audit.options.database.schema?.migrate?.())?.run();
    return audit;
  };
  const q = (name: string) =>
    target.provider === "mysql" ? `\`${name}\`` : target.provider === "mssql" ? `[${name}]` : `"${name}"`;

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
        { plugins: [region], checkpoints: { secret: SECRET, tableName: "k_checkpoint", delay: 0, maxEvents: 3 } },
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

    it("locks one person's data, erases it, and verify still passes", async () => {
      const options = {
        checkpoints: { secret: SECRET, tableName: "k_checkpoint", delay: 0 },
        personalData: { secret: "a-personal-data-secret-of-32-chars!", tableName: "k_subject_key", cacheTtl: 0 },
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
      expect(JSON.stringify(rows)).not.toContain("Ada");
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

    it("prunes old events, keeps held ones, and verify still passes", async () => {
      const audit = await fresh(
        {
          retention: { keep: "365d", tableName: "k_retention", holdTableName: "k_hold" },
          checkpoints: { secret: SECRET, tableName: "k_checkpoint", delay: 0, maxEvents: 3 },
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

    it.skipIf(target.provider === "mssql")("works under the append-only guard", async () => {
      const options = {
        plugins: [region],
        checkpoints: { secret: SECRET, tableName: "k_checkpoint", delay: 0, maxEvents: 3 },
      };
      const audit = await fresh(options, "k_event");
      const guard = appendOnlyGuard({
        provider: target.provider as "pg" | "mysql" | "sqlite",
        tableName: "k_event",
        schema: { fields: region.schema ?? {}, tables: {} },
        checkpointTable: "k_checkpoint",
      });
      const { exec, db } = await connect();
      for (const statement of guard.split("--> statement-breakpoint")) await exec(statement);
      const first = await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" });
      expect((await audit.log({ action: "invoice.paid", idempotencyKey: "pay-1" }))?.id).toBe(first?.id);
      await sleep(5);
      await audit.checkpoint();
      await expect(db.updateTable("k_event").set({ action: "invoice.deleted" }).execute()).rejects.toThrow();
      await expect(db.deleteFrom("k_event").execute()).rejects.toThrow();
      expect(await audit.verify()).toMatchObject({ ok: true });
      // The guard's triggers block DROP TABLE on nothing, but remove them so the next run starts clean.
      await (await connect()).drop(["k_event", "k_checkpoint"]);
    });
  });
}
