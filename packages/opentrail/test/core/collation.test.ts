import { describe, expect, it } from "vitest";
import { definePlugin, OpentrailError, opentrail } from "../../src";
import type { FeedResponse } from "../../src/handler";
import type { NormalizedQuery, OpentrailAdapter, StoredEvent } from "../../src/types";

/** Compares text the way MySQL's and SQL Server's default collations do: ignoring case and trailing spaces. */
function same(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  return a.toLowerCase().trimEnd() === b.toLowerCase().trimEnd();
}

/** An adapter over a database whose key columns compare text ignoring case, as MySQL and SQL Server do by default. */
function caseInsensitiveAdapter(): OpentrailAdapter {
  const rows: StoredEvent[] = [];
  const matches = (q: NormalizedQuery, e: StoredEvent) =>
    (q.organizationId === undefined || same(e.organizationId, q.organizationId)) &&
    (q.actorId === undefined || same(e.actorId, q.actorId)) &&
    (q.actorType === undefined || same(e.actorType, q.actorType)) &&
    (q.targetType === undefined || same(e.targetType, q.targetType)) &&
    (q.targetId === undefined || same(e.targetId, q.targetId)) &&
    (q.traceId === undefined || same(e.traceId, q.traceId)) &&
    (q.onBehalfOf === undefined || same(e.onBehalfOf, q.onBehalfOf)) &&
    (q.actions === undefined || q.actions.some((a) => same(e.action, a))) &&
    (q.cursor === undefined || e.id < q.cursor);
  return {
    id: "case-insensitive",
    async insert(events) {
      for (const e of events) {
        // A unique index on idempotency_key, with ON CONFLICT DO NOTHING.
        if (e.idempotencyKey !== null && rows.some((r) => same(r.idempotencyKey, e.idempotencyKey))) continue;
        rows.push(e);
      }
    },
    async query(q) {
      const found = rows.filter((e) => matches(q, e)).sort((a, b) => (a.id < b.id ? 1 : -1));
      const events = found.slice(0, q.limit);
      return found.length > q.limit ? { events, nextCursor: events[events.length - 1]?.id as string } : { events };
    },
    async get(id) {
      return rows.find((r) => r.id === id) ?? null;
    },
    async getByIdempotencyKeys(keys) {
      return rows.filter((r) => r.idempotencyKey !== null && keys.some((k) => same(r.idempotencyKey, k)));
    },
  };
}

describe("a database that compares text ignoring case", () => {
  it("refuses an idempotency key it matches to a stored key with other letters", async () => {
    const audit = opentrail({ database: caseInsensitiveAdapter() });
    const work = { action: "invoice.paid", target: { type: "invoice", id: "inv_1" } };
    const first = await audit.log({ ...work, idempotencyKey: "inv_abc" });
    // A true retry still returns the stored event.
    expect((await audit.log({ ...work, idempotencyKey: "inv_abc" }))?.id).toBe(first?.id);
    for (const key of ["inv_AbC", "inv_abc "]) {
      const error = await audit.log({ ...work, idempotencyKey: key }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OpentrailError);
      expect(error).toMatchObject({ code: "VALIDATION" });
      expect(String((error as Error).message)).toContain(JSON.stringify(key));
    }
    expect((await audit.query()).events).toHaveLength(1);
  });

  it("returns only exact matches from query(), and pages past the rest", async () => {
    const audit = opentrail({ database: caseInsensitiveAdapter() });
    const mine = [];
    for (let i = 0; i < 3; i++) mine.push(await audit.log({ action: "invoice.paid", organizationId: "org_a" }));
    // Newer events of another organization whose id differs only in case.
    for (let i = 0; i < 5; i++) await audit.log({ action: "invoice.paid", organizationId: "ORG_A" });

    const first = await audit.query({ organizationId: "org_a", limit: 2 });
    expect(first.events.map((e) => e.organizationId)).toEqual(["org_a", "org_a"]);
    expect(first.nextCursor).toBeDefined();
    const second = await audit.query({ organizationId: "org_a", limit: 2, cursor: first.nextCursor });
    expect(second.events.map((e) => e.organizationId)).toEqual(["org_a"]);
    expect(second.nextCursor).toBeUndefined();
    expect([...first.events, ...second.events].map((e) => e.id)).toEqual(mine.map((e) => e?.id).reverse());
  });

  it("matches actor, target and trace exactly too", async () => {
    const audit = opentrail({ database: caseInsensitiveAdapter() });
    const keep = await audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "u_1" },
      target: { type: "invoice", id: "inv_1" },
      context: { traceId: "abc" },
    });
    await audit.log({
      action: "invoice.voided",
      actor: { type: "user", id: "U_1" },
      target: { type: "Invoice", id: "INV_1" },
      context: { traceId: "ABC" },
    });
    for (const q of [{ actor: { id: "u_1" } }, { target: { type: "invoice", id: "inv_1" } }, { traceId: "abc" }]) {
      expect((await audit.query(q)).events.map((e) => e.id)).toEqual([keep?.id]);
    }
  });

  it("matches whom the actor acted for exactly, alone and in a person's history", async () => {
    const audit = opentrail({ database: caseInsensitiveAdapter() });
    const mine = await audit.log({ action: "invoice.paid", actor: { type: "user", id: "u_1" } });
    const forMe = await audit.log({ action: "invoice.paid", actor: { type: "agent", id: "a_1", onBehalfOf: "u_1" } });
    await audit.log({ action: "invoice.paid", actor: { type: "user", id: "U_1" } });
    await audit.log({ action: "invoice.paid", actor: { type: "agent", id: "a_1", onBehalfOf: "U_1" } });
    expect((await audit.query({ onBehalfOf: "u_1" })).events.map((e) => e.id)).toEqual([forMe?.id]);
    const history = await audit.query({ actor: { id: "u_1", includeOnBehalfOf: true }, limit: 1 });
    expect(history.events.map((e) => e.id)).toEqual([forMe?.id]);
    const rest = await audit.query({
      actor: { id: "u_1", includeOnBehalfOf: true },
      limit: 1,
      cursor: history.nextCursor,
    });
    expect(rest.events.map((e) => e.id)).toEqual([mine?.id]);
    expect(rest.nextCursor).toBeUndefined();
  });

  it("keeps the feed inside the organization authorize returns", async () => {
    const audit = opentrail({
      database: caseInsensitiveAdapter(),
      authorize: () => ({ organizationId: "org_a" }),
    });
    await audit.log({ action: "invoice.paid", organizationId: "org_a" });
    await audit.log({ action: "invoice.paid", organizationId: "ORG_A" });
    const res = await audit.handler(new Request("http://localhost/api/audit/feed"));
    const body = (await res.json()) as FeedResponse;
    expect(body.events.map((e) => e.organizationId)).toEqual(["org_a"]);
  });
});

describe("sink ids", () => {
  it("must differ by more than case, so two sinks never share one delivery mark", () => {
    const sink = (id: string) => definePlugin({ id, sink: { async send() {} } });
    expect(() =>
      opentrail({ database: caseInsensitiveAdapter(), plugins: [sink("webhook"), sink("Webhook")] }),
    ).toThrow(/"webhook" and "Webhook" differ only in case/);
  });
});
