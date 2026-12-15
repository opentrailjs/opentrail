import { describe, expect, it } from "vitest";
import type { AdapterRow } from "../../src/adapter";
import { memoryAdapter } from "../../src/adapters/memory";
import { canonicalJson, checkpointTable, DEFAULT_CHECKPOINT_TABLE, hashEvent } from "../../src/checkpoint";
import { OpentrailError } from "../../src/errors";
import { idTimestamp, minIdAt } from "../../src/id";
import { opentrail } from "../../src/opentrail";
import { definePlugin } from "../../src/plugin";
import { opentrailSchema } from "../../src/schema";
import { toStoredEvent } from "../../src/stored";
import type { StoredEvent } from "../../src/types";
import { idAt } from "./old-events";

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";
const OTHER = "another-checkpoint-secret-32-chars-long!";

const region = definePlugin({
  id: "region",
  schema: { region: { type: "string" }, reviewedAt: { type: "date" } },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

function setup(options: { maxEvents?: number; secret?: string | string[]; delay?: number } = {}) {
  const database = memoryAdapter();
  const make = (secret: string | string[] = options.secret ?? SECRET) =>
    opentrail({
      database,
      plugins: [region],
      checkpoints: { secret, delay: options.delay ?? 0, maxEvents: options.maxEvents },
    });
  const audit = make();
  const rows = () => database.events as unknown as AdapterRow[];
  const checkpointRows = () => database.tables.get(DEFAULT_CHECKPOINT_TABLE) as Map<string, Record<string, unknown>>;
  return { database, audit, make, rows, checkpointRows };
}

/** Logs `n` events and waits a moment, so they are older than a delay of 0. */
async function logEvents(audit: ReturnType<typeof setup>["audit"], n: number, from = 0) {
  for (let i = from; i < from + n; i++) {
    await audit.log({
      action: "invoice.updated",
      target: { type: "invoice", id: `inv_${i}` },
      changes: { amount: { before: i, after: i + 1 } },
      metadata: { nested: { b: 1, a: [1, 2, { z: true, y: null }] } },
    });
  }
  await new Promise((r) => setTimeout(r, 5));
}

describe("checkpoints", () => {
  it("adds the checkpoint table to the schema", () => {
    const schema = opentrailSchema({ checkpoints: {} });
    expect(schema.tables[DEFAULT_CHECKPOINT_TABLE]).toEqual(checkpointTable());
    expect(Object.keys(opentrailSchema({ checkpoints: { tableName: "proof" } }).tables)).toEqual(["proof"]);
    expect(opentrailSchema({}).tables).toEqual({});
  });

  it("covers the events in signed, linked checkpoints that verify", async () => {
    const { audit } = setup({ maxEvents: 4 });
    expect((await audit.verify()).ok).toBe(true);
    expect((await audit.verify()).head).toBeNull();

    await logEvents(audit, 10);
    const first = await audit.checkpoint();
    expect(first.created.map((c) => [c.seq, c.count])).toEqual([
      [1, 4],
      [2, 4],
      [3, 2],
    ]);
    const [c1, c2, c3] = first.created;
    expect(c1?.afterId).toBeNull();
    expect(c1?.previousHash).toBeNull();
    expect(c2?.afterId).toBe(c1?.toId);
    expect(c2?.previousHash).toBe(c1?.hash);
    expect(c3?.previousHash).toBe(c2?.hash);
    expect(first.head).toEqual(c3);

    // Nothing new: no checkpoint.
    expect((await audit.checkpoint()).created).toEqual([]);

    await logEvents(audit, 3, 10);
    const second = await audit.checkpoint();
    expect(second.created.map((c) => [c.seq, c.count, c.afterId])).toEqual([[4, 3, c3?.toId]]);

    const report = await audit.verify();
    expect(report).toMatchObject({ ok: true, checkpoints: 4, events: 13 });
    expect(report.head?.hash).toBe(second.head?.hash);
    expect(report.coveredUntil?.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("stops after maxCheckpoints and goes on from there next time", async () => {
    const { audit } = setup({ maxEvents: 2 });
    await logEvents(audit, 7);
    expect((await audit.checkpoint({ maxCheckpoints: 2 })).created).toHaveLength(2);
    expect((await audit.checkpoint()).created.map((c) => c.seq)).toEqual([3, 4]);
    expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 4, events: 7 });
  });

  it("leaves out events younger than the delay", async () => {
    const { audit } = setup({ delay: 60_000 });
    await logEvents(audit, 3);
    expect(await audit.checkpoint()).toEqual({ created: [], head: null });
  });

  it("doesn't touch the write path", async () => {
    const { audit, checkpointRows } = setup();
    await logEvents(audit, 3);
    expect(checkpointRows()).toBeUndefined();
    await audit.checkpoint();
    expect(checkpointRows().size).toBe(1);
  });

  it("names an event that was changed", async () => {
    const { audit, rows } = setup({ maxEvents: 3 });
    await logEvents(audit, 6);
    await audit.checkpoint();
    const target = rows()[4] as AdapterRow;
    (target.changes as Record<string, unknown>).amount = { before: 4, after: 500 };
    const report = await audit.verify();
    expect(report).toMatchObject({
      ok: false,
      checkpoints: 1,
      events: 3,
      problem: { kind: "changed", checkpoint: 2, eventId: target.id },
    });
    expect(report.problem?.message).toContain(target.id);
  });

  it("notices a change to a plugin column or the actor", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 2);
    await audit.checkpoint();
    (rows()[0] as AdapterRow).region = "us-east";
    expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: rows()[0]?.id });
    (rows()[0] as AdapterRow).region = "eu-west";
    expect((await audit.verify()).ok).toBe(true);
    (rows()[1] as AdapterRow).actorId = "someone-else";
    expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: rows()[1]?.id });
  });

  it("names the neighbours of a deleted event", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 5);
    await audit.checkpoint();
    const [before, , after] = rows().slice(1, 4) as AdapterRow[];
    rows().splice(2, 1);
    expect((await audit.verify()).problem).toMatchObject({
      kind: "deleted",
      checkpoint: 1,
      after: before?.id,
      before: after?.id,
    });
  });

  it("notices the last event of a checkpoint was deleted", async () => {
    const { audit, rows } = setup({ maxEvents: 2 });
    await logEvents(audit, 4);
    await audit.checkpoint();
    rows().splice(1, 1);
    expect((await audit.verify()).problem).toMatchObject({ kind: "deleted", checkpoint: 1, after: rows()[0]?.id });
  });

  it("names an event added inside a covered range", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    // An id from long before the checkpoint can't be a late commit.
    const forged = { ...structuredClone(rows()[0] as AdapterRow), id: idAt(Date.now() - 2 * 3_600_000) };
    rows().unshift(forged);
    expect((await audit.verify()).problem).toMatchObject({ kind: "added", checkpoint: 1, eventId: forged.id });
  });

  it("names an event that committed after its checkpoint as late, and still fails", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    const first = rows()[0] as AdapterRow;
    // A transaction that began before the checkpoint commits now, with an id inside its range.
    const late = { ...structuredClone(first), id: minIdAt(idTimestamp(first.id)), targetId: "inv_late" };
    rows().push(late);
    rows().sort((a, b) => (a.id < b.id ? -1 : 1));
    const report = await audit.verify();
    expect(report.ok).toBe(false);
    expect(report.problem).toMatchObject({ kind: "late", checkpoint: 1, eventId: late.id });
    expect(report.problem?.message).toMatch(/checkpoints\.delay/);
    // A late event next to a change is still reported as the change.
    (rows().find((r) => r.id !== late.id) as AdapterRow).action = "invoice.deleted";
    expect((await audit.verify()).problem?.kind).not.toBe("late");
  });

  describe("accepting a late event", () => {
    /** Three events in checkpoint 1, then one that commits into its range. */
    async function withLate(options: Parameters<typeof setup>[0] = {}) {
      const s = setup(options);
      await logEvents(s.audit, 3);
      await s.audit.checkpoint();
      const first = s.rows()[0] as AdapterRow;
      const late = { ...structuredClone(first), id: minIdAt(idTimestamp(first.id)), targetId: "inv_late" };
      s.rows().push(late);
      s.rows().sort((a, b) => (a.id < b.id ? -1 : 1));
      return { ...s, late };
    }

    it("signs a revision of the range, after which verify passes and guards the event", async () => {
      const { audit, rows, late } = await withLate();
      expect((await audit.verify()).problem?.kind).toBe("late");
      const accepted = await audit.acceptLate({ events: [late.id], reason: "A long import transaction" });
      expect(accepted.revisions).toEqual([{ checkpoint: 1, events: [late.id], hash: expect.any(String) }]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 1, events: 4, accepted: 1 });
      // Accepted, the event is covered like any other.
      (rows().find((r) => r.id === late.id) as AdapterRow).action = "invoice.deleted";
      expect((await audit.verify()).problem).toMatchObject({ kind: "changed", checkpoint: 1, eventId: late.id });
    });

    it("keeps checkpoints going after the newest one is revised", async () => {
      const { audit, late } = await withLate();
      await audit.acceptLate({ events: [late.id], reason: "A long import transaction" });
      await logEvents(audit, 2, 10);
      const { created } = await audit.checkpoint();
      expect(created.map((c) => c.seq)).toEqual([2]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 6, accepted: 1 });
    });

    it("refuses what isn't late, and names what else is wrong", async () => {
      const { audit, rows, late } = await withLate();
      const covered = rows().find((r) => r.id !== late.id) as AdapterRow;
      const fail = (input: Parameters<typeof audit.acceptLate>[0]) => audit.acceptLate(input);
      await expect(fail({ events: [late.id], reason: " " })).rejects.toThrow(/reason/);
      await expect(fail({ events: [], reason: "x" })).rejects.toThrow(/at least one event/);
      await expect(fail({ events: [covered.id], reason: "x" })).rejects.toThrow(/already covered by checkpoint 1/);
      await logEvents(audit, 1, 10);
      const newest = rows()[rows().length - 1] as AdapterRow;
      await expect(fail({ events: [newest.id], reason: "x" })).rejects.toThrow(/isn't covered by a checkpoint yet/);
      // A second late event in the same range has to be accepted with it.
      // Just after the first late event, so it is inside the range however fast the events were logged.
      const other = { ...structuredClone(late), id: `${late.id.slice(0, -1)}1`, targetId: "inv_other" };
      rows().push(other);
      rows().sort((a, b) => (a.id < b.id ? -1 : 1));
      await expect(fail({ events: [late.id], reason: "x" })).rejects.toThrow(other.id);
      // Nothing is accepted when another event of the range changed.
      covered.action = "invoice.deleted";
      await expect(fail({ events: [late.id, other.id], reason: "x" })).rejects.toThrow(/changed/);
      expect((await audit.verify()).accepted).toBe(0);
    });

    it("fails verify when a revision is changed or signed with another secret", async () => {
      const { audit, make, checkpointRows, late } = await withLate();
      await audit.acceptLate({ events: [late.id], reason: "A long import transaction" });
      const revision = checkpointRows().get("000000000001.000001") as Record<string, unknown>;
      expect(revision).toBeDefined();
      const original = structuredClone(revision);
      (revision.digests as { reason: string }).reason = "nothing to see";
      expect((await audit.verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
      Object.assign(revision, original);
      expect((await audit.verify()).ok).toBe(true);
      expect((await make(OTHER).verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
      // Without the revision, the event is late again.
      checkpointRows().delete("000000000001.000001");
      expect((await audit.verify()).problem).toMatchObject({ kind: "late", eventId: late.id });
    });
  });

  it("waits five minutes by default before covering events", async () => {
    const database = memoryAdapter();
    const audit = opentrail({ database, checkpoints: { secret: SECRET } });
    await database.insert([
      {
        ...toStoredEvent({
          id: idAt(Date.now() - 4 * 60_000),
          occurredAt: new Date(),
          action: "a.b",
          outcome: "success",
          actor: { type: "user", id: "u" },
          schemaVersion: 1,
        }),
      },
      {
        ...toStoredEvent({
          id: idAt(Date.now() - 6 * 60_000),
          occurredAt: new Date(),
          action: "a.b",
          outcome: "success",
          actor: { type: "user", id: "u" },
          schemaVersion: 1,
        }),
      },
    ]);
    expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([1]);
  });

  it("notices a checkpoint that was changed, removed or not signed with the secret", async () => {
    const { audit, checkpointRows } = setup({ maxEvents: 2 });
    await logEvents(audit, 6);
    await audit.checkpoint();
    const rows = checkpointRows();
    const second = rows.get("000000000002") as Record<string, unknown>;
    const saved = structuredClone(second);

    second.count = 3;
    expect((await audit.verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 2 });
    expect((await audit.verify()).problem?.message).toContain("was changed");

    Object.assign(second, saved);
    expect((await audit.verify()).ok).toBe(true);

    rows.delete("000000000001");
    expect((await audit.verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
    expect((await audit.verify()).problem?.message).toContain("missing");
  });

  it("refuses checkpoints made with another secret, and accepts a rotated one", async () => {
    const { audit, make } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    expect((await make(OTHER).verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
    expect((await make(OTHER).verify()).problem?.message).toContain("signed");
    expect((await make([OTHER, SECRET]).verify()).ok).toBe(true);
  });

  it("names the first problem across a forged chain", async () => {
    const { audit, rows, make } = setup({ maxEvents: 2 });
    await logEvents(audit, 4);
    await audit.checkpoint();
    // Someone without the secret changes an event and makes new checkpoints over it.
    (rows()[3] as AdapterRow).action = "invoice.deleted";
    expect((await make(OTHER).verify()).ok).toBe(false);
    expect((await audit.verify()).problem).toMatchObject({ kind: "changed", checkpoint: 2, eventId: rows()[3]?.id });
  });

  it("makes one chain when two runs start at once", async () => {
    const { audit, make } = setup({ maxEvents: 3 });
    const other = make();
    await logEvents(audit, 9);
    const [a, b] = await Promise.all([audit.checkpoint(), other.checkpoint()]);
    expect(a.created.length + b.created.length).toBeGreaterThanOrEqual(3);
    expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 3, events: 9 });
  });

  it("needs the checkpoints option and a long secret", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await expect(audit.checkpoint()).rejects.toThrow(OpentrailError);
    await expect(audit.verify()).rejects.toThrow(/checkpoints option/);
    expect(() => opentrail({ database: memoryAdapter(), checkpoints: { secret: "short" } })).toThrow(/32 characters/);
    expect(() => opentrail({ database: memoryAdapter(), checkpoints: { secret: SECRET, maxEvents: 0 } })).toThrow(
      /maxEvents/,
    );
    expect(() =>
      opentrail({ database: memoryAdapter(), checkpoints: { secret: SECRET, delay: "soon" as "1s" } }),
    ).toThrow(/delay/);
  });

  it("refuses an adapter that can't read plugin tables", async () => {
    const base = memoryAdapter();
    const { readRows: _r, insertRow: _i, ...rest } = base;
    const audit = opentrail({ database: rest, checkpoints: { secret: SECRET } });
    await expect(audit.checkpoint()).rejects.toThrow(/readRows/);
  });
});

describe("event hashes", () => {
  const event: StoredEvent = {
    id: minIdAt(Date.UTC(2026, 11, 13)).replace(/0{12}$/, "000000000001"),
    occurredAt: new Date(Date.UTC(2026, 11, 13)),
    action: "invoice.updated",
    outcome: "success",
    actorType: "user",
    actorId: "u_1",
    actorName: null,
    onBehalfOf: null,
    targetType: "invoice",
    targetId: "inv_1",
    targetName: null,
    organizationId: null,
    traceId: null,
    idempotencyKey: null,
    changes: { b: { before: 1, after: 2 }, a: { before: "x", after: null } },
    context: null,
    metadata: null,
    schemaVersion: 1,
  };

  it("don't depend on key order, empty columns or empty plugin fields", async () => {
    const reordered = { ...event, changes: { a: { after: null, before: "x" }, b: { after: 2, before: 1 } } };
    const withEmptyField = { ...event, fields: { region: null } };
    const hash = await hashEvent(event);
    expect(await hashEvent(reordered)).toEqual(hash);
    expect(await hashEvent(withEmptyField)).toEqual(hash);
    expect(await hashEvent({ ...event, fields: { region: "eu" } })).not.toEqual(hash);
    expect(await hashEvent({ ...event, targetName: "Invoice 1" })).not.toEqual(hash);
  });

  it("write JSON with sorted keys", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }, null], e: new Date(0) })).toBe(
      '{"a":[{"d":1},null],"b":1,"e":"1970-01-01T00:00:00.000Z"}',
    );
  });
});
