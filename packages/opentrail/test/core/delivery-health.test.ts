import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import type { DeliveryReport } from "../../src/delivery";
import { OpentrailError } from "../../src/errors";
import { minIdAt } from "../../src/id";
import {
  type BatchCallback,
  type BatchResultLike,
  deliveryMetrics,
  type MeterLike,
  type ObservableLike,
} from "../../src/metrics";
import { opentrail } from "../../src/opentrail";
import { definePlugin, type OpentrailSink } from "../../src/plugin";
import type { StoredEvent } from "../../src/types";

/** An event id made at `ms`. */
function idAt(ms: number): string {
  return `${minIdAt(ms).slice(0, -12)}${Math.floor(Math.random() * 2 ** 40)
    .toString(16)
    .padStart(12, "0")}`;
}

function recorder(id = "recorder", options: Partial<OpentrailSink> = {}) {
  const sent: string[] = [];
  const state = { fail: false };
  const plugin = definePlugin({
    id,
    sink: {
      batchSize: 3,
      retry: { base: "1m", max: "1m" },
      ...options,
      async send(events) {
        if (state.fail) throw new Error("receiver is down");
        for (const e of events) sent.push(e.id);
      },
    },
  });
  return { plugin, state, sent };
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
  /** Stores events made `ago` milliseconds back, as if they had waited that long. */
  const logOld = async (n: number, ago: number) => {
    await log(1);
    const template = database.events[database.events.length - 1] as StoredEvent;
    const at = Date.now() - ago;
    await database.insert(
      Array.from({ length: n }, (_, i) => ({ ...template, id: idAt(at + i), occurredAt: new Date(at + i) })),
    );
  };
  return { audit, database, logger, log, logOld };
}

describe("audit.deliveryHealth() with maxWait", () => {
  it("gives a sink that holds small batches its maxWait before it counts as behind", async () => {
    const held = recorder("held", { maxWait: "10m" });
    const plain = recorder("plain");
    const { audit, logOld } = setup(held.plugin, plain.plugin);
    await logOld(1, 5 * 60_000);
    const health = await audit.deliveryHealth({ behindAfter: "1m" });
    expect(health.sinks.map((s) => [s.id, s.status])).toEqual([
      ["held", "ok"],
      ["plain", "behind"],
    ]);
  });
});

describe("audit.deliveryHealth()", () => {
  it("is ok with no sinks", async () => {
    const { audit } = setup();
    const health = await audit.deliveryHealth();
    expect(health).toMatchObject({ ok: true, sinks: [] });
    expect(health.checkedAt).toBeInstanceOf(Date);
  });

  it("counts what a new sink will send, without setting it up", async () => {
    const r = recorder();
    const { audit, database, logOld } = setup(r.plugin);
    await logOld(4, 10 * 60_000);
    const health = await audit.deliveryHealth();
    expect(health.ok).toBe(false);
    expect(health.sinks[0]).toMatchObject({
      id: "recorder",
      status: "behind",
      started: false,
      pending: 5,
      morePending: false,
      failures: 0,
    });
    expect(health.sinks[0]?.lag).toBeGreaterThanOrEqual(10 * 60_000);
    expect(health.sinks[0]?.oldestPendingAt).toBeInstanceOf(Date);
    // Reading changes nothing.
    expect(database.tables.get("audit_delivery")?.size ?? 0).toBe(0);
  });

  it("shows nothing waiting for a new sink that starts from now", async () => {
    const r = recorder("fresh", { startFrom: "now" });
    const { audit, log } = setup(r.plugin);
    await log(3);
    expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({
      status: "ok",
      started: false,
      pending: 0,
      lag: 0,
    });
  });

  it("is ok and caught up after delivery, then counts new events", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    await log(4);
    await audit.deliver();
    const caughtUp = (await audit.deliveryHealth()).sinks[0];
    expect(caughtUp).toMatchObject({ status: "ok", started: true, pending: 0, lag: 0, failures: 0 });
    expect(caughtUp?.sentUntil).toBeInstanceOf(Date);
    expect(caughtUp?.oldestPendingAt).toBeUndefined();
    expect(caughtUp?.updatedAt).toBeInstanceOf(Date);

    await log(2);
    const waiting = (await audit.deliveryHealth()).sinks[0];
    expect(waiting).toMatchObject({ status: "ok", pending: 2 });
    expect(waiting?.lag).toBeLessThan(60_000);
  });

  it("keeps a receiver's error as text every database can store", async () => {
    const sink = definePlugin({
      id: "odd",
      sink: {
        batchSize: 1,
        retry: { base: "1m", max: "1m" },
        async send() {
          throw new Error(`bad byte \u0000 and ${"😀".slice(0, 1)}`);
        },
      },
    });
    const { audit, log } = setup(sink);
    await log(1);
    await audit.deliver();
    const health = (await audit.deliveryHealth()).sinks[0];
    expect(health?.lastError).toBe("bad byte \uFFFD and \uFFFD");
  });

  it("reports a failing sink with its error and next try", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    await log(1);
    await audit.deliver();
    r.state.fail = true;
    await log(2);
    await audit.deliver();
    await audit.deliver({ force: true });
    const health = await audit.deliveryHealth();
    expect(health.ok).toBe(false);
    expect(health.sinks[0]).toMatchObject({
      status: "failing",
      pending: 2,
      failures: 2,
      lastError: "receiver is down",
    });
    expect(health.sinks[0]?.retryAt).toBeInstanceOf(Date);

    r.state.fail = false;
    await audit.deliver({ force: true });
    const back = (await audit.deliveryHealth()).sinks[0];
    expect(back).toMatchObject({ status: "ok", pending: 0, failures: 0 });
    expect(back?.lastError).toBeUndefined();
    expect(back?.retryAt).toBeUndefined();
  });

  it("uses behindAfter, and stops counting at maxPending", async () => {
    const r = recorder();
    const { audit, logOld } = setup(r.plugin);
    await logOld(30, 2 * 60_000);
    expect((await audit.deliveryHealth()).sinks[0]?.status).toBe("behind");
    expect((await audit.deliveryHealth({ behindAfter: "1h" })).sinks[0]?.status).toBe("ok");
    const capped = (await audit.deliveryHealth({ maxPending: 10 })).sinks[0];
    expect(capped).toMatchObject({ pending: 10, morePending: true });
    expect(capped?.lag).toBeGreaterThanOrEqual(2 * 60_000);
  });

  it("counts events past one page of reads", async () => {
    const r = recorder();
    const { audit, logOld } = setup(r.plugin);
    await logOld(1200, 5_000);
    expect((await audit.deliveryHealth({ maxPending: 5000 })).sinks[0]).toMatchObject({
      pending: 1201,
      morePending: false,
    });
  });

  it("counts an event that committed late inside the window, like deliver() does", async () => {
    const r = recorder();
    const { audit, database, log } = setup(r.plugin);
    await log(3);
    await audit.deliver();
    const template = database.events[0] as StoredEvent;
    const late = idAt(Date.now() - 5_000);
    await database.insert([{ ...template, id: late }]);
    expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ pending: 1 });
    await audit.deliver();
    expect(r.sent).toContain(late);
    expect((await audit.deliveryHealth()).sinks[0]).toMatchObject({ pending: 0 });
  });

  it("keeps sinks apart and picks sinks by id", async () => {
    const good = recorder("good");
    const bad = recorder("bad");
    const { audit, log } = setup(good.plugin, bad.plugin);
    bad.state.fail = true;
    await log(2);
    await audit.deliver();
    const health = await audit.deliveryHealth();
    expect(health.sinks.map((s) => [s.id, s.status])).toEqual([
      ["good", "ok"],
      ["bad", "failing"],
    ]);
    const one = await audit.deliveryHealth({ sinks: ["good"] });
    expect(one).toMatchObject({ ok: true, sinks: [{ id: "good" }] });
    await expect(audit.deliveryHealth({ sinks: ["nope"] })).rejects.toBeInstanceOf(OpentrailError);
    await expect(audit.deliveryHealth({ behindAfter: "soon" as never })).rejects.toBeInstanceOf(OpentrailError);
  });
});

describe("startDelivery onReport", () => {
  it("gets each run's report, and its errors are logged", async () => {
    const r = recorder();
    const { audit, log, logger } = setup(r.plugin);
    await log(2);
    const reports: DeliveryReport[] = [];
    const worker = audit.startDelivery({
      every: 10,
      onReport(report) {
        reports.push(report);
        if (reports.length === 2) throw new Error("metrics down");
      },
    });
    await vi.waitFor(() => expect(reports.length).toBeGreaterThanOrEqual(3));
    await worker.stop();
    expect(reports[0]?.sinks[0]).toMatchObject({ id: "recorder", sent: 2 });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("onReport failed"), expect.any(Error));
  });

  it("marks a sink skipped before its next try as waiting", async () => {
    const r = recorder();
    const { audit, log } = setup(r.plugin);
    r.state.fail = true;
    await log(1);
    expect((await audit.deliver()).sinks[0]?.waiting).toBeUndefined();
    expect((await audit.deliver()).sinks[0]).toMatchObject({ waiting: true, sent: 0 });
  });
});

/** A stand-in for an OpenTelemetry Meter that keeps what it is given. */
function fakeMeter() {
  const counters = new Map<string, { value: number; attributes?: Record<string, string> }[]>();
  const gauges = new Map<ObservableLike, string>();
  const callbacks: BatchCallback[] = [];
  const meter: MeterLike = {
    createCounter(name) {
      counters.set(name, []);
      return { add: (value, attributes) => counters.get(name)?.push({ value, attributes }) };
    },
    createObservableGauge(name) {
      const g = { name };
      gauges.set(g, name);
      return g;
    },
    addBatchObservableCallback(cb) {
      callbacks.push(cb);
    },
    removeBatchObservableCallback(cb) {
      callbacks.splice(callbacks.indexOf(cb), 1);
    },
  };
  async function collect() {
    const seen: Record<string, Record<string, number>> = {};
    const result: BatchResultLike = {
      observe(o, value, attributes) {
        const name = gauges.get(o) as string;
        seen[name] ??= {};
        (seen[name] as Record<string, number>)[attributes?.sink ?? ""] = value;
      },
    };
    for (const cb of callbacks) await cb(result);
    return seen;
  }
  return { meter, counters, callbacks, collect };
}

describe("opentrail/metrics", () => {
  it("observes lag, waiting events and failures per sink, and counts sends and failed tries", async () => {
    const good = recorder("good");
    const bad = recorder("bad");
    const { audit, log, logOld } = setup(good.plugin, bad.plugin);
    const m = fakeMeter();
    const metrics = deliveryMetrics(audit, { meter: m.meter });

    await logOld(2, 90_000);
    const before = await m.collect();
    expect(before["opentrail.delivery.pending"]).toEqual({ good: 3, bad: 3 });
    expect(before["opentrail.delivery.lag"]?.good).toBeGreaterThanOrEqual(90);
    expect(before["opentrail.delivery.failures"]).toEqual({ good: 0, bad: 0 });

    bad.state.fail = true;
    metrics.record(await audit.deliver());
    metrics.record(await audit.deliver()); // bad is waiting for its next try: no new failed try
    await log(1);
    metrics.record(await audit.deliver());

    const after = await m.collect();
    expect(after["opentrail.delivery.pending"]).toEqual({ good: 0, bad: 4 });
    expect(after["opentrail.delivery.lag"]?.good).toBe(0);
    expect(after["opentrail.delivery.failures"]).toEqual({ good: 0, bad: 1 });
    expect(m.counters.get("opentrail.delivery.sent")).toEqual([
      { value: 3, attributes: { sink: "good" } },
      { value: 1, attributes: { sink: "good" } },
    ]);
    expect(m.counters.get("opentrail.delivery.errors")).toEqual([{ value: 1, attributes: { sink: "bad" } }]);

    metrics.stop();
    expect(m.callbacks).toHaveLength(0);
  });

  it("counts the events a sink passed over", () => {
    const m = fakeMeter();
    const metrics = deliveryMetrics(
      { deliveryHealth: async () => ({ ok: true, checkedAt: new Date(), sinks: [] }) },
      {
        meter: m.meter,
      },
    );
    metrics.record({ sinks: [{ id: "siem", sent: 4, skipped: 2, caughtUp: true }] });
    metrics.record({ sinks: [{ id: "siem", sent: 1, caughtUp: true }] });
    expect(m.counters.get("opentrail.delivery.skipped")).toEqual([{ value: 2, attributes: { sink: "siem" } }]);
  });

  it("takes a prefix and health options", async () => {
    const r = recorder();
    const { audit, logOld } = setup(r.plugin);
    await logOld(20, 1_000);
    const m = fakeMeter();
    deliveryMetrics(audit, { meter: m.meter, prefix: "audit", maxPending: 5 });
    expect((await m.collect())["audit.pending"]).toEqual({ recorder: 5 });
  });
});
