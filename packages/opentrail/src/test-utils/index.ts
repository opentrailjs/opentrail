import { beforeEach, describe, expect, it } from "vitest";
import { generateId, type OpentrailAdapter, type StoredEvent } from "../index";

export interface AdapterTestOptions {
  /** Name shown in the test output. Defaults to the adapter id. */
  name?: string;
  /** Runs before each test. Empty the table here so tests don't see each other's events. */
  reset?: () => void | Promise<void>;
}

type AdapterSource = OpentrailAdapter | (() => OpentrailAdapter | Promise<OpentrailAdapter>);

let clock = 0;

/** Builds a valid stored event for tests. Each call is at least one millisecond later than the last. */
export function makeEvent(overrides: Partial<StoredEvent> = {}): StoredEvent {
  clock = Math.max(clock + 1, Date.now() + 1);
  const { id, ms } = generateId(clock);
  clock = ms;
  return {
    id,
    occurredAt: new Date(ms),
    action: "invoice.updated",
    outcome: "success",
    actorType: "user",
    actorId: "user_1",
    actorName: null,
    onBehalfOf: null,
    targetType: "invoice",
    targetId: "inv_1",
    targetName: null,
    organizationId: null,
    traceId: null,
    idempotencyKey: null,
    changes: null,
    context: null,
    metadata: null,
    schemaVersion: 1,
    ...overrides,
  };
}

async function drain(adapter: OpentrailAdapter, q: Parameters<OpentrailAdapter["query"]>[0]): Promise<StoredEvent[]> {
  const all: StoredEvent[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const page = await adapter.query(cursor ? { ...q, cursor } : q);
    all.push(...page.events);
    if (!page.nextCursor) return all;
    cursor = page.nextCursor;
  }
  throw new Error("Paging did not end after 1000 pages.");
}

/**
 * The shared adapter suite. Every official adapter and any community adapter
 * must pass it.
 *
 * ```ts
 * runAdapterTests(() => drizzleAdapter(db, { provider: "pg" }), { reset: () => truncate() });
 * ```
 */
export function runAdapterTests(source: AdapterSource, options: AdapterTestOptions = {}): void {
  let adapter: OpentrailAdapter;

  describe(`Opentrail adapter: ${options.name ?? (typeof source === "function" ? "adapter" : source.id)}`, () => {
    beforeEach(async () => {
      await options.reset?.();
      adapter = typeof source === "function" ? await source() : source;
    });

    it("stores an event and reads it back by id", async () => {
      const event = makeEvent({
        actorName: "Abebe",
        onBehalfOf: "user_2",
        targetName: "INV-001",
        organizationId: "org_1",
        changes: { price: { before: 100, after: 120 } },
        context: { ip: "203.0.113.7", requestId: "req_1" },
        metadata: { reason: "discount" },
      });
      await adapter.insert([event]);
      expect(await adapter.get(event.id)).toEqual(event);
    });

    it("keeps empty fields as null", async () => {
      const event = makeEvent({ targetType: null, targetId: null, actorType: "system", actorId: "system" });
      await adapter.insert([event]);
      expect(await adapter.get(event.id)).toEqual(event);
    });

    it("returns null for an unknown id", async () => {
      expect(await adapter.get(generateId().id)).toBeNull();
    });

    it("inserts many events in one call", async () => {
      const events = [makeEvent(), makeEvent(), makeEvent()];
      await adapter.insert(events);
      const { events: found } = await adapter.query({ limit: 10 });
      expect(found.map((e) => e.id).sort()).toEqual(events.map((e) => e.id).sort());
    });

    it("does nothing when given no events", async () => {
      await adapter.insert([]);
      expect((await adapter.query({ limit: 10 })).events).toEqual([]);
    });

    it("returns events newest first", async () => {
      const events = [makeEvent(), makeEvent(), makeEvent()];
      await adapter.insert([events[1], events[0], events[2]] as StoredEvent[]);
      const { events: found } = await adapter.query({ limit: 10 });
      expect(found.map((e) => e.id)).toEqual(events.map((e) => e.id).reverse());
    });

    it("filters by target, actor, action and organization", async () => {
      const a = makeEvent({ targetId: "inv_1", actorId: "user_1", action: "invoice.updated", organizationId: "org_1" });
      const b = makeEvent({ targetId: "inv_2", actorId: "user_1", action: "invoice.paid", organizationId: "org_1" });
      const c = makeEvent({ targetId: "inv_1", actorId: "user_2", action: "invoice.updated", organizationId: "org_2" });
      const d = makeEvent({ targetType: "user", targetId: "inv_1", actorType: "agent", actorId: "agent_1" });
      await adapter.insert([a, b, c, d]);
      const ids = async (q: Omit<Parameters<OpentrailAdapter["query"]>[0], "limit">) =>
        (await adapter.query({ limit: 10, ...q })).events.map((e) => e.id);

      expect(await ids({ targetType: "invoice", targetId: "inv_1" })).toEqual([c.id, a.id]);
      expect(await ids({ actorId: "user_1" })).toEqual([b.id, a.id]);
      expect(await ids({ actorType: "agent" })).toEqual([d.id]);
      expect(await ids({ actions: ["invoice.paid"] })).toEqual([b.id]);
      expect(await ids({ actions: ["invoice.paid", "invoice.updated"], organizationId: "org_1" })).toEqual([
        b.id,
        a.id,
      ]);
      expect(await ids({ organizationId: "org_2" })).toEqual([c.id]);
      expect(await ids({ targetType: "invoice", targetId: "inv_1", organizationId: "org_1" })).toEqual([a.id]);
    });

    it("filters by outcome", async () => {
      const ok = makeEvent();
      const failed = makeEvent({ outcome: "failure" });
      await adapter.insert([ok, failed]);
      expect((await adapter.query({ limit: 10, outcome: "failure" })).events.map((e) => e.id)).toEqual([failed.id]);
      expect((await adapter.query({ limit: 10, outcome: "success" })).events.map((e) => e.id)).toEqual([ok.id]);
    });

    it("searches the action, actor and target, ignoring case", async () => {
      const a = makeEvent({ action: "invoice.paid", actorName: "Abebe Kebede", targetName: "INV-1001" });
      const b = makeEvent({ action: "member.added", actorId: "user_almaz", targetType: "member", targetId: "mem_7" });
      const c = makeEvent({
        action: "project.renamed",
        targetType: "project",
        targetId: "proj_1",
        targetName: "Launch",
      });
      await adapter.insert([a, b, c]);
      const ids = async (search: string, q: Omit<Parameters<OpentrailAdapter["query"]>[0], "limit"> = {}) =>
        (await adapter.query({ limit: 10, search, ...q })).events.map((e) => e.id);

      expect(await ids("abebe")).toEqual([a.id]);
      expect(await ids("inv-10")).toEqual([a.id]);
      expect(await ids("ALMAZ")).toEqual([b.id]);
      expect(await ids("mem_7")).toEqual([b.id]);
      expect(await ids("Renamed")).toEqual([c.id]);
      expect(await ids("launch")).toEqual([c.id]);
      expect(await ids("e")).toEqual([c.id, b.id, a.id]);
      expect(await ids("e", { targetType: "member" })).toEqual([b.id]);
      expect(await ids("nobody")).toEqual([]);
    });

    it("searches for %, _, [ and ! as plain characters", async () => {
      const percent = makeEvent({ targetName: "50% off" });
      const plain = makeEvent({ targetName: "500 off" });
      const underscore = makeEvent({ targetId: "a_b" });
      const other = makeEvent({ targetId: "axb" });
      const bracket = makeEvent({ targetName: "[draft] plan" });
      const bang = makeEvent({ targetName: "Go!" });
      await adapter.insert([percent, plain, underscore, other, bracket, bang]);
      const ids = async (search: string) => (await adapter.query({ limit: 10, search })).events.map((e) => e.id);

      expect(await ids("50%")).toEqual([percent.id]);
      expect(await ids("a_b")).toEqual([underscore.id]);
      expect(await ids("[draft]")).toEqual([bracket.id]);
      expect(await ids("go!")).toEqual([bang.id]);
    });

    it("finds text as it was stored, whatever its letters", async () => {
      const name = makeEvent({ actorName: "ÉMILE" });
      const key = makeEvent({ targetId: "INV_É" });
      const word = makeEvent({ targetName: "straße" });
      await adapter.insert([name, key, word]);
      const ids = async (search: string) => (await adapter.query({ limit: 10, search })).events.map((e) => e.id);

      expect(await ids("ÉMILE")).toEqual([name.id]);
      expect(await ids("INV_É")).toEqual([key.id]);
      expect(await ids("straße")).toEqual([word.id]);
      // MySQL ignores accents in names, so it finds "straße" too.
      expect(await ids("É")).toEqual(expect.arrayContaining([key.id, name.id]));
    });

    it("keeps the search while paging", async () => {
      const matching = [
        makeEvent({ actorName: "Sara" }),
        makeEvent({ actorName: "Other" }),
        makeEvent({ actorName: "sara t" }),
        makeEvent({ actorName: "SARA" }),
      ];
      await adapter.insert(matching);
      const all = await drain(adapter, { limit: 1, search: "sara" });
      expect(all.map((e) => e.id)).toEqual([matching[3]?.id, matching[2]?.id, matching[0]?.id]);
    });

    it("stores the trace id and idempotency key and filters by trace", async () => {
      const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
      const a = makeEvent({ traceId: trace, idempotencyKey: "job_1:invoice.charged" });
      const b = makeEvent({ traceId: "0af7651916cd43dd8448eb211c80319c" });
      const c = makeEvent({ traceId: trace, organizationId: "org_1" });
      await adapter.insert([a, b, c]);
      expect(await adapter.get(a.id)).toEqual(a);
      const ids = async (q: Omit<Parameters<OpentrailAdapter["query"]>[0], "limit">) =>
        (await adapter.query({ limit: 10, ...q })).events.map((e) => e.id);
      expect(await ids({ traceId: trace })).toEqual([c.id, a.id]);
      expect(await ids({ traceId: trace, organizationId: "org_1" })).toEqual([c.id]);
      expect(await ids({ traceId: "unknown" })).toEqual([]);
    });

    it("skips an event whose idempotency key is already stored", async (ctx) => {
      if (!adapter.getByIdempotencyKeys) return ctx.skip();
      const first = makeEvent({ idempotencyKey: "job_1:invoice.charged" });
      await adapter.insert([first]);
      const again = makeEvent({ idempotencyKey: "job_1:invoice.charged", actorId: "user_2" });
      const other = makeEvent({ idempotencyKey: "job_2:invoice.charged" });
      const plain = [makeEvent(), makeEvent()];
      await adapter.insert([again, other, ...plain]);
      const { events } = await adapter.query({ limit: 10 });
      expect(events.map((e) => e.id).sort()).toEqual([first.id, other.id, ...plain.map((e) => e.id)].sort());
      expect(await adapter.get(again.id)).toBeNull();
    });

    it("keeps idempotency keys that differ only in case apart", async (ctx) => {
      // MySQL and SQL Server ignore case unless the column has a binary collation.
      if (!adapter.getByIdempotencyKeys) return ctx.skip();
      const lower = makeEvent({ idempotencyKey: "job_abc" });
      const upper = makeEvent({ idempotencyKey: "job_ABC" });
      await adapter.insert([lower]);
      await adapter.insert([upper]);
      expect((await adapter.query({ limit: 10 })).events.map((e) => e.id).sort()).toEqual([lower.id, upper.id].sort());
      expect((await adapter.getByIdempotencyKeys(["job_ABC"])).map((e) => e.id)).toEqual([upper.id]);
    });

    it("filters by organization with case: org_a is not ORG_A", async () => {
      const a = makeEvent({ organizationId: "org_a" });
      const b = makeEvent({ organizationId: "ORG_A" });
      await adapter.insert([a, b]);
      expect((await adapter.query({ organizationId: "org_a", limit: 10 })).events.map((e) => e.id)).toEqual([a.id]);
    });

    it("skips a repeated idempotency key inside one insert", async (ctx) => {
      if (!adapter.getByIdempotencyKeys) return ctx.skip();
      const a = makeEvent({ idempotencyKey: "same" });
      const b = makeEvent({ idempotencyKey: "same" });
      await adapter.insert([a, b]);
      const { events } = await adapter.query({ limit: 10 });
      expect(events.map((e) => e.id)).toEqual([a.id]);
    });

    it("finds events by idempotency key", async (ctx) => {
      if (!adapter.getByIdempotencyKeys) return ctx.skip();
      const a = makeEvent({ idempotencyKey: "k1" });
      const b = makeEvent({ idempotencyKey: "k2" });
      await adapter.insert([a, b, makeEvent()]);
      const found = await adapter.getByIdempotencyKeys(["k1", "k2", "k3"]);
      expect(found.map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
      expect(found.find((e) => e.id === a.id)).toEqual(a);
      expect(await adapter.getByIdempotencyKeys([])).toEqual([]);
    });

    it("filters by time, from inclusive and to exclusive", async () => {
      const events = [makeEvent(), makeEvent(), makeEvent(), makeEvent()];
      await adapter.insert(events);
      const [e0, e1, e2, e3] = events as [StoredEvent, StoredEvent, StoredEvent, StoredEvent];
      const { events: found } = await adapter.query({ limit: 10, from: e1.occurredAt, to: e3.occurredAt });
      expect(found.map((e) => e.id)).toEqual([e2.id, e1.id]);
      expect(found.some((e) => e.id === e0.id)).toBe(false);
    });

    it("respects the limit", async () => {
      await adapter.insert([makeEvent(), makeEvent(), makeEvent()]);
      const page = await adapter.query({ limit: 2 });
      expect(page.events).toHaveLength(2);
      expect(page.nextCursor).toBeDefined();
    });

    it("pages with a cursor without gaps or repeats", async () => {
      const events = Array.from({ length: 25 }, () => makeEvent());
      await adapter.insert(events);
      const first = await adapter.query({ limit: 10 });
      expect(first.events).toHaveLength(10);
      const all = await drain(adapter, { limit: 10 });
      expect(all.map((e) => e.id)).toEqual(events.map((e) => e.id).reverse());
      const last = await adapter.query({ limit: 10, cursor: all[19]?.id as string });
      expect(last.events).toHaveLength(5);
      expect(last.nextCursor).toBeUndefined();
    });

    it("keeps filters while paging", async () => {
      const mine = Array.from({ length: 7 }, () => makeEvent({ organizationId: "org_1" }));
      const others = Array.from({ length: 7 }, () => makeEvent({ organizationId: "org_2" }));
      await adapter.insert([...mine, ...others]);
      const all = await drain(adapter, { limit: 3, organizationId: "org_1" });
      expect(all.map((e) => e.id)).toEqual(mine.map((e) => e.id).reverse());
    });

    it("round-trips JSON fields exactly", async () => {
      const event = makeEvent({
        changes: {
          name: { before: "Abebe", after: "አበበ ✓" },
          tags: { before: [], after: ["a", "b", { nested: [1, 2.5, -3] }] },
          active: { before: false, after: true },
          note: { before: null, after: 'line 1\nline "2"' },
          address: { before: { city: "Addis Ababa", zip: null }, after: { city: "Dessie", zip: "1000" } },
        },
        metadata: { deep: { deeper: { deepest: [true, null, 0] } }, empty: {} },
      });
      await adapter.insert([event]);
      const found = await adapter.get(event.id);
      expect(found?.changes).toEqual(event.changes);
      expect(found?.metadata).toEqual(event.metadata);
    });

    it("stores keys of 255 characters and long names", async () => {
      const key = (c: string) => c.repeat(255);
      const event = makeEvent({
        action: `${"a".repeat(247)}.updated`,
        actorId: key("b"),
        actorName: "Ab ".repeat(2000),
        onBehalfOf: key("c"),
        targetType: key("d"),
        targetId: key("e"),
        targetName: "ኢ".repeat(3000),
        organizationId: key("f"),
        traceId: key("0"),
        idempotencyKey: key("g"),
      });
      expect(event.action).toHaveLength(255);
      await adapter.insert([event]);
      expect(await adapter.get(event.id)).toEqual(event);
    });

    it("reads events after an id, oldest first", async (ctx) => {
      if (!adapter.readAfter) return ctx.skip();
      const events = Array.from({ length: 5 }, () => makeEvent());
      await adapter.insert([...events].reverse());
      const ids = (found: StoredEvent[]) => found.map((e) => e.id);
      expect(ids(await adapter.readAfter({ limit: 10 }))).toEqual(ids(events));
      expect(ids(await adapter.readAfter({ limit: 2 }))).toEqual(ids(events.slice(0, 2)));
      expect(ids(await adapter.readAfter({ after: events[1]?.id, limit: 10 }))).toEqual(ids(events.slice(2)));
      expect(await adapter.readAfter({ after: events[4]?.id, limit: 10 })).toEqual([]);
      expect((await adapter.readAfter({ after: events[3]?.id, limit: 1 }))[0]).toEqual(events[4]);
    });

    it("deletes events by id and counts them", async (ctx) => {
      if (!adapter.deleteEvents) return ctx.skip();
      const events = Array.from({ length: 4 }, () => makeEvent());
      await adapter.insert(events);
      const [a, b, c, d] = events as [StoredEvent, StoredEvent, StoredEvent, StoredEvent];
      expect(await adapter.deleteEvents([a.id, c.id, generateId().id])).toBe(2);
      expect(await adapter.deleteEvents([])).toBe(0);
      const { events: left } = await adapter.query({ limit: 10 });
      expect(left.map((e) => e.id)).toEqual([d.id, b.id]);
    });

    it("inserts and deletes more events than one statement takes", async (ctx) => {
      if (!adapter.deleteEvents) return ctx.skip();
      const events = Array.from({ length: 1200 }, (_, i) =>
        makeEvent({ idempotencyKey: i % 2 === 0 ? `bulk:${i}` : null }),
      );
      await adapter.insert(events);
      const all = await drain(adapter, { limit: 500 });
      expect(all).toHaveLength(1200);
      if (adapter.getByIdempotencyKeys) {
        expect(await adapter.getByIdempotencyKeys(events.map((_, i) => `bulk:${i}`))).toHaveLength(600);
      }
      expect(await adapter.deleteEvents(events.slice(0, 1100).map((e) => e.id))).toBe(1100);
      expect((await adapter.query({ limit: 500 })).events).toHaveLength(100);
    });

    it("returns occurredAt as a Date with millisecond precision", async () => {
      const event = makeEvent();
      await adapter.insert([event]);
      const found = await adapter.get(event.id);
      expect(found?.occurredAt).toBeInstanceOf(Date);
      expect(found?.occurredAt.getTime()).toBe(event.occurredAt.getTime());
    });
  });
}
