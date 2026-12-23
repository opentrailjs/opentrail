import { describe, expect, it, vi } from "vitest";
import { defineActions } from "../../src/actions";
import type { AdapterRow } from "../../src/adapter";
import { memoryAdapter } from "../../src/adapters/memory";
import { appendOnlyGuard } from "../../src/guard";
import { idTimestamp } from "../../src/id";
import { opentrail } from "../../src/opentrail";
import { definePlugin, type OpentrailSink } from "../../src/plugin";
import { DEFAULT_HOLD_TABLE, DEFAULT_RETENTION_TABLE, holdTable, retentionTable } from "../../src/retention-config";
import { opentrailSchema } from "../../src/schema";
import type { AuditEvent } from "../../src/types";
import { DAY, idAt, oldEvents } from "./old-events";

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";

function setup(
  opts: { checkpoints?: boolean; maxEvents?: number; archive?: (events: AuditEvent[]) => void | Promise<void> } = {},
) {
  const database = memoryAdapter();
  const audit = opentrail({
    database,
    retention: {
      keep: "365d",
      ...(opts.maxEvents ? { maxEvents: opts.maxEvents } : {}),
      ...(opts.archive ? { archive: opts.archive } : {}),
    },
    ...(opts.checkpoints ? { secret: SECRET, checkpoints: { delay: 0, maxEvents: 3 } } : {}),
  });
  const rows = () => database.events as unknown as AdapterRow[];
  const records = () => [...(database.tables.get(DEFAULT_RETENTION_TABLE)?.values() ?? [])];
  return { database, audit, rows, records };
}

/** Old events, then two new ones. Returns the old events. */
async function seed(s: ReturnType<typeof setup>, n = 6) {
  const old = oldEvents(n, 400);
  await s.database.insert(old);
  await s.audit.log({ action: "invoice.created", organizationId: "org_1" });
  await s.audit.log({ action: "invoice.created", organizationId: "org_2" });
  await new Promise((r) => setTimeout(r, 5));
  return old;
}

const actions = (s: ReturnType<typeof setup>) => s.database.events.map((e) => e.action);

describe("retention options", () => {
  it("adds the hold table, and with checkpoints the retention record table", () => {
    expect(opentrailSchema({ retention: {} }).tables).toEqual({ [DEFAULT_HOLD_TABLE]: holdTable() });
    expect(opentrailSchema({ retention: { holdTableName: "holds" }, checkpoints: {} }).tables).toMatchObject({
      holds: holdTable(),
      [DEFAULT_RETENTION_TABLE]: retentionTable(),
    });
  });

  it("refuses a keep under a minute and a bad maxEvents", () => {
    const database = memoryAdapter();
    expect(() => opentrail({ database, retention: { keep: 400 } })).toThrow(/at least one minute/);
    expect(() => opentrail({ database, retention: { keep: "1d", maxEvents: 0 } })).toThrow(/maxEvents/);
    expect(() => opentrail({ database, retention: { keep: "1x" as never } })).toThrow(/retention.keep/);
  });

  it("says which option prune and holds need", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await expect(audit.prune()).rejects.toThrow(/needs the retention option/);
    await expect(audit.holds.list()).rejects.toThrow(/needs the retention option/);
  });
});

describe("prune without checkpoints", () => {
  it("removes events older than keep, archives them first, and logs it", async () => {
    const archived: AuditEvent[] = [];
    const s = setup({ archive: (events) => void archived.push(...events) });
    const old = await seed(s);
    const report = await s.audit.prune();
    expect(report).toMatchObject({ ok: true, removed: 6, held: 0, done: true, waiting: false });
    expect(report.cutoff.getTime()).toBeLessThan(Date.now() - 365 * DAY);
    expect(archived.map((e) => e.id)).toEqual(old.map((e) => e.id));
    expect(archived[0]?.occurredAt).toBeInstanceOf(Date);
    expect(actions(s)).toEqual(["invoice.created", "invoice.created", "audit_log.pruned"]);
    const [pruned] = (await s.audit.query({ action: "audit_log.pruned" })).events;
    expect(pruned?.metadata).toMatchObject({ removed: 6, held: 0 });
    // Nothing left to remove: no new event.
    expect(await s.audit.prune()).toMatchObject({ removed: 0 });
    expect(s.database.events).toHaveLength(3);
  });

  it("stops at maxEvents and goes on next time", async () => {
    const s = setup({ maxEvents: 4 });
    await seed(s);
    expect(await s.audit.prune()).toMatchObject({ removed: 4, done: false });
    expect(await s.audit.prune()).toMatchObject({ removed: 2, done: true });
  });

  it("removes nothing when archive throws", async () => {
    const s = setup({
      archive: () => {
        throw new Error("bucket is down");
      },
    });
    await seed(s);
    await expect(s.audit.prune()).rejects.toThrow("bucket is down");
    expect(s.database.events).toHaveLength(8);
  });
});

describe("legal holds", () => {
  it("keeps the events a hold covers until it is released", async () => {
    const s = setup();
    const old = await seed(s);
    const hold = await s.audit.withContext({ actor: { type: "user", id: "legal_1" } }, () =>
      s.audit.holds.place({ reason: "Case 2026-114", organizationId: "org_1" }),
    );
    expect(hold).toMatchObject({
      reason: "Case 2026-114",
      organizationId: "org_1",
      active: true,
      createdBy: "legal_1",
    });

    const first = await s.audit.prune();
    const inOrg1 = old.filter((e) => e.organizationId === "org_1");
    expect(first).toMatchObject({ removed: old.length - inOrg1.length, held: inOrg1.length });
    expect(s.database.events.filter((e) => inOrg1.some((o) => o.id === e.id))).toHaveLength(inOrg1.length);

    const released = await s.audit.holds.release(hold.id, { reason: "Case closed" });
    expect(released).toMatchObject({ active: false, releaseReason: "Case closed" });
    expect(released.releasedAt).toBeInstanceOf(Date);
    expect(await s.audit.prune()).toMatchObject({ removed: inOrg1.length, held: 0 });

    expect(await s.audit.holds.list()).toEqual([expect.objectContaining({ id: hold.id, active: false })]);
    expect(await s.audit.holds.list({ active: true })).toEqual([]);
    const logged = (await s.audit.query({ target: { type: "legal_hold", id: hold.id } })).events;
    expect(logged.map((e) => [e.action, e.actor.id])).toEqual([
      ["legal_hold.released", "system"],
      ["legal_hold.placed", "legal_1"],
    ]);
  });

  it.each([false, true])(
    "notices a hold deleted, changed or ended in the database (checkpoints: %s)",
    async (checkpoints) => {
      const s = setup({ checkpoints });
      await seed(s);
      if (checkpoints) await s.audit.checkpoint();
      const hold = await s.audit.holds.place({ reason: "Case 2026-114", organizationId: "org_1" });
      const table = s.database.tables.get(DEFAULT_HOLD_TABLE) as Map<string, Record<string, unknown>>;
      const row = structuredClone(table.get(hold.id)) as Record<string, unknown>;
      const tampered: [string, () => unknown, RegExp][] = [
        ["deleted", () => table.delete(hold.id), /is gone/],
        ["ended", () => table.set(hold.id, { ...row, releasedAt: new Date() }), /was ended/],
        ["changed", () => table.set(hold.id, { ...row, organizationId: "org_9" }), /was changed/],
      ];
      for (const [name, tamper, says] of tampered) {
        tamper();
        const report = await s.audit.prune();
        expect(report, name).toMatchObject({ ok: false, removed: 0, problem: { kind: "hold", holdId: hold.id } });
        expect(report.problem?.message, name).toMatch(says);
        table.set(hold.id, structuredClone(row));
      }
      expect(await s.audit.prune({ dryRun: true })).toMatchObject({ ok: true, removed: 4, held: 2 });

      // Someone looked into it: the hold ends for real, with who ended it in the log.
      table.delete(hold.id);
      expect(await s.audit.holds.release(hold.id, { reason: "Closed in June" })).toMatchObject({
        id: hold.id,
        reason: "Case 2026-114",
        organizationId: "org_1",
        active: false,
      });
      expect((await s.audit.query({ action: "legal_hold.released" })).events).toHaveLength(1);
      expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 6 });
      await expect(s.audit.holds.release(hold.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    },
  );

  it("keeps the event that says a hold was placed as long as the hold", async () => {
    const s = setup();
    await seed(s);
    const hold = await s.audit.holds.place({ reason: "A long case", organizationId: "org_1" });
    // Placed two years ago.
    const placed = s.rows().find((e) => e.action === "legal_hold.placed") as AdapterRow;
    placed.id = idAt(Date.now() - 730 * DAY);
    s.rows().sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 4, held: 3 });
    await s.audit.holds.release(hold.id);
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 3, held: 0 });
  });

  it("keeps what a hold covers in the event that says it was placed", async () => {
    const s = setup();
    const from = new Date("2026-01-01T00:00:00.000Z");
    await s.audit.holds.place({ reason: "Case 1", target: { type: "invoice", id: "inv_4" }, from });
    const [event] = (await s.audit.query({ action: "legal_hold.placed" })).events;
    expect(event?.metadata).toEqual({
      reason: "Case 1",
      targetType: "invoice",
      targetId: "inv_4",
      from: from.toISOString(),
      hash: expect.any(String),
    });
  });

  it("matches on actor, target and time", async () => {
    const s = setup();
    const old = await seed(s, 6);
    await s.audit.holds.place({ reason: "a", actor: { id: "user_1" } });
    await s.audit.holds.place({ reason: "b", target: { type: "invoice", id: "inv_0" } });
    await s.audit.holds.place({ reason: "c", from: old[4]?.occurredAt, to: old[4]?.occurredAt });
    const report = await s.audit.prune();
    // user_1: 1, 3, 5. inv_0: 0. The time window: 4. Only 2 is free.
    expect(report).toMatchObject({ removed: 1, held: 5 });
    expect(s.database.events.some((e) => e.id === old[2]?.id)).toBe(false);
  });

  it("works with strictActions, checks its input, and names a missing hold", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      actions: defineActions({ "invoice.created": { message: "{actor} created an invoice" } }),
      strictActions: true,
      retention: { keep: "30d" },
    });
    await expect(audit.holds.place({ reason: "" })).rejects.toThrow(/needs a reason/);
    await expect(audit.holds.place({ reason: "x", target: { type: "" } })).rejects.toThrow(/target needs a type/);
    await expect(
      audit.holds.place({ reason: "x", from: new Date("2026-02-01"), to: new Date("2026-01-01") }),
    ).rejects.toThrow(/from must be before to/);
    const hold = await audit.holds.place({ reason: "Whole log" });
    expect((await audit.query()).events.map((e) => e.action)).toEqual(["legal_hold.placed"]);
    await expect(audit.holds.release("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await audit.holds.release(hold.id)).active).toBe(false);
    // Releasing again changes nothing.
    expect((await audit.holds.release(hold.id)).active).toBe(false);
    expect((await audit.query()).events).toHaveLength(2);
  });
});

describe("prune with checkpoints", () => {
  it("removes only checkpointed events, signs a record, and verify still passes", async () => {
    const s = setup({ checkpoints: true });
    const old = await seed(s, 7);
    // 7 old events and 2 new ones: checkpoints of 3, 3, 3.
    expect((await s.audit.checkpoint()).created.map((c) => c.count)).toEqual([3, 3, 3]);
    await s.audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_4" } });

    const report = await s.audit.prune();
    // The third checkpoint also has new events, so its old event stays for now.
    expect(report).toMatchObject({ ok: true, removed: 5, held: 1, waiting: false });
    expect(s.database.events.map((e) => e.id).slice(0, 2)).toEqual([old[4]?.id, old[6]?.id]);
    expect(s.records()).toHaveLength(2);

    const verified = await s.audit.verify();
    expect(verified).toMatchObject({ ok: true, checkpoints: 3, removed: 5 });
    expect(verified.events).toBe(s.database.events.length - 2);
  });

  it("removes a held event once the hold is released, with a second record", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    const hold = await s.audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_4" } });
    expect(await s.audit.prune()).toMatchObject({ removed: 5, held: 1 });
    await s.audit.holds.release(hold.id);
    expect(await s.audit.prune()).toMatchObject({ removed: 1, held: 0 });
    expect(s.records().map((r) => [r.seq, r.run])).toEqual([
      [1, 1],
      [2, 1],
      [2, 2],
    ]);
    expect(await s.audit.verify()).toMatchObject({ ok: true, removed: 6 });
    // Nothing more to do.
    expect(await s.audit.prune()).toMatchObject({ removed: 0, held: 0 });
  });

  it("waits for a checkpoint before removing old events", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 3);
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 0, waiting: true });
  });

  it("refuses to remove events that were changed, and verify still names them", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    (s.rows()[1] as AdapterRow).action = "invoice.deleted";
    const report = await s.audit.prune();
    expect(report).toMatchObject({ ok: false, removed: 0, problem: { kind: "changed", checkpoint: 1 } });
    expect(s.database.events).toHaveLength(8);
    expect((await s.audit.verify()).problem).toMatchObject({ kind: "changed", eventId: s.rows()[1]?.id });
  });

  it("catches a held event that was deleted or changed afterwards", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    await s.audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_4" } });
    await s.audit.prune();
    const kept = s.rows()[0] as AdapterRow;
    kept.targetName = "edited";
    expect((await s.audit.verify()).problem).toMatchObject({ kind: "changed", eventId: kept.id });
    (s.database.events as AdapterRow[]).splice(0, 1);
    expect((await s.audit.verify()).problem).toMatchObject({ kind: "deleted", checkpoint: 2 });
  });

  it("catches a forged or edited retention record", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    await s.audit.prune();
    const [record] = s.records();
    (record as Record<string, unknown>).removed = 1;
    expect((await s.audit.verify()).problem).toMatchObject({ kind: "retention", checkpoint: 1 });
  });

  it("catches events deleted without retention", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    (s.database.events as AdapterRow[]).splice(0, 2);
    expect(await s.audit.verify()).toMatchObject({ ok: false, problem: { checkpoint: 1 } });
    expect(await s.audit.prune()).toMatchObject({ ok: false, removed: 0 });
  });
});

describe("a legal hold placed while prune runs", () => {
  it.each([false, true])("keeps the events of a batch being archived, with checkpoints: %s", async (checkpoints) => {
    let s: ReturnType<typeof setup>;
    let placed = false;
    // The upload takes a while. Meanwhile, legal places a hold.
    const archive = async () => {
      if (!placed) await s.audit.holds.place({ reason: "Case 1", organizationId: "org_1" });
      placed = true;
    };
    s = setup({ checkpoints, archive });
    const old = await seed(s);
    if (checkpoints) await s.audit.checkpoint();
    const org1 = old.filter((e) => e.organizationId === "org_1").map((e) => e.id);
    expect(org1.length).toBeGreaterThan(0);

    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: old.length - org1.length, held: org1.length });
    const ids = s.database.events.map((e) => e.id);
    expect(old.filter((e) => ids.includes(e.id)).map((e) => e.id)).toEqual(org1);
    if (!checkpoints) return;
    expect(await s.audit.verify()).toMatchObject({ ok: true, removed: old.length - org1.length });
    // The signed record says the held events stay, so losing one shows.
    s.rows().splice(
      s.rows().findIndex((r) => r.id === org1[0]),
      1,
    );
    expect((await s.audit.verify()).problem).toMatchObject({ kind: "deleted" });
  });

  it("keeps the events not deleted yet, and signs that they stay", async () => {
    const database = memoryAdapter();
    const audit = opentrail({
      database,
      secret: SECRET,
      retention: { keep: "365d" },
      checkpoints: { delay: 0, maxEvents: 2000 },
    });
    const old = oldEvents(1200, 400, { organizationId: "org_1" });
    await database.insert(old);
    await audit.checkpoint();
    const deleteEvents = must(database.deleteEvents).bind(database);
    let calls = 0;
    database.deleteEvents = async (ids) => {
      const removed = await deleteEvents(ids);
      if (++calls === 1) await audit.holds.place({ reason: "Case 1", target: { type: "invoice", id: "inv_1100" } });
      return removed;
    };
    expect(await audit.prune()).toMatchObject({ ok: true, removed: 1199, held: 1 });
    const rows = database.events as unknown as AdapterRow[];
    const left = () => rows.findIndex((e) => e.id === old[1100]?.id);
    expect(left()).toBeGreaterThanOrEqual(0);
    expect(await audit.verify()).toMatchObject({ ok: true, removed: 1199 });
    // The record signed before the deletes said it goes. The one after them says it stays.
    rows.splice(left(), 1);
    expect((await audit.verify()).problem).toMatchObject({ kind: "deleted" });
  });
});

describe("two runs at once", () => {
  /** Two servers on one database. `during` runs once, after the second read its retention records and before it reads the events. */
  async function overlap(
    during: (first: ReturnType<typeof setup>["audit"], s: ReturnType<typeof setup>) => Promise<unknown>,
  ) {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    const readAfter = must(s.database.readAfter).bind(s.database);
    let waiting = true;
    const second = opentrail({
      database: {
        ...s.database,
        readAfter: async (query) => {
          if (waiting) {
            waiting = false;
            await during(s.audit, s);
          }
          return readAfter(query);
        },
      },
      secret: SECRET,
      retention: { keep: "365d" },
      checkpoints: { delay: 0, maxEvents: 3 },
    });
    return { s, second };
  }

  it("verify passes while another server prunes", async () => {
    const { second } = await overlap((first) => first.prune());
    expect(await second.verify()).toMatchObject({ ok: true, removed: 6 });
  });

  it("verify passes while another server prunes what a released hold kept", async () => {
    const { s, second } = await overlap(async (first) => {
      const [hold] = await first.holds.list({ active: true });
      await first.holds.release(must(hold).id);
      expect(await first.prune()).toMatchObject({ ok: true, removed: 2 });
    });
    await s.audit.holds.place({ reason: "Case 1", organizationId: "org_1" });
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 4, held: 2 });
    expect(await second.verify()).toMatchObject({ ok: true, removed: 6 });
  });

  it("prune goes on while another server prunes", async () => {
    const { second } = await overlap((first) => first.prune());
    expect(await second.prune()).toMatchObject({ ok: true, done: true });
    expect(await second.verify()).toMatchObject({ ok: true, removed: 6 });
  });

  it("still names an event someone else deletes during verify", async () => {
    const { second } = await overlap(async (_first, s) => s.rows().splice(1, 1));
    expect((await second.verify()).problem).toMatchObject({ kind: "deleted", checkpoint: 1 });
  });
});

describe("prune with checkpoints, when things go wrong", () => {
  it("finishes a range whose delete failed after its record was written", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 6);
    await s.audit.checkpoint();
    const deleteEvents = must(s.database.deleteEvents).bind(s.database);
    let fail = true;
    s.database.deleteEvents = async (ids) => {
      if (fail) {
        fail = false;
        throw new Error("timeout");
      }
      return deleteEvents(ids);
    };
    await expect(s.audit.prune()).rejects.toThrow("timeout");
    expect(s.records()).toHaveLength(1);
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 6, done: true });
    expect(actions(s)).toEqual(["invoice.created", "invoice.created", "audit_log.pruned"]);
    expect(await s.audit.verify()).toMatchObject({ ok: true, removed: 6 });
  });

  it("honours a hold placed while prune runs", async () => {
    let placed = false;
    const s: ReturnType<typeof setup> = setup({
      checkpoints: true,
      archive: async () => {
        if (placed) return;
        placed = true;
        await s.audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_4" } });
      },
    });
    await seed(s, 6);
    await s.audit.checkpoint();
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 5, held: 1 });
    expect(s.database.events.some((e) => e.targetId === "inv_4")).toBe(true);
  });

  it("removes a large range in chunks of at most 500 ids", async () => {
    const database = memoryAdapter();
    const audit = opentrail({
      database,
      retention: { keep: "365d", maxEvents: 5000 },
      secret: SECRET,
      checkpoints: { delay: 0, maxEvents: 1200 },
    });
    await database.insert(oldEvents(1200, 400));
    await audit.checkpoint();
    const sizes: number[] = [];
    const deleteEvents = must(database.deleteEvents).bind(database);
    database.deleteEvents = async (ids) => {
      sizes.push(ids.length);
      return deleteEvents(ids);
    };
    expect(await audit.prune()).toMatchObject({ ok: true, removed: 1200 });
    expect(sizes).toEqual([500, 500, 200]);
  });

  it("stops with a clear problem at an event that committed after its checkpoint", async () => {
    const s = setup({ checkpoints: true });
    const old = oldEvents(6, 400);
    await s.database.insert(old);
    const first = old[0] as (typeof old)[number];
    // The checkpoint was made back then, a few minutes after the events.
    vi.useFakeTimers({ toFake: ["Date"], now: idTimestamp(first.id) + 5 * 60_000 });
    try {
      await s.audit.checkpoint();
    } finally {
      vi.useRealTimers();
    }
    const lateAt = idTimestamp(first.id) + 1;
    const lateId = idAt(lateAt);
    await s.database.insert([{ ...first, id: lateId, occurredAt: new Date(lateAt), targetId: "inv_late" }]);
    const report = await s.audit.prune();
    expect(report).toMatchObject({ ok: false, removed: 0, done: false, problem: { kind: "late", checkpoint: 1 } });
    expect(report.problem?.message).toMatch(/committed after the checkpoint/);
    expect(report.problem?.message).toMatch(/acceptLate/);
    expect((await s.audit.prune()).problem?.kind).toBe("late");

    // Once someone checks the event and accepts it, retention goes on, and removes it with the rest.
    await s.audit.acceptLate({ events: [lateId], reason: "A transaction that ran long" });
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 7 });
    expect(await s.audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 0, removed: 7, accepted: 1 });
  });
});

describe("export", () => {
  it("writes CSV, with formulas made safe", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await audit.log({
      action: "invoice.updated",
      actor: { type: "user", id: "u_1", name: '=HYPERLINK("x")' },
      target: { type: "invoice", id: "inv_1", name: "Acme, Inc.\nEU" },
      metadata: { note: "hi" },
    });
    await audit.log({ action: "invoice.created", organizationId: "org_1" });
    const text = await new Response(await audit.export({ format: "csv" })).text();
    const [header, ...rest] = text.split("\r\n");
    expect(header?.split(",").slice(0, 4)).toEqual(["id", "occurred_at", "action", "outcome"]);
    expect(text).toContain(`"'=HYPERLINK(""x"")"`);
    expect(text).toContain('"Acme, Inc.\nEU"');
    expect(text).toContain('"{""note"":""hi""}"');
    expect(rest.filter(Boolean)).toHaveLength(2);
    const org = await new Response(await audit.export({ format: "csv", organizationId: "org_1" })).text();
    expect(org.split("\r\n").filter(Boolean)).toHaveLength(2);
  });

  it("writes NDJSON across pages, newest first, up to max", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    for (let i = 0; i < 230; i++)
      await audit.log({ action: "invoice.updated", target: { type: "invoice", id: `${i}` } });
    const lines = (await new Response(await audit.export({ format: "ndjson" })).text()).trim().split("\n");
    expect(lines).toHaveLength(230);
    expect(JSON.parse(lines[0] as string).target.id).toBe("229");
    const some = (await new Response(await audit.export({ format: "ndjson", max: 150 })).text()).trim().split("\n");
    expect(some).toHaveLength(150);
    await expect(audit.export({ format: "xml" as never })).rejects.toThrow(/format/);
    await expect(audit.export({ format: "csv", target: { type: "x" } as never })).rejects.toThrow(/target/);
  });

  it("serves GET /export inside the authorize scope", async () => {
    const authorize = vi.fn(() => ({ organizationId: "org_1" }));
    const audit = opentrail({ database: memoryAdapter(), authorize });
    await audit.log({ action: "invoice.created", organizationId: "org_1" });
    await audit.log({ action: "invoice.created", organizationId: "org_2" });
    const other = await audit.handler(new Request("http://x/api/audit/export?format=ndjson&organizationId=org_2"));
    expect(other.status).toBe(403);
    const res = await audit.handler(new Request("http://x/api/audit/export?format=ndjson"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="audit-events-\d{4}-\d{2}-\d{2}\.ndjson"$/,
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    const events = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.map((e) => e.organizationId)).toEqual(["org_1"]);
    expect(authorize).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ endpoint: "export", format: "ndjson" }),
    );

    const csv = await audit.handler(new Request("http://x/api/audit/export"));
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect((await audit.handler(new Request("http://x/api/audit/export?format=xml"))).status).toBe(400);
    expect((await audit.handler(new Request("http://x/api/audit/export", { method: "POST" }))).status).toBe(405);
    authorize.mockReturnValue(false as never);
    expect((await audit.handler(new Request("http://x/api/audit/export"))).status).toBe(403);
  });
});

describe("prune dry run", () => {
  it("counts what would go without removing, archiving or logging anything", async () => {
    const archive = vi.fn();
    const s = setup({ archive });
    await seed(s);
    await s.audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_2" } });
    const before = s.database.events.map((e) => e.id);
    const preview = await s.audit.prune({ dryRun: true });
    expect(preview).toMatchObject({ ok: true, dryRun: true, removed: 5, held: 1, undelivered: 0, done: true });
    expect(s.database.events.map((e) => e.id)).toEqual(before);
    expect(archive).not.toHaveBeenCalled();
    expect((await s.audit.query({ action: "audit_log.pruned" })).events).toHaveLength(0);
    // A real run does what the preview said.
    expect(await s.audit.prune()).toMatchObject({ dryRun: false, removed: 5, held: 1 });
    expect(archive).toHaveBeenCalledTimes(1);
  });

  it("stops at maxEvents like a real run", async () => {
    const s = setup({ maxEvents: 4 });
    await seed(s);
    expect(await s.audit.prune({ dryRun: true })).toMatchObject({ removed: 4, done: false });
    expect(s.database.events).toHaveLength(8);
  });

  it("with checkpoints, checks the events and writes no record", async () => {
    const s = setup({ checkpoints: true });
    await seed(s, 7);
    await s.audit.checkpoint();
    expect(await s.audit.prune({ dryRun: true })).toMatchObject({ ok: true, dryRun: true, removed: 6, held: 0 });
    expect(s.records()).toHaveLength(0);
    expect(await s.audit.verify()).toMatchObject({ ok: true, removed: 0 });
    // An edited event shows up in the preview, as it would stop a real run.
    const [first] = s.database.events;
    if (first) first.action = "invoice.deleted";
    const preview = await s.audit.prune({ dryRun: true });
    expect(preview).toMatchObject({ ok: false, removed: 0, done: false });
    expect(preview.problem?.kind).toBe("changed");
  });
});

/** A sink that keeps what it gets, and fails once it has taken `limit` events. */
function sink(id: string, options: Partial<OpentrailSink> = {}) {
  const state = { limit: Number.POSITIVE_INFINITY, received: [] as string[] };
  const plugin = definePlugin({
    id,
    sink: {
      batchSize: 3,
      retry: { base: 0, max: 0 },
      ...options,
      async send(events) {
        if (state.received.length + events.length > state.limit) throw new Error("receiver is down");
        state.received.push(...events.map((e) => e.id));
      },
    },
  });
  return { plugin, state };
}

function setupWithSinks(
  plugins: ReturnType<typeof sink>["plugin"][],
  opts: { checkpoints?: boolean; waitForDelivery?: boolean } = {},
) {
  const database = memoryAdapter();
  const audit = opentrail({
    database,
    plugins,
    logger: { warn: () => {} },
    retention: {
      keep: "365d",
      ...(opts.waitForDelivery !== undefined ? { waitForDelivery: opts.waitForDelivery } : {}),
    },
    ...(opts.checkpoints ? { secret: SECRET, checkpoints: { delay: 0, maxEvents: 3 } } : {}),
  });
  const records = () => [...(database.tables.get(DEFAULT_RETENTION_TABLE)?.values() ?? [])];
  return { database, audit, records };
}

describe("prune and sinks that haven't sent yet", () => {
  it("keeps every old event while a sink has never run, and removes them once sent", async () => {
    const r = sink("recorder");
    const s = setupWithSinks([r.plugin]);
    await s.database.insert(oldEvents(6, 400));
    const report = await s.audit.prune();
    expect(report).toMatchObject({ removed: 0, undelivered: 6, undeliveredBySink: { recorder: 6 }, done: true });
    expect(s.database.events).toHaveLength(6);
    await s.audit.deliver();
    expect(await s.audit.prune()).toMatchObject({ removed: 6, undelivered: 0, undeliveredBySink: {} });
  });

  it("removes what a sink sent and keeps the rest, per sink", async () => {
    const a = sink("a");
    const b = sink("b");
    const s = setupWithSinks([a.plugin, b.plugin]);
    const old = oldEvents(6, 400);
    await s.database.insert(old);
    a.state.limit = 3;
    b.state.limit = 0;
    await s.audit.deliver();
    expect(a.state.received).toEqual(old.slice(0, 3).map((e) => e.id));
    const report = await s.audit.prune();
    // b sent nothing, so it holds all six; a still has three to send.
    expect(report).toMatchObject({ removed: 0, undelivered: 6, undeliveredBySink: { a: 3, b: 6 } });
    b.state.limit = Number.POSITIVE_INFINITY;
    await s.audit.deliver({ sinks: ["b"] });
    expect(await s.audit.prune()).toMatchObject({ removed: 3, undelivered: 3, undeliveredBySink: { a: 3 } });
    const [pruned] = (await s.audit.query({ action: "audit_log.pruned" })).events;
    expect(pruned?.metadata).toMatchObject({ removed: 3, undelivered: 3 });
    a.state.limit = Number.POSITIVE_INFINITY;
    await s.audit.deliver();
    expect(await s.audit.prune()).toMatchObject({ removed: 3, undelivered: 0 });
  });

  it("agrees with delivery about an event that committed long after the window", async () => {
    const r = sink("recorder");
    const s = setupWithSinks([r.plugin]);
    const old = oldEvents(3, 400);
    await s.database.insert([old[0], old[2]].filter((e) => e !== undefined));
    await s.audit.deliver();
    // The middle event, made 400 days ago, commits only now: far past the window, so delivery passes over it.
    await s.database.insert(old.slice(1, 2));
    await s.audit.deliver();
    expect(r.state.received).not.toContain(old[1]?.id);
    // Retention reads the mark the same way, so it doesn't keep the event waiting for a send that never comes.
    expect(await s.audit.prune()).toMatchObject({ removed: 3, undelivered: 0 });
  });

  it("keeps old events a sink hasn't sent, and removes them once it has", async () => {
    const r = sink("recorder");
    const s = setupWithSinks([r.plugin]);
    const old = oldEvents(3, 400);
    await s.database.insert(old);
    expect(await s.audit.prune()).toMatchObject({ removed: 0, undelivered: 3 });
    await s.audit.deliver();
    expect(await s.audit.prune()).toMatchObject({ removed: 3, undelivered: 0 });
  });

  it("doesn't wait for a sink that starts from now, or when waitForDelivery is off", async () => {
    const now = sink("now", { startFrom: "now" });
    const s = setupWithSinks([now.plugin]);
    await s.database.insert(oldEvents(3, 400));
    expect(await s.audit.prune()).toMatchObject({ removed: 3, undelivered: 0 });

    const stuck = sink("stuck");
    const off = setupWithSinks([stuck.plugin], { waitForDelivery: false });
    await off.database.insert(oldEvents(3, 400));
    expect(await off.audit.prune()).toMatchObject({ removed: 3, undelivered: 0 });
    expect(() =>
      opentrail({ database: memoryAdapter(), retention: { keep: "1d", waitForDelivery: "no" as never } }),
    ).toThrow(/waitForDelivery/);
  });

  it("with checkpoints, keeps unsent events in the record and removes them on a later run", async () => {
    const r = sink("recorder", { batchSize: 1 });
    const s = setupWithSinks([r.plugin], { checkpoints: true });
    const old = oldEvents(6, 400);
    await s.database.insert(old);
    await s.audit.checkpoint();
    // The second checkpoint's range is half sent.
    r.state.limit = 4;
    await s.audit.deliver();
    expect(await s.audit.prune({ dryRun: true })).toMatchObject({ removed: 4, undelivered: 2 });
    expect(await s.audit.prune()).toMatchObject({
      ok: true,
      removed: 4,
      undelivered: 2,
      undeliveredBySink: { recorder: 2 },
    });
    expect(await s.audit.verify()).toMatchObject({ ok: true, removed: 4 });
    r.state.limit = Number.POSITIVE_INFINITY;
    await s.audit.deliver();
    expect(await s.audit.prune()).toMatchObject({ ok: true, removed: 2, undelivered: 0 });
    expect(await s.audit.verify()).toMatchObject({ ok: true, removed: 6 });
    expect(s.records().map((x) => [x.seq, x.run])).toEqual([
      [1, 1],
      [2, 1],
      [2, 2],
    ]);
  });
});

describe("guard with retention", () => {
  it("lets old events be deleted on every database, and guards the record table", () => {
    const pg = appendOnlyGuard({ provider: "pg", keep: "400d", checkpointTable: "cp", retentionTable: "rr" });
    expect(pg).toContain("opentrail_append_only_keep('34560000000')");
    expect(pg).toContain('CREATE TRIGGER "rr_append_only"');
    expect(pg).toContain("clock_timestamp()");
    const mysql = appendOnlyGuard({ provider: "mysql", keep: "1d", retentionTable: "rr" });
    expect(mysql).toContain("UTC_TIMESTAMP(3) - INTERVAL 86400000000 MICROSECOND");
    expect(mysql).toContain("`rr_no_update`");
    // MySQL's SIGNAL takes 128 characters at most, so the long message is cut down there.
    for (const m of mysql.matchAll(/MESSAGE_TEXT = '([^']*)'/g)) expect(m[1]?.length).toBeLessThanOrEqual(128);
    const long = appendOnlyGuard({ provider: "mysql", keep: "1d", tableName: "a".repeat(64) });
    for (const m of long.matchAll(/MESSAGE_TEXT = '([^']*)'/g)) expect(m[1]?.length).toBeLessThanOrEqual(128);
    const sqlite = appendOnlyGuard({ provider: "sqlite", keep: 60_000 });
    expect(sqlite).toContain("printf('%08x-%04x'");
    expect(() => appendOnlyGuard({ provider: "pg", checkpointTable: "x", retentionTable: "x" })).toThrow(
      /different names/,
    );
    expect(appendOnlyGuard({ provider: "pg" })).not.toContain("keep");
  });

  it("writes the SQL Server guard, with a keep longer than an int of milliseconds", () => {
    const sql = appendOnlyGuard({ provider: "mssql", keep: "400d", checkpointTable: "cp", retentionTable: "rr" });
    expect(sql).toContain("CREATE OR ALTER TRIGGER [audit_event_append_only] ON [audit_event] AFTER UPDATE, DELETE AS");
    expect(sql).toContain("DATEADD(millisecond, -0, DATEADD(day, -400, SYSUTCDATETIME()))");
    // The lock table copies the id column, so its type and collation match whatever the table has.
    expect(sql).toContain("SELECT TOP 0 [id] INTO [audit_event_no_truncate] FROM [audit_event];");
    expect(sql).toContain(
      "ALTER TABLE [audit_event_no_truncate] ADD CONSTRAINT [audit_event_no_truncate_fk] FOREIGN KEY ([id]) REFERENCES [audit_event] ([id]);",
    );
    expect(sql).toContain(
      "ALTER TABLE [cp_no_truncate] ADD CONSTRAINT [cp_no_truncate_fk] FOREIGN KEY ([id]) REFERENCES [cp] ([id]);",
    );
    expect(sql).toContain("CREATE OR ALTER TRIGGER [rr_append_only] ON [rr]");
    // Only the event table lets old rows go.
    expect(sql.match(/SYSUTCDATETIME/g)).toHaveLength(1);
    expect(sql).toContain("\nGO\n");
    expect(sql).not.toContain("statement-breakpoint");
    const odd = appendOnlyGuard({ provider: "mssql", keep: 90_061_001 });
    expect(odd).toContain("DATEADD(millisecond, -3661001, DATEADD(day, -1, SYSUTCDATETIME()))");
    expect(appendOnlyGuard({ provider: "mssql" })).not.toContain("SYSUTCDATETIME");
    expect(() => appendOnlyGuard({ provider: "mssql", tableName: "a".repeat(111) })).toThrow(/too long/);
  });
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("The memory adapter should have this method.");
  return value;
}
