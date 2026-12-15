import { describe, expect, it, vi } from "vitest";
import { defineActions } from "../../src/actions";
import type { AdapterRow } from "../../src/adapter";
import { memoryAdapter } from "../../src/adapters/memory";
import { appendOnlyGuard } from "../../src/guard";
import { idTimestamp } from "../../src/id";
import { opentrail } from "../../src/opentrail";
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
    ...(opts.checkpoints ? { checkpoints: { secret: SECRET, delay: 0, maxEvents: 3 } } : {}),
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
      checkpoints: { secret: SECRET, delay: 0, maxEvents: 1200 },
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
    await s.database.insert([{ ...first, id: idAt(idTimestamp(first.id) + 1), targetId: "inv_late" }]);
    const report = await s.audit.prune();
    expect(report).toMatchObject({ ok: false, removed: 0, done: false, problem: { kind: "late", checkpoint: 1 } });
    expect(report.problem?.message).toMatch(/committed after the checkpoint/);
    expect((await s.audit.prune()).problem?.kind).toBe("late");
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
    const res = await audit.handler(new Request("http://x/api/audit/export?format=ndjson&organizationId=org_2"));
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

describe("guard with retention", () => {
  it("lets old events be deleted on every database, and guards the record table", () => {
    const pg = appendOnlyGuard({ provider: "pg", keep: "400d", checkpointTable: "cp", retentionTable: "rr" });
    expect(pg).toContain("opentrail_append_only_keep('34560000000')");
    expect(pg).toContain('CREATE TRIGGER "rr_append_only"');
    expect(pg).toContain("clock_timestamp()");
    const mysql = appendOnlyGuard({ provider: "mysql", keep: "1d", retentionTable: "rr" });
    expect(mysql).toContain("UTC_TIMESTAMP(3) - INTERVAL 86400000000 MICROSECOND");
    expect(mysql).toContain("`rr_no_update`");
    const sqlite = appendOnlyGuard({ provider: "sqlite", keep: 60_000 });
    expect(sqlite).toContain("printf('%08x-%04x'");
    expect(() => appendOnlyGuard({ provider: "pg", checkpointTable: "x", retentionTable: "x" })).toThrow(
      /different names/,
    );
    expect(appendOnlyGuard({ provider: "pg" })).not.toContain("keep");
  });
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("The memory adapter should have this method.");
  return value;
}
