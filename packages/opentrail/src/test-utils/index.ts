import { beforeEach, describe, expect, it } from "vitest";
import {
  definePlugin,
  generateId,
  type OpentrailAdapter,
  type OpentrailSchema,
  opentrailSchema,
  type StoredEvent,
} from "../index";

export interface AdapterTestOptions {
  /** Name shown in the test output. Defaults to the adapter id. */
  name?: string;
  /** Runs before each test. Empty the table here so tests don't see each other's events. */
  reset?: () => void | Promise<void>;
  /**
   * Makes the adapter for the plugin checks: one whose event table has
   * `adapterTestPlugin`'s columns, next to its `adapter_test_row` table. Create
   * them as you would for any plugin. Required when the adapter has
   * `configure`, as every adapter made with `createAdapter` does.
   */
  plugin?: () => OpentrailAdapter | Promise<OpentrailAdapter>;
  /**
   * Runs `fn` in a database transaction, and rolls it back when `fn` throws.
   * The suite then checks that the adapter writes inside the caller's
   * transaction, as `log(event, { tx })` asks. Leave it out only when the
   * database has no transactions the adapter can join.
   */
  transaction?: (fn: (tx: unknown) => Promise<void>) => Promise<void>;
}

/**
 * A plugin with a column of each type on the event table and a table of its
 * own, for the suite's plugin checks. Create its columns and its table where
 * the adapter in `plugin` keeps its tables: with `opentrail generate` or
 * `migrate` and this plugin in the config, or by hand.
 */
export const adapterTestPlugin = definePlugin({
  id: "adapter-test",
  schema: {
    region: { type: "string", index: true },
    score: { type: "number" },
    flagged: { type: "boolean" },
    reviewedAt: { type: "date" },
    review: { type: "json" },
  },
  tables: {
    adapter_test_row: {
      primaryKey: "key",
      fields: {
        key: { type: "string", required: true },
        label: { type: "string" },
        count: { type: "number" },
        active: { type: "boolean" },
        at: { type: "date" },
        data: { type: "json" },
        token: { type: "string" },
      },
    },
  },
});

/** What `opentrail()` passes to `configure` for `adapterTestPlugin`. */
export const adapterTestSchema: OpentrailSchema = opentrailSchema({ plugins: [adapterTestPlugin] });

const ROW_TABLE = "adapter_test_row";

type AdapterSource = OpentrailAdapter | (() => OpentrailAdapter | Promise<OpentrailAdapter>);

let clock = 0;

/** Builds a valid stored event for tests. Each call is at least one millisecond later than the last. */
export function makeEvent(overrides: Partial<StoredEvent> = {}): StoredEvent {
  let { id, occurredAt } = overrides;
  // Given both, as makeEventsInOneMillisecond does, it makes no id of its own.
  if (id === undefined || occurredAt === undefined) {
    clock = Math.max(clock + 1, Date.now() + 1);
    const made = generateId(clock);
    clock = made.ms;
    id ??= made.id;
    occurredAt ??= new Date(made.ms);
  }
  return {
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
    id,
    occurredAt,
  };
}

/**
 * Events that share one millisecond, as a busy server writes them. Their ids
 * still sort in the order they were made.
 */
export function makeEventsInOneMillisecond(count: number, overrides: Partial<StoredEvent> = {}): StoredEvent[] {
  clock = Math.max(clock + 1, Date.now() + 1);
  const at = clock;
  const events = Array.from({ length: count }, () => {
    const { id, ms } = generateId(at);
    clock = Math.max(clock, ms);
    return makeEvent({ ...overrides, id, occurredAt: new Date(ms) });
  });
  return events;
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

    it("filters by whom the actor acted for", async () => {
      const agent = makeEvent({ actorType: "agent", actorId: "agent_1", onBehalfOf: "user_1" });
      const admin = makeEvent({ actorId: "admin_1", onBehalfOf: "user_1" });
      const other = makeEvent({ actorId: "admin_1", onBehalfOf: "user_2" });
      await adapter.insert([agent, admin, other, makeEvent()]);
      const ids = async (q: Omit<Parameters<OpentrailAdapter["query"]>[0], "limit">) =>
        (await adapter.query({ limit: 10, ...q })).events.map((e) => e.id);
      expect(await ids({ onBehalfOf: "user_1" })).toEqual([admin.id, agent.id]);
      expect(await ids({ onBehalfOf: "user_1", actorType: "agent" })).toEqual([agent.id]);
      expect(await ids({ onBehalfOf: "nobody" })).toEqual([]);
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

    it("reads events after an id whatever their time says", async (ctx) => {
      if (!adapter.readAfter) return ctx.skip();
      const first = makeEvent();
      // Written by someone with access to the database, not by `log()`: the time isn't the one in the id.
      const backdated = { ...makeEvent(), occurredAt: new Date(Date.now() - 90 * 86_400_000) };
      const last = makeEvent();
      await adapter.insert([first, backdated, last]);
      const found = await adapter.readAfter({ after: first.id, limit: 10 });
      // A row left out here would never be checked by `verify()`, or sent by delivery.
      expect(found.map((e) => e.id)).toEqual([backdated.id, last.id]);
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

    it("orders events of one millisecond by id, in pages, filters and readAfter", async () => {
      const events = makeEventsInOneMillisecond(7);
      const at = events[0]?.occurredAt as Date;
      expect(new Set(events.map((e) => e.occurredAt.getTime()))).toEqual(new Set([at.getTime()]));
      await adapter.insert([
        events[3],
        events[0],
        events[6],
        events[1],
        events[5],
        events[2],
        events[4],
      ] as StoredEvent[]);
      const ids = (found: StoredEvent[]) => found.map((e) => e.id);
      const newest = ids(events).reverse();
      expect(ids((await adapter.query({ limit: 10 })).events)).toEqual(newest);
      expect(ids(await drain(adapter, { limit: 2 }))).toEqual(newest);
      expect(ids(await drain(adapter, { limit: 3, actorId: "user_1", from: at }))).toEqual(newest);
      expect((await adapter.query({ limit: 10, to: at })).events).toEqual([]);
      expect(ids((await adapter.query({ limit: 10, to: new Date(at.getTime() + 1) })).events)).toEqual(newest);
      if (adapter.readAfter) {
        expect(ids(await adapter.readAfter({ limit: 10 }))).toEqual(ids(events));
        expect(ids(await adapter.readAfter({ after: events[2]?.id, limit: 3 }))).toEqual(ids(events.slice(3, 6)));
      }
    });

    it("stores every event when many inserts run at once", async () => {
      const batches = Array.from({ length: 8 }, () => [makeEvent(), makeEvent(), makeEvent()]);
      await Promise.all(batches.map((batch) => adapter.insert(batch)));
      const all = await drain(adapter, { limit: 100 });
      expect(all.map((e) => e.id).sort()).toEqual(
        batches
          .flat()
          .map((e) => e.id)
          .sort(),
      );
    });

    it("stores one event when many inserts bring the same idempotency key at once", async (ctx) => {
      if (!adapter.getByIdempotencyKeys) return ctx.skip();
      const tries = Array.from({ length: 8 }, () => makeEvent({ idempotencyKey: "race:invoice.charged" }));
      await Promise.all(tries.map((event) => adapter.insert([event])));
      const { events } = await adapter.query({ limit: 10 });
      expect(events).toHaveLength(1);
      expect(tries.map((e) => e.id)).toContain(events[0]?.id);
      expect((await adapter.getByIdempotencyKeys(["race:invoice.charged"])).map((e) => e.id)).toEqual([events[0]?.id]);
    });

    it("writes inside the caller's transaction, and rolls back with it", async (ctx) => {
      const transaction = options.transaction;
      if (!transaction) return ctx.skip();
      const kept = makeEvent();
      const dropped = makeEvent();
      await transaction(async (tx) => {
        await adapter.insert([kept], { tx });
      });
      const rollback = new Error("roll back");
      await expect(
        transaction(async (tx) => {
          await adapter.insert([dropped], { tx });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(await adapter.get(kept.id)).toEqual(kept);
      expect(await adapter.get(dropped.id)).toBeNull();
    });

    it("finds an idempotency key written earlier in the same transaction", async (ctx) => {
      const transaction = options.transaction;
      if (!transaction || !adapter.getByIdempotencyKeys) return ctx.skip();
      const first = makeEvent({ idempotencyKey: "tx:invoice.charged" });
      const again = makeEvent({ idempotencyKey: "tx:invoice.charged" });
      await transaction(async (tx) => {
        await adapter.insert([first], { tx });
        expect((await adapter.getByIdempotencyKeys?.(["tx:invoice.charged"], { tx }))?.map((e) => e.id)).toEqual([
          first.id,
        ]);
        await adapter.insert([again], { tx });
      });
      expect((await adapter.query({ limit: 10 })).events.map((e) => e.id)).toEqual([first.id]);
    });

    it("has an adapter for the plugin checks", () => {
      if (adapter.configure && !options.plugin) {
        throw new Error(
          "This adapter takes plugins (it has configure): pass `plugin`, a function that makes it on tables with adapterTestPlugin's columns and table.",
        );
      }
    });
  });

  describe.skipIf(!options.plugin)(
    `Opentrail adapter plugins: ${options.name ?? (typeof source === "function" ? "adapter" : source.id)}`,
    () => {
      let p: OpentrailAdapter;
      // Rows of earlier runs may still be in the table: each run's keys share a prefix of their own.
      const run = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      let n = 0;
      const key = (name = `k${n++}`) => `${run}-${name}`;
      const row = (k: string, values: Record<string, unknown> = {}) => ({
        key: k,
        label: null,
        count: null,
        active: null,
        at: null,
        data: null,
        token: null,
        ...values,
      });

      beforeEach(async () => {
        if (!options.plugin) return;
        p = await options.plugin();
        p.configure?.(adapterTestSchema);
      });

      it("stores plugin columns of every type and reads them back", async () => {
        const organizationId = `org_${run}`;
        const fields = {
          region: "eu-west",
          score: 4.5,
          flagged: true,
          reviewedAt: new Date("2026-12-17T10:00:00.123Z"),
          review: { notes: ["Looks right"], n: 1, nested: { ok: true, none: null } },
        };
        const full = makeEvent({ organizationId, fields, idempotencyKey: key() });
        const empty = makeEvent({ organizationId });
        const off = makeEvent({ organizationId, fields: { flagged: false, score: 0, region: "" } });
        await p.insert([full, empty, off]);
        expect((await p.get(full.id))?.fields).toEqual(fields);
        const nulls = { region: null, score: null, flagged: null, reviewedAt: null, review: null };
        expect((await p.get(empty.id))?.fields).toEqual(nulls);
        expect((await p.get(off.id))?.fields).toEqual({ ...nulls, flagged: false, score: 0, region: "" });
        const { events } = await p.query({ limit: 10, organizationId });
        expect(events.map((e) => e.fields)).toEqual([
          { ...nulls, flagged: false, score: 0, region: "" },
          nulls,
          fields,
        ]);
        if (p.getByIdempotencyKeys) {
          expect((await p.getByIdempotencyKeys([full.idempotencyKey as string]))[0]?.fields).toEqual(fields);
        }
      });

      it("reads, replaces and keeps plugin rows", async (ctx) => {
        if (!p.getRow || !p.upsertRow) return ctx.skip();
        const k = key();
        const at = new Date("2026-12-17T10:00:00.123Z");
        const first = row(k, { label: "First Label", count: 2.5, active: true, at, data: { a: [1, "x"], b: null } });
        await p.upsertRow(ROW_TABLE, first);
        expect(await p.getRow(ROW_TABLE, k)).toEqual(first);
        const second = row(k, { label: "second", count: 0, active: false });
        await p.upsertRow(ROW_TABLE, second);
        expect(await p.getRow(ROW_TABLE, k)).toEqual(second);
        expect(await p.getRow(ROW_TABLE, key("missing"))).toBeNull();
        if (p.insertRow) {
          // A row already stored is kept as it is.
          await p.insertRow(ROW_TABLE, row(k, { label: "third" }));
          expect(await p.getRow(ROW_TABLE, k)).toEqual(second);
          const other = row(key(), { label: "new", data: ["list"] });
          await p.insertRow(ROW_TABLE, other);
          expect(await p.getRow(ROW_TABLE, other.key)).toEqual(other);
        }
      });

      it("reads plugin rows in key order, from a key, both ways", async (ctx) => {
        if (!p.readRows || !p.upsertRow) return ctx.skip();
        // Keys of their own, so the other tests' rows fall outside every range read here.
        const at = (name: string) => key(`order-${name}`);
        for (const name of ["c", "a", "e", "b", "d"]) await p.upsertRow(ROW_TABLE, row(at(name), { label: name }));
        const names = (rows: Record<string, unknown>[]) =>
          rows.filter((r) => String(r.key).startsWith(at(""))).map((r) => r.label);
        expect(names(await p.readRows(ROW_TABLE, { after: at(""), limit: 3 }))).toEqual(["a", "b", "c"]);
        expect(names(await p.readRows(ROW_TABLE, { after: at("c"), limit: 2 }))).toEqual(["d", "e"]);
        expect(names(await p.readRows(ROW_TABLE, { after: at("z"), limit: 2, order: "desc" }))).toEqual(["e", "d"]);
        expect(names((await p.readRows(ROW_TABLE, { after: at("d"), limit: 3, order: "desc" })).slice(0, 3))).toEqual([
          "c",
          "b",
          "a",
        ]);
        expect((await p.readRows(ROW_TABLE, { after: at("c"), limit: 1 }))[0]).toEqual(row(at("d"), { label: "d" }));
      });

      it("changes and deletes a row only while a field holds a value", async (ctx) => {
        if (!p.updateRow || !p.deleteRow || !p.upsertRow || !p.getRow) return ctx.skip();
        const k = key();
        const at = new Date("2026-12-17T10:00:00.123Z");
        await p.upsertRow(ROW_TABLE, row(k, { count: 1 }));
        const where = (equals: string | null) => ({ where: { field: "token", equals } });
        // An empty field matches null, and only null.
        expect(await p.updateRow(ROW_TABLE, k, { token: "one" }, where("one"))).toBe(false);
        expect(await p.updateRow(ROW_TABLE, k, { token: "one", at }, where(null))).toBe(true);
        expect(await p.updateRow(ROW_TABLE, k, { token: "two" }, where(null))).toBe(false);
        expect(await p.updateRow(ROW_TABLE, k, { token: "two", data: { n: 1 } }, where("one"))).toBe(true);
        expect(await p.updateRow(ROW_TABLE, key("missing"), { token: "x" }, where("two"))).toBe(false);
        expect(await p.getRow(ROW_TABLE, k)).toEqual(row(k, { count: 1, token: "two", at, data: { n: 1 } }));
        // Writing values the row already has still counts, and a value can be cleared.
        expect(await p.updateRow(ROW_TABLE, k, { token: "two", at: null }, where("two"))).toBe(true);
        expect(await p.getRow(ROW_TABLE, k)).toMatchObject({ token: "two", at: null });
        expect(await p.deleteRow(ROW_TABLE, k, where("one"))).toBe(false);
        expect(await p.deleteRow(ROW_TABLE, k, where(null))).toBe(false);
        expect(await p.deleteRow(ROW_TABLE, k, where("two"))).toBe(true);
        expect(await p.getRow(ROW_TABLE, k)).toBeNull();
        expect(await p.deleteRow(ROW_TABLE, k, where("two"))).toBe(false);
      });

      it("lets one of many callers claim a row, or delete it, at the same moment", async (ctx) => {
        if (!p.updateRow || !p.deleteRow || !p.upsertRow || !p.getRow) return ctx.skip();
        const k = key();
        await p.upsertRow(ROW_TABLE, row(k));
        const tokens = Array.from({ length: 8 }, (_, i) => `token-${i}`);
        const claimed = await Promise.all(
          tokens.map((token) => p.updateRow?.(ROW_TABLE, k, { token }, { where: { field: "token", equals: null } })),
        );
        expect(claimed.filter(Boolean)).toHaveLength(1);
        const winner = tokens[claimed.indexOf(true)];
        expect((await p.getRow(ROW_TABLE, k))?.token).toBe(winner);
        const deleted = await Promise.all(
          tokens.map(() => p.deleteRow?.(ROW_TABLE, k, { where: { field: "token", equals: winner as string } })),
        );
        expect(deleted.filter(Boolean)).toHaveLength(1);
        expect(await p.getRow(ROW_TABLE, k)).toBeNull();
      });

      it("inserts and replaces one row from many callers at once, without an error", async (ctx) => {
        if (!p.upsertRow || !p.getRow) return ctx.skip();
        const labels = Array.from({ length: 8 }, (_, i) => `label-${i}`);
        const replaced = key();
        await Promise.all(labels.map((label) => p.upsertRow?.(ROW_TABLE, row(replaced, { label }))));
        expect(labels).toContain((await p.getRow(ROW_TABLE, replaced))?.label);
        if (p.insertRow) {
          const inserted = key();
          await Promise.all(labels.map((label) => p.insertRow?.(ROW_TABLE, row(inserted, { label }))));
          expect(labels).toContain((await p.getRow(ROW_TABLE, inserted))?.label);
        }
      });

      it("writes plugin rows inside the caller's transaction, and rolls back with it", async (ctx) => {
        const transaction = options.transaction;
        if (!transaction || !p.insertRow || !p.getRow) return ctx.skip();
        const kept = row(key(), { label: "kept" });
        const dropped = row(key(), { label: "dropped" });
        await transaction(async (tx) => {
          await p.insertRow?.(ROW_TABLE, kept, { tx });
          expect(await p.getRow?.(ROW_TABLE, kept.key, { tx })).toEqual(kept);
        });
        const rollback = new Error("roll back");
        await expect(
          transaction(async (tx) => {
            await p.insertRow?.(ROW_TABLE, dropped, { tx });
            expect(await p.getRow?.(ROW_TABLE, dropped.key, { tx })).toEqual(dropped);
            throw rollback;
          }),
        ).rejects.toBe(rollback);
        expect(await p.getRow(ROW_TABLE, kept.key)).toEqual(kept);
        expect(await p.getRow(ROW_TABLE, dropped.key)).toBeNull();
      });
    },
  );
}
