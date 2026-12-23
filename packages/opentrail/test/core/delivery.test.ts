import { describe, expect, it, onTestFinished, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import type { DeliveryReport } from "../../src/delivery";
import { isRejected, rejected } from "../../src/delivery-errors";
import { OpentrailError } from "../../src/errors";
import { generateId, idTimestamp, minIdAt } from "../../src/id";
import { opentrail } from "../../src/opentrail";
import { definePlugin, type OpentrailSink } from "../../src/plugin";
import { deliveryTable, opentrailSchema } from "../../src/schema";
import { toStoredEvent } from "../../src/stored";
import type { SpanLike, TracerLike } from "../../src/tracing";
import type { AuditEvent, StoredEvent } from "../../src/types";
import { checkJsonNull, checkJsonValues, notesPlugin } from "./json-checks";
import { checkUpdateRow } from "./lease-checks";

/** An event id made at `ms`, which generateId can't do for a time in the past. */
function idAt(ms: number): string {
  return `${minIdAt(ms).slice(0, -12)}${Math.floor(Math.random() * 2 ** 40)
    .toString(16)
    .padStart(12, "0")}`;
}

/** A sink that keeps what it gets, and can be made to fail. */
function recorder(id = "recorder", options: Partial<OpentrailSink> = {}) {
  const received: AuditEvent[][] = [];
  const state = { fail: false };
  const plugin = definePlugin({
    id,
    sink: {
      batchSize: 3,
      retry: { base: 0, max: 0 },
      ...options,
      async send(events) {
        if (state.fail) throw new Error("receiver is down");
        received.push(events);
      },
    },
  });
  const ids = () => received.flat().map((e) => e.id);
  return { plugin, received, state, ids };
}

function setup(...plugins: ReturnType<typeof recorder>["plugin"][]) {
  const database = memoryAdapter();
  const logger = { warn: vi.fn() };
  const audit = opentrail({ database, plugins, logger, delivery: { window: "30s" } });
  const log = (n: number) =>
    Promise.all(
      Array.from({ length: n }, (_, i) =>
        audit.log({ action: "invoice.updated", target: { type: "invoice", id: `inv_${i}` } }),
      ),
    );
  return { audit, database, logger, log };
}

describe("audit.deliver()", () => {
  it("sends every event once, oldest first, in batches", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(7);
    const report = await audit.deliver();
    expect(report.sinks).toEqual([{ id: "recorder", sent: 7, caughtUp: true }]);
    expect(r.received.map((b) => b.length)).toEqual([3, 3, 1]);
    const sorted = database.events.map((e) => e.id).sort();
    expect(r.ids()).toEqual(sorted);

    // Nothing new: nothing is sent again, even though the window is read again.
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 0, caughtUp: true });
    await log(2);
    expect((await audit.deliver()).sinks[0]?.sent).toBe(2);
    expect(new Set(r.ids()).size).toBe(9);
    expect(r.ids()).toHaveLength(9);
  });

  it("holds a batch smaller than batchSize until its oldest event is maxWait old", async () => {
    const r = recorder("recorder", { maxWait: "500ms" });
    const { audit, log } = setup(r.plugin);
    await log(2);
    expect((await audit.deliver()).sinks[0]).toEqual({ id: "recorder", sent: 0, held: 2, caughtUp: true });
    await log(2);
    // A full batch goes at once, and the event left over waits.
    expect((await audit.deliver()).sinks[0]).toEqual({ id: "recorder", sent: 3, held: 1, caughtUp: true });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await audit.deliver()).sinks[0]).toEqual({ id: "recorder", sent: 1, caughtUp: true });
    expect(r.received.map((b) => b.length)).toEqual([3, 1]);
  });

  it("says a wrong maxWait when opentrail() starts, not each time the sink sends", () => {
    const r = recorder("recorder", { maxWait: "soon" as never });
    expect(() => setup(r.plugin)).toThrow('Sink "recorder" maxWait must be milliseconds');
  });

  it("sends a failed batch again just as it was, from another process too, and an event that committed late after it", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(3);
    r.state.fail = true;
    expect((await audit.deliver()).sinks[0]?.error).toBeDefined();
    const failed = database.events.map((e) => e.id).sort();
    // An event made just before the batch's first one commits now, as at the end of a long transaction.
    const late = idAt(idTimestamp(failed[0] as string) - 1);
    await database.insert([{ ...(database.events[0] as StoredEvent), id: late, action: "invoice.paid" }]);
    r.state.fail = false;
    // The mark keeps the batch, so the process that tries next sends it, whichever it is.
    const other = opentrail({ database, plugins: [r.plugin], logger: { warn: () => {} }, delivery: { window: "30s" } });
    expect((await other.deliver({ force: true })).sinks[0]).toEqual({ id: "recorder", sent: 4, caughtUp: true });
    expect(r.received.map((b) => b.map((e) => e.id))).toEqual([failed, [late]]);
    expect((await audit.deliver()).sinks[0]).toEqual({ id: "recorder", sent: 0, caughtUp: true });
  });

  it("doesn't pass over an event that committed late while a refused batch goes again in parts", async () => {
    const receiver = { down: true, refuse: new Set<string>() };
    const received: string[] = [];
    const plugin = definePlugin({
      id: "picky",
      sink: {
        batchSize: 3,
        retry: { base: 0, max: 0 },
        async send(events) {
          if (receiver.down) throw new Error("receiver is down");
          if (events.some((e) => receiver.refuse.has(e.id))) throw rejected("400 Bad Request");
          received.push(...events.map((e) => e.id));
        },
      },
    });
    const { audit, database } = setupWindow("5ms", plugin);
    for (let i = 0; i < 3; i++) await audit.log({ action: "invoice.updated" });
    const ids = database.events.map((e) => e.id).sort();
    expect((await audit.deliver()).sinks[0]?.error).toBeDefined();
    const late = idAt(idTimestamp(ids[0] as string) - 1);
    await database.insert([{ ...(database.events[0] as StoredEvent), id: late, action: "invoice.paid" }]);
    // Long after the window: the receiver is back, but refuses the last event of the batch.
    await sleep(20);
    receiver.down = false;
    receiver.refuse.add(ids[2] as string);
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 2 });
    expect(received).toEqual([ids[0], ids[1]]);
    receiver.refuse.clear();
    expect((await audit.deliver({ force: true })).sinks[0]).toEqual({ id: "picky", sent: 2, caughtUp: true });
    expect(received).toEqual([ids[0], ids[1], ids[2], late]);
  });

  it("sends whole events, as log() returned them", async () => {
    const r = recorder();
    const { audit } = setup(r.plugin);
    const logged = await audit.withContext({ actor: { type: "user", id: "user_1", name: "Abebe" } }, () =>
      audit.log({
        action: "invoice.updated",
        target: { type: "invoice", id: "inv_1" },
        changes: { price: { before: 100, after: 120 } },
        metadata: { password: "secret" },
      }),
    );
    await audit.deliver();
    expect(r.received[0]?.[0]).toEqual(logged);
    expect(r.received[0]?.[0]?.metadata).toEqual({ password: "[REDACTED]" });
  });

  it("keeps a mark per sink in the delivery table", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(2);
    await audit.deliver();
    const mark = database.tables.get("audit_delivery")?.get("recorder");
    expect(mark).toMatchObject({ sinkId: "recorder", attempts: 0, nextAttemptAt: null, lastError: null });
    // Both events are younger than the window, so the position stays below them and they are remembered.
    expect(String(mark?.position) < String(r.ids()[0])).toBe(true);
    expect(mark?.recent).toEqual(r.ids());
  });

  it("keeps events while a sink is down and catches up when it is back", async () => {
    const r = recorder();
    const { audit, log, logger } = setup(r.plugin);
    await log(2);
    await audit.deliver();
    r.state.fail = true;
    await log(5);
    const failed = await audit.deliver();
    expect(failed.sinks[0]).toMatchObject({ id: "recorder", sent: 0, caughtUp: false });
    expect(failed.sinks[0]?.error).toBeInstanceOf(Error);
    expect(failed.sinks[0]?.retryAt).toBeInstanceOf(Date);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Sink "recorder" failed'), expect.any(Error));
    await audit.deliver(); // still down

    r.state.fail = false;
    const back = await audit.deliver();
    expect(back.sinks[0]).toMatchObject({ sent: 5, caughtUp: true });
    expect(r.ids()).toHaveLength(7);
    expect(new Set(r.ids()).size).toBe(7);
  });

  it("waits between tries, doubling up to the maximum", async () => {
    const r = recorder("slow", { retry: { base: "1s", max: "4s" } });
    const { audit, database, log } = setup(r.plugin);
    r.state.fail = true;
    await log(1);
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      const before = Date.now();
      const report = await audit.deliver({ force: true });
      waits.push(Math.round(((report.sinks[0]?.retryAt?.getTime() ?? 0) - before) / 1000));
    }
    expect(waits).toEqual([1, 2, 4, 4]);
    expect(database.tables.get("audit_delivery")?.get("slow")).toMatchObject({
      attempts: 4,
      lastError: "receiver is down",
    });

    // Before the retry time, deliver() leaves the sink alone and says when it will try.
    r.state.fail = false;
    const waiting = await audit.deliver();
    expect(waiting.sinks[0]).toMatchObject({ sent: 0, caughtUp: false });
    expect(waiting.sinks[0]?.retryAt).toBeInstanceOf(Date);
    expect(r.ids()).toHaveLength(0);
    expect((await audit.deliver({ force: true })).sinks[0]?.sent).toBe(1);
    expect(database.tables.get("audit_delivery")?.get("slow")).toMatchObject({ attempts: 0, lastError: null });
  });

  it("tells the sink which try it is", async () => {
    const attempts: number[] = [];
    let fail = 2;
    const plugin = definePlugin({
      id: "counting",
      sink: {
        retry: { base: 0 },
        async send(_events, info) {
          attempts.push(info.attempt);
          if (fail-- > 0) throw new Error("not yet");
        },
      },
    });
    const { audit, log } = setup(plugin as never);
    await log(1);
    for (let i = 0; i < 3; i++) await audit.deliver();
    expect(attempts).toEqual([1, 2, 3]);
  });

  it("sends an event that committed late, inside the window, exactly once", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(3);
    await audit.deliver();
    // A long transaction commits now an event whose id is older than the newest one sent.
    const late = idAt(Date.now() - 5_000);
    const event = (await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "late" } })) as AuditEvent;
    await database.insert([toStoredEvent({ ...event, id: late, occurredAt: new Date(Date.now() - 5_000) })]);
    await audit.deliver();
    expect(r.ids()).toContain(late);
    expect(r.ids().filter((id) => id === late)).toHaveLength(1);
    await audit.deliver();
    expect(r.ids()).toHaveLength(5);
  });

  it("skips an event that commits later than the window", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(1);
    await audit.deliver();
    const tooLate = idAt(Date.now() - 120_000);
    const [e] = database.events;
    await database.insert([{ ...(e as StoredEvent), id: tooLate }]);
    await audit.deliver();
    expect(r.ids()).not.toContain(tooLate);
  });

  it("starts from the beginning by default, or from now", async () => {
    const all = recorder("all");
    const fresh = recorder("fresh", { startFrom: "now" });
    const { audit, log } = setup(all.plugin, fresh.plugin);
    await log(4);
    await audit.deliver();
    expect(all.ids()).toHaveLength(4);
    expect(fresh.ids()).toHaveLength(0);
    await log(2);
    await audit.deliver();
    expect(all.ids()).toHaveLength(6);
    expect(fresh.ids()).toHaveLength(2);
  });

  it("keeps sinks apart: one failing doesn't hold up another", async () => {
    const a = recorder("a");
    const b = recorder("b");
    const { audit, log } = setup(a.plugin, b.plugin);
    b.state.fail = true;
    await log(4);
    const report = await audit.deliver();
    expect(report.sinks.map((s) => [s.id, s.sent])).toEqual([
      ["a", 4],
      ["b", 0],
    ]);
    b.state.fail = false;
    expect((await audit.deliver({ sinks: ["b"] })).sinks).toEqual([{ id: "b", sent: 4, caughtUp: true }]);
    await expect(audit.deliver({ sinks: ["nope"] })).rejects.toThrow(/No sink plugin/);
  });

  it("stops after maxBatches and carries on in the next call", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    await log(10);
    expect((await audit.deliver({ maxBatches: 2 })).sinks[0]).toMatchObject({ sent: 6, caughtUp: false });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 4, caughtUp: true });
    expect(new Set(r.ids()).size).toBe(10);
  });

  it("runs one delivery at a time, so calls made together don't send twice", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    await log(5);
    await Promise.all([audit.deliver(), audit.deliver(), audit.deliver()]);
    expect(r.ids()).toHaveLength(5);
  });

  it("does nothing without sinks, and refuses an adapter that can't deliver", async () => {
    const plain = opentrail({ database: memoryAdapter() });
    expect(await plain.deliver()).toEqual({ sinks: [] });
    expect(() => plain.startDelivery()).toThrow(/at least one sink/);

    const { readAfter: _r, getRow: _g, upsertRow: _u, ...limited } = memoryAdapter();
    const r = recorder();
    const audit = opentrail({ database: limited, plugins: [r.plugin] });
    await expect(audit.deliver()).rejects.toThrow(/can't deliver events/);
  });

  it("refuses two sinks with the same id and bad durations", () => {
    expect(() => opentrail({ database: memoryAdapter(), plugins: [recorder().plugin, recorder().plugin] })).toThrow(
      /Two sinks have the id "recorder"/,
    );
    expect(() =>
      opentrail({ database: memoryAdapter(), plugins: [recorder().plugin], delivery: { window: "soon" as never } }),
    ).toThrow(OpentrailError);
  });
});

/** Like `setup`, with a short window so a test can wait for events to settle. */
function setupWindow(window: `${number}ms` | `${number}s`, ...plugins: ReturnType<typeof recorder>["plugin"][]) {
  const database = memoryAdapter();
  const logger = { warn: vi.fn() };
  const audit = opentrail({ database, plugins, logger, delivery: { window } });
  return { audit, database, logger };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("more events than the mark remembers", () => {
  it("sends each event exactly once when more than 2000 fall inside the window", async () => {
    const r = recorder("many", { batchSize: 100 });
    const { audit, database } = setupWindow("2s", r.plugin);
    const first = (await audit.log({ action: "invoice.updated" })) as AuditEvent;
    const template = toStoredEvent(first);
    const now = Date.now();
    await database.insert(
      Array.from({ length: 2500 }, (_, i) => ({
        ...template,
        id: idAt(now - 1_500 + Math.floor(i / 2)),
        occurredAt: new Date(now),
      })),
    );
    await audit.deliver({ maxBatches: 100 });
    // Events past the remembered list wait until they are older than the window, then go.
    await sleep(2_100);
    expect((await audit.deliver({ maxBatches: 100 })).sinks[0]).toMatchObject({ caughtUp: true });
    expect((await audit.deliver({ maxBatches: 100 })).sinks[0]).toMatchObject({ sent: 0, caughtUp: true });
    await audit.log({ action: "invoice.paid" });
    expect((await audit.deliver({ maxBatches: 100 })).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
    expect(r.ids()).toHaveLength(2502);
    expect(new Set(r.ids()).size).toBe(2502);
    expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ pending: 0, status: "ok" });
  });

  it("never loses a late commit hidden among more than 2000 recent events", async () => {
    // A clock that stands still: on a slow machine, the late event would be older than the window by now.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const r = recorder("busy", { batchSize: 100 });
    const { audit, database } = setupWindow("2s", r.plugin);
    const first = (await audit.log({ action: "invoice.updated" })) as AuditEvent;
    const template = toStoredEvent(first);
    const now = Date.now();
    await database.insert(
      Array.from({ length: 2500 }, (_, i) => ({
        ...template,
        id: idAt(now - 1_500 + Math.floor(i / 2)),
        occurredAt: new Date(now),
      })),
    );
    await audit.deliver({ maxBatches: 100 });
    // A transaction that started before most of the burst commits now.
    const late = idAt(now - 1_490);
    await database.insert([{ ...template, id: late, occurredAt: new Date(now - 1_490) }]);
    await audit.deliver({ maxBatches: 100 });
    vi.setSystemTime(now + 2_100);
    await audit.deliver({ maxBatches: 100 });
    expect(r.ids().filter((id) => id === late)).toHaveLength(1);
    expect(new Set(r.ids()).size).toBe(2502);
    expect(r.ids()).toHaveLength(2502);
  });

  it("keeps the newest events moving when a writer's clock runs fast", async () => {
    const r = recorder("skew", { batchSize: 100 });
    const { audit, database, logger } = setupWindow("2s", r.plugin);
    const first = (await audit.log({ action: "invoice.updated" })) as AuditEvent;
    // A server whose clock is two minutes ahead writes an event.
    const ahead = idAt(Date.now() + 120_000);
    await database.insert([{ ...toStoredEvent(first), id: ahead, occurredAt: new Date(Date.now() + 120_000) }]);
    await audit.deliver();
    expect(r.ids()).toEqual([first.id, ahead]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("ahead of this server's clock"));
    // Servers with the right time keep writing; their events must still go out.
    const later = await Promise.all([1, 2, 3].map(() => audit.log({ action: "invoice.paid" })));
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 3, caughtUp: true });
    expect(r.ids().slice(2).sort()).toEqual(later.map((e) => (e as AuditEvent).id).sort());
    expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ pending: 0 });
  });
});

describe("delivery spans", () => {
  interface Recorded {
    name: string;
    attributes: Record<string, unknown>;
    status?: { code: number; message?: string };
    exceptions: unknown[];
    ended: boolean;
  }

  /** A tracer that keeps every span, as OpenTelemetry's would export them. */
  function fakeTracer() {
    const spans: Recorded[] = [];
    const tracer: TracerLike = {
      startActiveSpan(name, options, fn) {
        const record: Recorded = { name, attributes: { ...options.attributes }, exceptions: [], ended: false };
        spans.push(record);
        const span: SpanLike = {
          setAttribute: (key, value) => {
            record.attributes[key] = value;
          },
          recordException: (exception) => {
            record.exceptions.push(exception);
          },
          setStatus: (status) => {
            record.status = status;
          },
          end: () => {
            record.ended = true;
          },
        };
        return fn(span) as ReturnType<typeof fn>;
      },
    };
    return { tracer, spans };
  }

  it("sends each batch in a span with the sink, the events and the try, and records a failure", async () => {
    const r = recorder();
    const { tracer, spans } = fakeTracer();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [r.plugin],
      logger: { warn: () => {} },
      delivery: { tracer },
    });
    await audit.log({ action: "invoice.created" });
    await audit.log({ action: "invoice.paid" });
    r.state.fail = true;
    await audit.deliver();
    r.state.fail = false;
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 2 });
    const attributes = (attempt: number) => ({
      "opentrail.sink": "recorder",
      "opentrail.events": 2,
      "opentrail.attempt": attempt,
    });
    expect(spans.map((s) => [s.name, s.attributes, s.ended])).toEqual([
      ["opentrail.delivery.send", attributes(1), true],
      ["opentrail.delivery.send", attributes(2), true],
    ]);
    expect(spans[0]?.status).toEqual({ code: 2, message: "receiver is down" });
    expect(String(spans[0]?.exceptions[0])).toContain("receiver is down");
    expect(spans[1]?.status).toBeUndefined();
    expect(spans[1]?.exceptions).toEqual([]);
  });
});

describe("refused events", () => {
  /** A sink whose receiver refuses events with action `bad.event` for good. */
  function picky(id: string, options: Partial<OpentrailSink> = {}) {
    const received: string[] = [];
    let calls = 0;
    // Set to false once the receiver is fixed and takes the event it refused.
    const state = { strict: true };
    const plugin = definePlugin({
      id,
      sink: {
        batchSize: 5,
        retry: { base: 0, max: 0 },
        ...options,
        async send(events) {
          calls++;
          if (state.strict && events.some((e) => e.action === "bad.event")) {
            throw rejected("400 Bad Request: event too large");
          }
          for (const e of events) received.push(e.id);
        },
      },
    });
    return { plugin, received, state, calls: () => calls };
  }

  async function logWithBad(audit: ReturnType<typeof setup>["audit"]) {
    const ids: string[] = [];
    for (const action of ["a.one", "a.two", "bad.event", "a.four", "a.five", "a.six"]) {
      ids.push(((await audit.log({ action })) as AuditEvent).id);
    }
    return ids;
  }

  it("finds a refused event by sending the batch again in halves, not one event at a time", async () => {
    const s = picky("halves", { batchSize: 16, onRejected: "skip" });
    const { audit } = setup(s.plugin as never);
    const ids: string[] = [];
    for (let i = 0; i < 16; i++) {
      ids.push(((await audit.log({ action: i === 2 ? "bad.event" : "a.good" })) as AuditEvent).id);
    }
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 15, skipped: 1, caughtUp: true });
    expect(s.received).toEqual(ids.filter((_, i) => i !== 2));
    // 16 refused, then 0-7, 0-3 refused, 0-1 sent, 2-3 refused, 2 refused and 3 sent, 4-7 and 8-15 sent.
    expect(s.calls()).toBe(9);
  });

  it("finds two refused events in one batch, and stops at the first by default", async () => {
    const skipping = picky("skip", { batchSize: 8, onRejected: "skip" });
    const stopping = picky("stop", { batchSize: 8 });
    const { audit } = setup(skipping.plugin as never, stopping.plugin as never);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push(((await audit.log({ action: i === 1 || i === 6 ? "bad.event" : "a.good" })) as AuditEvent).id);
    }
    const [skipped, stopped] = (await audit.deliver()).sinks;
    expect(skipped).toMatchObject({ sent: 6, skipped: 2, caughtUp: true });
    expect(skipping.received).toEqual(ids.filter((_, i) => i !== 1 && i !== 6));
    expect(stopped).toMatchObject({ sent: 1, caughtUp: false });
    expect(stopping.received).toEqual([ids[0]]);
  });

  it("sends smaller batches once the receiver refuses a batch whole but takes its parts", async () => {
    const sizes: number[] = [];
    const plugin = definePlugin({
      id: "limited",
      sink: {
        batchSize: 8,
        retry: { base: 0, max: 0 },
        async send(events) {
          sizes.push(events.length);
          if (events.length > 4) throw rejected("413 Payload Too Large");
        },
      },
    });
    const { audit, logger, log } = setup(plugin as never);
    await log(16);
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 16, caughtUp: true });
    expect(sizes).toEqual([8, 4, 4, 4, 4]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("at most 4 events a batch"));
    // Later runs keep the smaller size.
    await log(8);
    await audit.deliver();
    expect(sizes.slice(5)).toEqual([4, 4]);
  });

  it("keeps the batch size when the receiver refused an event, not the batch", async () => {
    const s = picky("one-bad", { batchSize: 4, onRejected: "skip" });
    const { audit } = setup(s.plugin as never);
    for (let i = 0; i < 8; i++) await audit.log({ action: i === 1 ? "bad.event" : "a.good" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 7, skipped: 1 });
    // 0-3 refused, 0-1 refused, 0 sent, 1 refused, 2-3 sent, then 4-7 in one batch.
    expect(s.calls()).toBe(6);
  });

  it("makes errors that mark a refusal", () => {
    const error = rejected("nope", { cause: "x" });
    expect(error).toBeInstanceOf(Error);
    expect(error.permanent).toBe(true);
    expect(error.cause).toBe("x");
    expect(isRejected(error)).toBe(true);
    expect(isRejected(new Error("down"))).toBe(false);
    expect(isRejected(undefined)).toBe(false);
  });

  it("by default sends the events before the refused one, then keeps trying it", async () => {
    const s = picky("stop");
    const { audit, logger } = setup(s.plugin as never);
    const ids = await logWithBad(audit);
    const report = (await audit.deliver()).sinks[0];
    expect(report).toMatchObject({ sent: 2, caughtUp: false });
    expect(isRejected(report?.error)).toBe(true);
    expect(s.received).toEqual(ids.slice(0, 2));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('onRejected: "skip"'), expect.any(Error));
    const health = (await audit.deliveryHealth()).sinks[0];
    expect(health).toMatchObject({ status: "failing", failures: 1, lastError: "400 Bad Request: event too large" });
    // Still stuck on the same event.
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 0, caughtUp: false });
  });

  it('with onRejected: "skip", passes over the refused event and sends the rest', async () => {
    const s = picky("skip", { onRejected: "skip" });
    const { audit, logger } = setup(s.plugin as never);
    const ids = await logWithBad(audit);
    const report = (await audit.deliver()).sinks[0];
    expect(report).toMatchObject({ sent: 5, skipped: 1, caughtUp: true });
    expect(report?.error).toBeUndefined();
    expect(s.received).toEqual([...ids.slice(0, 2), ...ids.slice(3)]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`skipped event ${ids[2]}`), expect.any(Error));
    expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ status: "ok", pending: 0 });
    expect((await audit.deliver()).sinks[0]).toEqual({ id: "skip", sent: 0, caughtUp: true });
  });

  it("keeps a dead letter for each event it passed over", async () => {
    const s = picky("skip", { onRejected: "skip" });
    const { audit } = setup(s.plugin as never);
    const ids = await logWithBad(audit);
    await audit.deliver();
    expect(await audit.deadLetters()).toEqual({
      letters: [
        {
          sink: "skip",
          eventId: ids[2],
          error: "400 Bad Request: event too large",
          skippedAt: expect.any(Date),
          resentAt: null,
        },
      ],
    });
    // The table is there only with a sink that skips.
    expect(Object.keys(opentrailSchema({ plugins: [s.plugin] }).tables)).toEqual([
      "audit_delivery",
      "audit_dead_letter",
    ]);
    expect(Object.keys(opentrailSchema({ plugins: [picky("stop").plugin] }).tables)).toEqual(["audit_delivery"]);
  });

  it("sends dead letters again once the receiver takes them", async () => {
    const s = picky("skip", { onRejected: "skip" });
    const { audit } = setup(s.plugin as never);
    const ids = await logWithBad(audit);
    await audit.deliver();
    const bad = ids[2] as string;
    // Still refused: nothing is marked as sent again.
    const refused = await audit.redeliver({ sink: "skip", events: [bad] });
    expect(refused).toMatchObject({ sent: 0, missing: [] });
    expect(isRejected(refused.error)).toBe(true);
    expect((await audit.deadLetters()).letters[0]?.resentAt).toBeNull();
    s.state.strict = false;
    const missing = generateId().id;
    expect(await audit.redeliver({ sink: "skip", events: [bad, missing] })).toEqual({ sent: 1, missing: [missing] });
    expect(s.received.at(-1)).toBe(bad);
    expect((await audit.deadLetters()).letters[0]?.resentAt).toBeInstanceOf(Date);
    await expect(audit.redeliver({ sink: "nope", events: [bad] })).rejects.toThrow(/No sink plugin with the id "nope"/);
    await expect(audit.redeliver({ sink: "skip", events: [] })).rejects.toThrow(/at least one event id/);
  });

  it("lists dead letters by sink, a page at a time", async () => {
    const a = picky("a", { onRejected: "skip" });
    const b = picky("b", { onRejected: "skip" });
    const { audit } = setup(a.plugin as never, b.plugin as never);
    const bad: string[] = [];
    for (let i = 0; i < 3; i++) bad.push(((await audit.log({ action: "bad.event" })) as AuditEvent).id);
    await audit.deliver();
    expect((await audit.deadLetters()).letters).toHaveLength(6);
    const first = await audit.deadLetters({ sink: "b", limit: 2 });
    expect(first.letters.map((l) => [l.sink, l.eventId])).toEqual([
      ["b", bad[0]],
      ["b", bad[1]],
    ]);
    const second = await audit.deadLetters({ sink: "b", limit: 2, cursor: first.nextCursor });
    expect(second).toEqual({ letters: [expect.objectContaining({ sink: "b", eventId: bad[2] })] });
    await expect(audit.deadLetters({ sink: "nope" })).rejects.toThrow(/No sink plugin/);
  });

  it("has no dead letters without a sink that skips", async () => {
    const s = picky("stop");
    const { audit } = setup(s.plugin as never);
    await logWithBad(audit);
    await audit.deliver();
    expect(await audit.deadLetters()).toEqual({ letters: [] });
  });

  it("still retries other errors, waiting at least the retryAfter the sink gives", async () => {
    let fail = true;
    const plugin = definePlugin({
      id: "limited",
      sink: {
        retry: { base: "1s", max: "1s" },
        async send() {
          if (fail) throw Object.assign(new Error("429 Too Many Requests"), { retryAfter: 60_000 });
        },
      },
    });
    const { audit, log } = setup(plugin as never);
    await log(2);
    const before = Date.now();
    const report = (await audit.deliver()).sinks[0];
    expect(report?.sent).toBe(0);
    expect((report?.retryAt?.getTime() ?? 0) - before).toBeGreaterThanOrEqual(60_000);
    fail = false;
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 2, caughtUp: true });
  });
});

describe("a broken delivery mark", () => {
  it("treats an unreadable recent list as empty and warns", async () => {
    const r = recorder();
    const { audit, database, log, logger } = setup(r.plugin);
    await log(2);
    await audit.deliver();
    const table = database.tables.get("audit_delivery") as Map<string, Record<string, unknown>>;
    table.set("recorder", { ...table.get("recorder"), recent: "{not json" });
    await expect(audit.deliver()).resolves.toBeDefined();
    await expect(audit.deliveryHealth()).resolves.toBeDefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("unreadable recent list"));
  });
});

describe("saving the mark", () => {
  it("saves at most once a second while a run sends batch after batch, and always at the end", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(60);
    const upsertRow = vi.spyOn(database, "upsertRow");
    // 60 events, 3 a batch: 20 batches in one quick run.
    const report = await audit.deliver({ maxBatches: 100 });
    expect(report.sinks[0]).toMatchObject({ sent: 60, caughtUp: true });
    const saves = upsertRow.mock.calls.filter(([table]) => table === "audit_delivery");
    expect(saves.length).toBeLessThanOrEqual(3);
    // What was saved last is where the run ended: a second run sends nothing again.
    await audit.deliver();
    expect(r.ids()).toHaveLength(60);
  });

  it("saves what was sent before a failure", async () => {
    let calls = 0;
    const flaky = recorder("flaky");
    const sink = flaky.plugin.sink as OpentrailSink;
    const send = sink.send.bind(sink);
    sink.send = async (events, info) => {
      if (++calls === 3) throw new Error("receiver is down");
      return send(events, info);
    };
    const { audit, log } = setup(flaky.plugin);
    await log(12);
    expect((await audit.deliver({ maxBatches: 100 })).sinks[0]).toMatchObject({ sent: 6 });
    await audit.deliver({ force: true });
    expect(new Set(flaky.ids()).size).toBe(12);
    expect(flaky.ids()).toHaveLength(12);
  });
});

describe("several processes", () => {
  /** Two instances on one database, as two servers would be. Their sinks have one id and one receiver. */
  function twoProcesses(options: { send?: () => Promise<unknown>; lease?: string } = {}) {
    const database = memoryAdapter();
    const received: string[] = [];
    const make = () => {
      const logger = { warn: vi.fn() };
      const updateRow = database.updateRow?.bind(database) as NonNullable<typeof database.updateRow>;
      // A frozen process, or one cut off from the database: it renews nothing.
      const state = { frozen: false };
      const own = {
        ...database,
        updateRow: async (...args: Parameters<typeof updateRow>) => {
          if (state.frozen) throw new Error("no connection");
          return updateRow(...args);
        },
      };
      const plugin = definePlugin({
        id: "recorder",
        sink: {
          batchSize: 3,
          retry: { base: 0, max: 0 },
          async send(events) {
            await options.send?.();
            received.push(...events.map((e) => e.id));
          },
        },
      });
      const delivery = options.lease ? { window: "30s", lease: options.lease } : { window: "30s" };
      return {
        audit: opentrail({ database: own, plugins: [plugin], logger, delivery: delivery as never }),
        logger,
        state,
      };
    };
    const a = make();
    const b = make();
    const log = (n: number) =>
      Promise.all(
        Array.from({ length: n }, (_, i) =>
          a.audit.log({ action: "invoice.updated", target: { type: "invoice", id: `inv_${i}` } }),
        ),
      );
    return { database, received, a, b, log };
  }

  /** A send that waits, the first time only, until `release()`. */
  function stuckOnce() {
    let release = () => {};
    const stuck = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const send = async () => {
      if (!first) return;
      first = false;
      await stuck;
    };
    return { send, release: () => release() };
  }

  it("sends each event once when two processes deliver at the same time", async () => {
    const { a, b, received, log } = twoProcesses({ send: () => sleep(10) });
    await log(9);
    const reports = (await Promise.all([a.audit.deliver(), b.audit.deliver()])).map((r) => r.sinks[0]);
    expect(received).toHaveLength(9);
    expect(new Set(received).size).toBe(9);
    expect(reports.filter((r) => r?.busy)).toEqual([{ id: "recorder", sent: 0, caughtUp: false, busy: true }]);
    expect(reports.find((r) => !r?.busy)).toMatchObject({ sent: 9, caughtUp: true });
  });

  it("hands the sink back after each run, so the next run can be in any process", async () => {
    const { a, b, received, log } = twoProcesses();
    await log(3);
    expect((await a.audit.deliver()).sinks[0]).toMatchObject({ sent: 3, caughtUp: true });
    await log(2);
    expect((await b.audit.deliver()).sinks[0]).toMatchObject({ sent: 2, caughtUp: true });
    expect(new Set(received).size).toBe(5);
    expect(received).toHaveLength(5);
  });

  it("keeps the sink while a long run goes on, so no other process takes it", async () => {
    const { a, b, received, log } = twoProcesses({ lease: "150ms", send: () => sleep(30) });
    await log(24);
    // Eight batches of 3, at least 30ms each: the run outlasts the first lease.
    const running = a.audit.deliver();
    await sleep(190);
    expect((await b.audit.deliver()).sinks[0]).toMatchObject({ sent: 0, busy: true });
    expect((await running).sinks[0]).toMatchObject({ sent: 24, caughtUp: true });
    expect(received).toHaveLength(24);
  });

  it("keeps the sink while one send takes longer than the lease", async () => {
    const { a, b, received, log } = twoProcesses({ lease: "100ms", send: () => sleep(350) });
    await log(3);
    const running = a.audit.deliver();
    await sleep(250);
    // Taking over here would send the same batch, run past the lease as well, and so on forever.
    expect((await b.audit.deliver()).sinks[0]).toMatchObject({ sent: 0, busy: true });
    expect((await running).sinks[0]).toMatchObject({ sent: 3, caughtUp: true });
    expect(received).toHaveLength(3);
    expect(a.logger.warn).not.toHaveBeenCalled();
  });

  it("takes over from a process that stopped answering, which then stops without saving", async () => {
    const stuck = stuckOnce();
    const { a, b, received, log } = twoProcesses({ lease: "100ms", send: stuck.send });
    await log(6);
    const running = a.audit.deliver();
    await sleep(20);
    expect((await b.audit.deliver()).sinks[0]).toMatchObject({ sent: 0, busy: true });
    // A freezes in the middle of a send, so its lease runs out.
    a.state.frozen = true;
    await sleep(120);
    expect((await b.audit.deliver()).sinks[0]).toMatchObject({ sent: 6, caughtUp: true });
    a.state.frozen = false;
    stuck.release();
    // A's batch went out late, a second time. A sees it lost the sink and stops.
    expect((await running).sinks[0]).toMatchObject({ sent: 3, busy: true });
    expect(a.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/another process took over/));
    expect(received).toHaveLength(9);
    // A didn't save its older mark over B's: nothing goes out again.
    expect((await b.audit.deliver()).sinks[0]).toMatchObject({ sent: 0, caughtUp: true });
  });

  it("doesn't count a sink another process is sending as behind", async () => {
    const stuck = stuckOnce();
    const { a, b, log } = twoProcesses({ send: stuck.send });
    await log(3);
    const running = b.audit.deliver();
    await sleep(10);
    const reports: DeliveryReport[] = [];
    const worker = a.audit.startDelivery({ every: "1h", onReport: (r) => void reports.push(r) });
    await sleep(30);
    await worker.stop();
    stuck.release();
    await running;
    expect(reports.map((r) => r.sinks[0])).toEqual([{ id: "recorder", sent: 0, caughtUp: false, busy: true }]);
  });

  it("warns once when the adapter can't keep other processes off a sink", async () => {
    const r = recorder();
    const database = memoryAdapter();
    delete (database as { updateRow?: unknown }).updateRow;
    const logger = { warn: vi.fn() };
    const audit = opentrail({ database, plugins: [r.plugin], logger });
    await audit.log({ action: "invoice.updated" });
    await audit.deliver();
    await audit.deliver();
    const warnings = logger.warn.mock.calls.filter(([m]) => /updateRow/.test(String(m)));
    expect(warnings).toHaveLength(1);
    expect(r.ids()).toHaveLength(1);
  });

  it("updateRow changes a row only while a field still holds the value", async () => {
    const { audit } = setup(recorder().plugin);
    await checkUpdateRow(audit.options.database, "audit_delivery");
  });

  it("keeps JSON values as they went in, strings that look like JSON too", async () => {
    const { audit } = setup(recorder().plugin);
    await checkJsonValues(audit.options.database, "audit_delivery");
  });

  it("sets an optional JSON field of a plugin table back to null", async () => {
    const audit = opentrail({ database: memoryAdapter(), plugins: [notesPlugin("audit_note")] });
    await checkJsonNull(audit.options.database, "audit_note");
  });

  it("keeps one row per sink in the mark table, which says who is sending", async () => {
    const { a, b, database, log } = twoProcesses();
    await log(2);
    await a.audit.deliver();
    await b.audit.deliver();
    const rows = await database.readRows?.("audit_delivery", { limit: 10 });
    expect(rows?.map((r) => r.sinkId)).toEqual(["recorder"]);
    // Handed back after the run: no process has it.
    expect(rows?.[0]).toMatchObject({ leaseUntil: null, attempts: 0 });
    expect(rows?.[0]?.leaseToken).toEqual(expect.any(String));
  });
});

describe("several sinks", () => {
  it("runs them side by side, so a slow one doesn't hold up the rest", async () => {
    const order: string[] = [];
    let fastSent = () => {};
    const fastCalled = new Promise<void>((resolve) => {
      fastSent = resolve;
    });
    const slow = definePlugin({
      id: "slow",
      sink: {
        async send() {
          order.push("slow started");
          // Sent one after the other, the fast sink would only start after this gives up.
          await Promise.race([fastCalled, new Promise((resolve) => setTimeout(resolve, 500))]);
          order.push("slow done");
        },
      },
    });
    const fast = definePlugin({
      id: "fast",
      sink: {
        async send() {
          order.push("fast sent");
          fastSent();
        },
      },
    });
    const { audit, log } = setup(slow as never, fast as never);
    await log(2);
    const report = await audit.deliver();
    expect(order).toEqual(["slow started", "fast sent", "slow done"]);
    expect(report.sinks.map((s) => [s.id, s.sent])).toEqual([
      ["slow", 2],
      ["fast", 2],
    ]);
  });

  it("keeps sending to the others while one hangs, in a worker and in calls for them", async () => {
    let release = () => {};
    const hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hung = definePlugin({ id: "hung", sink: { send: () => hang } });
    const healthy = recorder("healthy");
    const { audit, log } = setup(hung as never, healthy.plugin);
    await log(1);
    const worker = audit.startDelivery({ every: 10 });
    await vi.waitFor(() => expect(healthy.ids()).toHaveLength(1));
    await log(2);
    await vi.waitFor(() => expect(healthy.ids()).toHaveLength(3));
    await log(1);
    expect((await audit.deliver({ sinks: ["healthy"] })).sinks[0]).toMatchObject({ caughtUp: true });
    expect(healthy.ids()).toHaveLength(4);
    release();
    await worker.stop();
  });

  it("gives up on a send after the sink's timeout, aborts it, and sends the batch again", async () => {
    const signals: AbortSignal[] = [];
    const slow = definePlugin({
      id: "slow",
      sink: {
        timeout: "50ms",
        retry: { base: 0, max: 0 },
        send: async (_events, { signal }) => {
          signals.push(signal);
          if (signals.length === 1) await new Promise(() => {});
        },
      },
    });
    const { audit, log } = setup(slow as never);
    await log(1);
    const [first] = (await audit.deliver()).sinks;
    expect(first).toMatchObject({ sent: 0, caughtUp: false });
    expect(String(first?.error)).toMatch(/didn't finish within 50ms/);
    expect(signals[0]?.aborted).toBe(true);
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
    expect(signals[1]?.aborted).toBe(false);
    // So does sending again by hand.
    signals.length = 0;
    const again = await audit.redeliver({ sink: "slow", events: [(await audit.query()).events[0]?.id as string] });
    expect(again).toMatchObject({ sent: 0 });
    expect(String(again.error)).toMatch(/didn't finish within 50ms/);
  });

  it("refuses a wrong timeout when opentrail() starts", () => {
    const bad = definePlugin({ id: "bad", sink: { timeout: "soon" as never, async send() {} } });
    expect(() => setup(bad as never)).toThrow(/Sink "bad" timeout/);
  });

  it("finishes the other sinks when one can't read its mark, then throws", async () => {
    const r = recorder("fine");
    const broken = recorder("broken");
    const { audit, database, log } = setup(broken.plugin, r.plugin);
    await log(2);
    const getRow = database.getRow?.bind(database);
    database.getRow = async (table, key, opts) => {
      if (key === "broken") throw new Error("the database is down for this row");
      return (await getRow?.(table, key, opts)) ?? null;
    };
    await expect(audit.deliver()).rejects.toThrow(/down for this row/);
    expect(r.ids()).toHaveLength(2);
  });
});

describe("audit.startDelivery()", () => {
  it("delivers on a timer until stopped", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    await log(2);
    const worker = audit.startDelivery({ every: 10 });
    await vi.waitFor(() => expect(r.ids()).toHaveLength(2));
    await log(1);
    await vi.waitFor(() => expect(r.ids()).toHaveLength(3));
    await worker.stop();
    await log(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(r.ids()).toHaveLength(3);
  });

  it("stops after the batch in flight, keeping what was sent", async () => {
    let sends = 0;
    const slow = definePlugin({
      id: "slow",
      sink: {
        batchSize: 1,
        send: async () => {
          sends++;
          await new Promise((resolve) => setTimeout(resolve, 30));
        },
      },
    });
    const { audit, log } = setup(slow as never);
    await log(20);
    const worker = audit.startDelivery({ every: "1h" });
    await vi.waitFor(() => expect(sends).toBe(2));
    await worker.stop();
    expect(sends).toBe(2);
    // The next run goes on from there: nothing twice, nothing left out.
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 18, caughtUp: true });
  });

  it("runs again at once while a sink is behind, and waits once it caught up", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    await log(30);
    const runs: DeliveryReport[] = [];
    // 3 events a batch and 2 batches a run: 30 events take five runs, back to back.
    const worker = audit.startDelivery({ every: "1h", maxBatches: 2, onReport: (report) => void runs.push(report) });
    await vi.waitFor(() => expect(r.ids()).toHaveLength(30));
    await vi.waitFor(() => expect(runs.at(-1)?.sinks[0]?.caughtUp).toBe(true));
    const settled = runs.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runs).toHaveLength(settled);
    await worker.stop();
  });

  it("waits between runs while a sink fails, instead of trying it again and again", async () => {
    const r = recorder("down", { retry: { base: 0, max: 0 } });
    r.state.fail = true;
    const { audit, log } = setup(r.plugin);
    await log(5);
    const runs: DeliveryReport[] = [];
    const worker = audit.startDelivery({ every: "1h", onReport: (report) => void runs.push(report) });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runs).toHaveLength(1);
    await worker.stop();
  });

  it("stops when its signal is aborted", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    const controller = new AbortController();
    audit.startDelivery({ every: 10, signal: controller.signal });
    await log(1);
    await vi.waitFor(() => expect(r.ids()).toHaveLength(1));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await log(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(r.ids()).toHaveLength(1);
  });
});

describe("plugin columns and tables", () => {
  const region = definePlugin({
    id: "region",
    schema: { region: { type: "string", required: true, index: true }, score: { type: "number" } },
    hooks: { before: (event) => ({ ...event, fields: { ...event.fields, region: "eu-west" } }) },
  });

  it("stores and reads back plugin columns", async () => {
    const audit = opentrail({ database: memoryAdapter(), plugins: [region] });
    const logged = await audit.log({ action: "invoice.updated", fields: { score: 3 } });
    expect(logged?.fields).toEqual({ region: "eu-west", score: 3 });
    expect((await audit.get(logged?.id as string))?.fields).toEqual({ region: "eu-west", score: 3 });
    expect((await audit.query()).events[0]?.fields).toEqual({ region: "eu-west", score: 3 });
  });

  it("checks plugin column values", async () => {
    const audit = opentrail({ database: memoryAdapter(), plugins: [region], onError: "throw" });
    await expect(audit.log({ action: "invoice.updated", fields: { nope: 1 } })).rejects.toThrow(/Unknown field/);
    await expect(audit.log({ action: "invoice.updated", fields: { score: "high" } })).rejects.toThrow(
      /must be a number/,
    );
    const noRegion = opentrail({
      database: memoryAdapter(),
      plugins: [{ ...region, hooks: {} }],
      onError: "throw",
    });
    await expect(noRegion.log({ action: "invoice.updated" })).rejects.toThrow(/"region" is required/);
  });

  it("collects plugin columns and tables, plus the delivery table for sinks", () => {
    const schema = opentrailSchema({
      plugins: [
        region,
        {
          id: "checkpoints",
          tables: { audit_checkpoint: { primaryKey: "id", fields: { id: { type: "string", required: true } } } },
        },
        recorder().plugin,
      ],
      delivery: { tableName: "outbox_mark" },
    });
    expect(Object.keys(schema.fields)).toEqual(["region", "score"]);
    expect(Object.keys(schema.tables)).toEqual(["audit_checkpoint", "outbox_mark"]);
    expect(schema.tables.outbox_mark).toEqual(deliveryTable());
    expect(opentrailSchema({ plugins: [region] }).tables).toEqual({});
  });

  it("refuses clashing or badly named columns and tables", () => {
    const bad = (plugins: never[]) => () => opentrailSchema({ plugins });
    expect(bad([{ id: "x", schema: { action: { type: "string" } } }] as never[])).toThrow(/already an event field/);
    expect(bad([{ id: "x", schema: { Region: { type: "string" } } }] as never[])).toThrow(/camelCase/);
    expect(bad([{ id: "x", schema: { region: { type: "uuid" } } }] as never[])).toThrow(/needs a type/);
    expect(bad([region, { ...region, id: "region2" }] as never[])).toThrow(/already adds the field/);
    const table = { primaryKey: "id", fields: { id: { type: "string" } } };
    expect(bad([{ id: "x", tables: { "a-b": table } }] as never[])).toThrow(/invalid table name/);
    expect(bad([{ id: "x", tables: { t: { primaryKey: "nope", fields: {} } } }] as never[])).toThrow(/primaryKey/);
    expect(bad([{ id: "x", tables: { audit_delivery: table } }, recorder().plugin] as never[])).toThrow(
      /both add a table named "audit_delivery"/,
    );
  });

  it("makes the lowest id for a millisecond", () => {
    const ms = Date.now() + 10_000;
    const low = minIdAt(ms);
    expect(low < generateId(ms).id).toBe(true);
    expect(low > idAt(ms - 1)).toBe(true);
    expect(low <= idAt(ms)).toBe(true);
  });
});
