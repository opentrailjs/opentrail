import { describe, expect, it, vi } from "vitest";
import { createAdapter } from "../../src/adapter";
import { memoryAdapter } from "../../src/adapters/memory";
import { createHandler } from "../../src/handler";
import { opentrail } from "../../src/opentrail";
import type { OpentrailPlugin } from "../../src/plugin";
import type { StoredEvent } from "../../src/types";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const quiet = () => ({ warn: vi.fn() });

describe("trace id", () => {
  it("is stored in its own column and comes back on the context", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db });
    const event = await audit.withContext({ traceId: TRACE, requestId: "req_1" }, () =>
      audit.log({ action: "invoice.updated" }),
    );
    expect(event?.context).toEqual({ traceId: TRACE, requestId: "req_1" });
    const [row] = db.events;
    expect(row?.traceId).toBe(TRACE);
    expect(row?.context).toEqual({ requestId: "req_1" });
    expect(await audit.get(event?.id as string)).toEqual(event);
  });

  it("keeps the context empty when the trace id is all there is", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db });
    const event = await audit.log({ action: "invoice.updated", context: { traceId: TRACE } });
    expect(db.events[0]?.context).toBeNull();
    expect((await audit.get(event?.id as string))?.context).toEqual({ traceId: TRACE });
  });

  it("audit.query({ traceId }) returns one trace, newest first", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const api = await audit.withContext({ traceId: TRACE }, () => audit.log({ action: "invoice.updated" }));
    await audit.withContext({ traceId: "0af7651916cd43dd8448eb211c80319c" }, () =>
      audit.log({ action: "invoice.updated" }),
    );
    await audit.log({ action: "user.signed_in" });
    const job = await audit.withContext({ traceId: TRACE }, () => audit.log({ action: "invoice.charged" }));
    const { events } = await audit.query({ traceId: TRACE });
    expect(events.map((e) => e.id)).toEqual([job?.id, api?.id]);
  });

  it("follows a job through a queue into the same trace", async () => {
    const audit = opentrail({ database: memoryAdapter(), secret: "x".repeat(32) });
    const headers = await audit.withContext({ traceId: TRACE, actor: { type: "user", id: "u1" } }, async () => {
      await audit.log({ action: "invoice.paid" });
      return audit.contextHeaders();
    });
    await audit.withHeaders(headers, () => audit.log({ action: "invoice.charged" }));
    const { events } = await audit.query({ traceId: TRACE });
    expect(events.map((e) => e.action)).toEqual(["invoice.charged", "invoice.paid"]);
  });

  it("rejects a bad trace id", async () => {
    const audit = opentrail({ database: memoryAdapter(), onError: "throw" });
    await expect(audit.log({ action: "invoice.updated", context: { traceId: "" } })).rejects.toThrow(/traceId/);
    await expect(audit.log({ action: "invoice.updated", context: { traceId: "x".repeat(256) } })).rejects.toThrow(
      /traceId/,
    );
    await expect(audit.query({ traceId: "" })).rejects.toThrow(/traceId/);
  });

  it("the handler reads ?traceId= and keeps the authorize scope", async () => {
    const audit = opentrail({ database: memoryAdapter(), authorize: () => ({ organizationId: "org_1" }) });
    const mine = await audit.withContext({ traceId: TRACE, organizationId: "org_1" }, () =>
      audit.log({ action: "invoice.updated" }),
    );
    await audit.withContext({ traceId: TRACE, organizationId: "org_2" }, () =>
      audit.log({ action: "invoice.updated" }),
    );
    await audit.withContext({ organizationId: "org_1" }, () => audit.log({ action: "invoice.updated" }));
    const res = await audit.handler(new Request(`http://x/api/audit/feed?traceId=${TRACE}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: { id: string }[] };
    expect(body.events.map((e) => e.id)).toEqual([mine?.id]);
  });

  it("passes traceId to authorize", async () => {
    const authorize = vi.fn(() => ({ all: true }));
    const handler = createHandler({
      basePath: "/api/audit",
      authorize,
      actions: undefined,
      plugins: [],
      pluginCtx: {} as never,
      logger: quiet(),
      query: async () => ({ events: [] }),
      get: async () => null,
    });
    await handler(new Request(`http://x/api/audit/feed?traceId=${TRACE}`));
    expect(authorize).toHaveBeenCalledWith(expect.any(Request), expect.objectContaining({ traceId: TRACE }));
  });
});

describe("idempotency key", () => {
  it("logs a repeated job once and returns the first event", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db });
    const first = await audit.log({ action: "invoice.charged", idempotencyKey: "job_1:charged" });
    const again = await audit.log({
      action: "invoice.charged",
      idempotencyKey: "job_1:charged",
      metadata: { attempt: 2 },
    });
    expect(first?.idempotencyKey).toBe("job_1:charged");
    expect(again).toEqual(first);
    expect(db.events).toHaveLength(1);
  });

  it("logMany keeps the first of a repeated key and returns it in place", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db });
    const stored = await audit.log({ action: "invoice.charged", idempotencyKey: "a" });
    const events = await audit.logMany([
      { action: "invoice.charged", idempotencyKey: "a" },
      { action: "invoice.sent", idempotencyKey: "b" },
      { action: "invoice.sent", idempotencyKey: "b" },
      { action: "invoice.viewed" },
    ]);
    expect(events.map((e) => e.action)).toEqual(["invoice.charged", "invoice.sent", "invoice.sent", "invoice.viewed"]);
    expect(events[0]).toEqual(stored);
    expect(events[2]).toEqual(events[1]);
    expect(db.events).toHaveLength(3);
  });

  it("runs after hooks only for events that were stored", async () => {
    const after = vi.fn();
    const plugin: OpentrailPlugin = { id: "watch", hooks: { after } };
    const audit = opentrail({ database: memoryAdapter(), plugins: [plugin] });
    await audit.log({ action: "invoice.charged", idempotencyKey: "a" });
    await audit.log({ action: "invoice.charged", idempotencyKey: "a" });
    expect(after).toHaveBeenCalledTimes(1);
    await audit.logMany([
      { action: "invoice.charged", idempotencyKey: "a" },
      { action: "invoice.sent", idempotencyKey: "b" },
    ]);
    expect(after).toHaveBeenCalledTimes(2);
    const second = (after.mock.calls[1] as unknown[])[0] as StoredEvent[];
    expect(second.map((e) => e.idempotencyKey)).toEqual(["b"]);
  });

  it("is never delivered twice, because the repeat is never stored", async () => {
    const send = vi.fn();
    const sink: OpentrailPlugin = { id: "sink", sink: { send } };
    const audit = opentrail({ database: memoryAdapter(), plugins: [sink] });
    await audit.log({ action: "invoice.charged", idempotencyKey: "a" });
    await audit.log({ action: "invoice.charged", idempotencyKey: "a" });
    await audit.deliver();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toHaveLength(1);
  });

  it("never returns another tenant's event for a reused key", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db, logger: { warn: vi.fn() } });
    const mine = await audit.log({ action: "invoice.charged", organizationId: "org_a", idempotencyKey: "job_1" });
    for (const other of [
      { action: "invoice.charged", organizationId: "org_b", idempotencyKey: "job_1" },
      { action: "invoice.refunded", organizationId: "org_a", idempotencyKey: "job_1" },
      {
        action: "invoice.charged",
        organizationId: "org_a",
        actor: { type: "user" as const, id: "u2" },
        idempotencyKey: "job_1",
      },
      {
        action: "invoice.charged",
        organizationId: "org_a",
        target: { type: "invoice", id: "i2" },
        idempotencyKey: "job_1",
      },
      {
        action: "invoice.charged",
        organizationId: "org_a",
        actor: { type: "agent" as const, id: mine?.actor.id ?? "" },
        idempotencyKey: "job_1",
      },
      // A first try that failed isn't the one that worked.
      { action: "invoice.charged", organizationId: "org_a", outcome: "failure" as const, idempotencyKey: "job_1" },
    ]) {
      await expect(audit.log(other)).rejects.toThrow(/idempotencyKey already used for a different event/);
    }
    // Inside one batch too, before anything is written.
    await expect(
      audit.logMany([
        { action: "invoice.sent", organizationId: "org_a", idempotencyKey: "job_2" },
        { action: "invoice.sent", organizationId: "org_b", idempotencyKey: "job_2" },
      ]),
    ).rejects.toThrow(/different event/);
    expect(db.events.map((e) => e.id)).toEqual([mine?.id]);
  });

  it("tells targets of another type with the same id apart", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const log = (type: string) =>
      audit.log({ action: "file.shared", target: { type, id: "1" }, idempotencyKey: "job_1" });
    await log("document");
    await expect(log("folder")).rejects.toThrow(/different event/);
  });

  it("stores nothing of a batch when one of its keys was used for a different event", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db });
    await audit.log({ action: "invoice.charged", idempotencyKey: "a" });
    const batch = [
      { action: "invoice.sent" },
      { action: "invoice.sent", idempotencyKey: "b" },
      { action: "invoice.refunded", idempotencyKey: "a" },
    ];
    // So the app can fix the key and run it again without storing the others twice.
    await expect(audit.logMany(batch)).rejects.toThrow(/different event/);
    expect(db.events.map((e) => e.action)).toEqual(["invoice.charged"]);
  });

  it("rejects a bad key", async () => {
    const audit = opentrail({ database: memoryAdapter(), onError: "throw" });
    await expect(audit.log({ action: "invoice.charged", idempotencyKey: "" })).rejects.toThrow(/idempotencyKey/);
    await expect(audit.log({ action: "invoice.charged", idempotencyKey: "k".repeat(256) })).rejects.toThrow(
      /idempotencyKey/,
    );
  });

  it("refuses a key on an adapter that can't keep it unique", async () => {
    const rows: unknown[] = [];
    const adapter = createAdapter({
      id: "custom",
      async insert(r) {
        rows.push(...r);
      },
      async query() {
        return [];
      },
      async get() {
        return null;
      },
    });
    const audit = opentrail({ database: adapter, onError: "throw" });
    await expect(audit.log({ action: "invoice.charged", idempotencyKey: "a" })).rejects.toMatchObject({
      code: "CONFIG",
    });
    expect(rows).toHaveLength(0);
    // Events without a key still work.
    await audit.log({ action: "invoice.charged" });
    expect(rows).toHaveLength(1);
  });
});
