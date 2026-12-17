import { expect } from "vitest";
import { definePlugin, type Opentrail, type OpentrailOptions } from "../../src/index";
import { columnName, EVENT_COLUMN_FIELDS } from "../../src/schema";
import type { AuditEvent } from "../../src/types";
import { checkDeadLetters, skippingSink } from "./dead-letter-checks";
import { oldEvents } from "./old-events";
import { checkDeleteRow } from "./rate-limit-checks";

// biome-ignore lint/suspicious/noExplicitAny: any instance, whatever its options.
type Instance = Opentrail<any>;

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Every column of the event table's own renamed, as an app with its own
 * naming would: `occurredAt` in `e_occurred_at`.
 */
export const RENAMED_OWN_FIELDS: Record<string, string> = Object.fromEntries(
  EVENT_COLUMN_FIELDS.map((field) => [field, `e_${columnName(field)}`]),
);

/** The same, with the plugin field `region` renamed by the adapter too. */
export const RENAMED_EVENT_FIELDS: Record<string, string> = { ...RENAMED_OWN_FIELDS, region: "e_area" };

/** Columns renamed in Opentrail's own tables, by option. */
export const RENAMED = {
  delivery: { sinkId: "sink", position: "sent_up_to", nextAttemptAt: "retry_at", leaseToken: "lease" },
  deadLetter: { id: "letter_id", eventId: "event", skippedAt: "skipped" },
  checkpoint: { id: "checkpoint_id", afterId: "after_event", toId: "last_event", createdAt: "made_at" },
  retention: { id: "record_id", removed: "removed_count", createdAt: "pruned_at" },
  hold: { id: "hold_id", targetId: "target", createdAt: "held_at" },
  subjectKey: { id: "subject", key: "wrapped_key" },
  rateLimit: { key: "client", count: "hits", resetAt: "resets" },
  note: { noteId: "nid", body: "txt" },
} as const;

/** A plugin whose columns and table name their own columns. */
export function renamedPlugin(prefix: string) {
  return definePlugin({
    id: "renamed",
    schema: {
      region: { type: "string", required: true, index: true },
      reviewedAt: { type: "date", columnName: "checked_on" },
    },
    tables: {
      [`${prefix}_note`]: {
        primaryKey: "noteId",
        fields: {
          noteId: { type: "string", columnName: RENAMED.note.noteId },
          body: { type: "string", columnName: RENAMED.note.body },
          at: { type: "date", index: true },
        },
      },
    },
    hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
  });
}

/** Every table of Opentrail's renamed, for an instance whose tables start with `prefix`. */
export function renamedOptions(prefix: string, sink = skippingSink()) {
  return {
    sink,
    options: {
      plugins: [renamedPlugin(prefix), sink.plugin],
      secret: SECRET,
      logger: { warn: () => {} },
      delivery: {
        tableName: `${prefix}_delivery`,
        fields: RENAMED.delivery,
        deadLetterTableName: `${prefix}_dead_letter`,
        deadLetterFields: RENAMED.deadLetter,
      },
      checkpoints: { tableName: `${prefix}_checkpoint`, fields: RENAMED.checkpoint, delay: 0, maxEvents: 3 },
      retention: {
        keep: "365d",
        tableName: `${prefix}_retention`,
        fields: RENAMED.retention,
        holdTableName: `${prefix}_hold`,
        holdFields: RENAMED.hold,
      },
      personalData: { tableName: `${prefix}_subject_key`, fields: RENAMED.subjectKey, cacheTtl: 0 },
      rateLimit: { storage: "database", tableName: `${prefix}_rate_limit`, fields: RENAMED.rateLimit },
    } satisfies Omit<OpentrailOptions, "database">,
  };
}

/** Every table `renamedOptions(prefix)` makes. */
export function renamedTables(prefix: string): string[] {
  return [
    "event",
    "delivery",
    "dead_letter",
    "checkpoint",
    "retention",
    "hold",
    "subject_key",
    "rate_limit",
    "note",
  ].map((t) => `${prefix}_${t}`);
}

export interface RenamedContext {
  /** An instance made with `renamedOptions(prefix)` on the table `${prefix}_event`, its tables just created. */
  audit: Instance;
  sink: ReturnType<typeof skippingSink>;
  prefix: string;
  /** The table's column names, as the database has them. */
  columns(table: string): Promise<string[]>;
}

const lower = (names: string[]) => names.map((n) => n.toLowerCase()).sort();

/** What each renamed check does. Each gets an instance of its own. */
export const RENAMED_CHECKS: Record<string, (ctx: RenamedContext) => Promise<void>> = {
  "creates every table with the renamed columns": async ({ prefix, columns }) => {
    const event = await columns(`${prefix}_event`);
    expect(lower(event)).toEqual(lower([...Object.values(RENAMED_EVENT_FIELDS), "checked_on"]));
    const has = async (table: string, renamed: Record<string, string>, kept: string) => {
      const names = lower(await columns(`${prefix}_${table}`));
      for (const [field, column] of Object.entries(renamed)) {
        expect(names).toContain(column.toLowerCase());
        expect(names).not.toContain(columnName(field));
      }
      expect(names).toContain(kept);
    };
    await has("delivery", RENAMED.delivery, "updated_at");
    await has("dead_letter", RENAMED.deadLetter, "sink_id");
    await has("checkpoint", RENAMED.checkpoint, "previous_hash");
    await has("retention", RENAMED.retention, "checkpoint_hash");
    await has("hold", RENAMED.hold, "target_type");
    await has("subject_key", RENAMED.subjectKey, "erased_at");
    await has("rate_limit", RENAMED.rateLimit, "token");
    await has("note", RENAMED.note, "at");
  },

  "writes, finds and reads events": async ({ audit }) => {
    const reviewedAt = new Date("2026-12-01T10:00:00.123Z");
    const paid = {
      action: "invoice.paid",
      actor: { type: "user", id: "u_1", name: "Ada" },
      target: { type: "invoice", id: "inv_1", name: "INV-1" },
      organizationId: "org_1",
      context: { traceId: "trace_1" },
      idempotencyKey: "pay-1",
      changes: { total: { before: 1, after: 2 } },
      metadata: { note: "renamed" },
      fields: { reviewedAt },
    } as const;
    const logged = (await audit.log(paid)) as AuditEvent;
    // The same event again: the stored one, found by its key's renamed column.
    expect((await audit.log(paid))?.id).toBe(logged.id);
    await audit.log({ action: "invoice.sent", outcome: "failure", actor: { type: "system", id: "cron" } });
    const ids = async (q: Parameters<Instance["query"]>[0]) => (await audit.query(q)).events.map((e) => e.id);
    expect(await ids({ target: { type: "invoice", id: "inv_1" } })).toEqual([logged.id]);
    expect(await ids({ actor: { type: "user", id: "u_1" } })).toEqual([logged.id]);
    expect(await ids({ action: "invoice.paid" })).toEqual([logged.id]);
    expect(await ids({ organizationId: "org_1" })).toEqual([logged.id]);
    expect(await ids({ traceId: "trace_1" })).toEqual([logged.id]);
    expect(await ids({ outcome: "success" })).toEqual([logged.id]);
    expect(await ids({ search: "INV-1" })).toEqual([logged.id]);
    expect((await audit.query({ limit: 1 })).nextCursor).toBeDefined();
    const got = await audit.get(logged.id);
    expect(got?.fields).toEqual({ region: "eu-west", reviewedAt });
    expect(got?.changes).toEqual({ total: { before: 1, after: 2 } });
  },

  "delivers, keeps dead letters and sends them again": async ({ audit, sink }) => {
    await checkDeadLetters(audit, sink);
  },

  "reads and writes a plugin table's renamed columns": async ({ audit, prefix }) => {
    const db = audit.options.database;
    const table = `${prefix}_note`;
    const at = new Date("2026-12-02T08:00:00.000Z");
    await db.upsertRow?.(table, { noteId: "n1", body: "first", at });
    expect(await db.getRow?.(table, "n1")).toEqual({ noteId: "n1", body: "first", at });
    expect(await db.updateRow?.(table, "n1", { body: "second" }, { where: { field: "body", equals: "first" } })).toBe(
      true,
    );
    expect(await db.updateRow?.(table, "n1", { body: "third" }, { where: { field: "body", equals: "first" } })).toBe(
      false,
    );
    expect((await db.readRows?.(table, { limit: 10 }))?.map((r: Record<string, unknown>) => r.body)).toEqual([
      "second",
    ]);
  },

  "checkpoints, erases a person, prunes around a hold, and verify passes": async ({ audit }) => {
    // Written as they are, so with the plugin's required field.
    await audit.options.database.insert(oldEvents(6, 400, { fields: { region: "eu-west" } }));
    for (const [id, name] of [
      ["user_1", "Ada"],
      ["user_2", "Alan"],
    ] as const) {
      await audit.log({
        action: "user.updated",
        actor: { type: "user", id, name },
        changes: { email: { before: `${id}@old.test`, after: `${id}@new.test` } },
      });
    }
    await sleep(5);
    await audit.checkpoint();
    expect(await audit.verify()).toMatchObject({ ok: true, events: 8 });
    await audit.erase("user_1");
    expect((await audit.query({ actor: { type: "user", id: "user_1" } })).events[0]?.erased).toEqual(["actor"]);
    await audit.holds.place({ reason: "Case 7", target: { type: "invoice", id: "inv_4" } });
    // Prune keeps what the sink hasn't had yet.
    expect(await audit.prune()).toMatchObject({ removed: 0, undelivered: 5 });
    await audit.deliver();
    expect(await audit.prune()).toMatchObject({ ok: true, removed: 5, held: 1 });
    await sleep(5);
    await audit.checkpoint();
    expect(await audit.verify()).toMatchObject({ ok: true, removed: 5 });
    expect((await audit.holds.list()).map((h) => h.reason)).toEqual(["Case 7"]);
  },

  "counts requests in the rate limit table": async ({ audit, prefix }) => {
    await checkDeleteRow(audit.options.database, `${prefix}_rate_limit`);
  },
};
