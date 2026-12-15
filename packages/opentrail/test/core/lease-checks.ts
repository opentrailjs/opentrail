import { expect } from "vitest";
import { type DeliveryReport, definePlugin, type OpentrailAdapter, type OpentrailPlugin } from "../../src/index";

/** What the checks use of an instance, whatever its plugins. */
interface Instance {
  log(event: { action: string; target: { type: string; id: string } }): Promise<unknown>;
  deliver(): Promise<DeliveryReport>;
}

/**
 * `updateRow` on a delivery mark table, the way delivery's lease uses it:
 * the row changes only while `leaseToken` still holds the value given, or
 * is empty when that value is `null`.
 */
export async function checkUpdateRow(adapter: OpentrailAdapter, table: string): Promise<void> {
  const update = adapter.updateRow?.bind(adapter);
  expect(update).toBeTypeOf("function");
  const at = new Date("2026-12-15T10:00:00.123Z");
  await adapter.upsertRow?.(table, {
    sinkId: "s",
    position: null,
    recent: [],
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    updatedAt: at,
    leaseToken: null,
    leaseUntil: null,
  });
  const where = (equals: string | null) => ({ where: { field: "leaseToken", equals } });
  // An empty field matches null, and only null.
  expect(await update?.(table, "s", { leaseToken: "one" }, where("one"))).toBe(false);
  expect(await update?.(table, "s", { leaseToken: "one", leaseUntil: at }, where(null))).toBe(true);
  expect(await update?.(table, "s", { leaseToken: "two" }, where(null))).toBe(false);
  expect(await update?.(table, "s", { leaseToken: "two", position: "p", recent: ["a"] }, where("one"))).toBe(true);
  // Another process got there first: the value it expected is gone.
  expect(await update?.(table, "s", { leaseToken: "three" }, where("one"))).toBe(false);
  expect(await update?.(table, "missing", { leaseToken: "three" }, where("two"))).toBe(false);
  expect(await adapter.getRow?.(table, "s")).toMatchObject({
    leaseToken: "two",
    leaseUntil: at,
    position: "p",
    recent: ["a"],
    attempts: 0,
  });
  // Writing values the row already has still counts, and a date can be cleared.
  expect(await update?.(table, "s", { leaseToken: "two", leaseUntil: null }, where("two"))).toBe(true);
  expect(await adapter.getRow?.(table, "s")).toMatchObject({ leaseToken: "two", leaseUntil: null });
}

/**
 * Two instances on one database, as two servers would be, delivering at the
 * same time. The one that gets the sink waits in `send` until the other's
 * call has ended, so the other always finds the sink busy.
 */
export async function checkOneSender(
  make: (sink: OpentrailPlugin) => Instance,
  events: number,
  sinkId = "webhook-test",
): Promise<void> {
  const received: string[] = [];
  let oneDone = () => {};
  const done = new Promise<void>((resolve) => {
    oneDone = resolve;
  });
  const sink = () =>
    definePlugin({
      id: sinkId,
      sink: {
        batchSize: 4,
        async send(batch) {
          await done;
          received.push(...batch.map((e) => e.id));
        },
      },
    });
  const a = make(sink());
  const b = make(sink());
  for (let i = 0; i < events; i++) {
    await a.log({ action: "invoice.updated", target: { type: "invoice", id: `${i}` } });
  }
  const reports = (await Promise.all([a, b].map((x) => x.deliver().finally(oneDone)))).map((r) => r.sinks[0]);
  expect(reports.filter((r) => r?.busy)).toEqual([{ id: sinkId, sent: 0, caughtUp: false, busy: true }]);
  expect(reports.find((r) => !r?.busy)).toMatchObject({ sent: events, caughtUp: true });
  expect(received).toHaveLength(events);
  expect(new Set(received).size).toBe(events);
  // The sink was handed back: the other instance runs it next, with nothing left to send.
  expect((await b.deliver()).sinks[0]).toMatchObject({ sent: 0, caughtUp: true });
}
