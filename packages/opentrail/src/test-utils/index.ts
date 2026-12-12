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

    it("returns occurredAt as a Date with millisecond precision", async () => {
      const event = makeEvent();
      await adapter.insert([event]);
      const found = await adapter.get(event.id);
      expect(found?.occurredAt).toBeInstanceOf(Date);
      expect(found?.occurredAt.getTime()).toBe(event.occurredAt.getTime());
    });
  });
}
