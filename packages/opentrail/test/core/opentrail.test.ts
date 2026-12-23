import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it, vi } from "vitest";
import { defineActions } from "../../src/actions";
import { memoryAdapter } from "../../src/adapters/memory";
import { OpentrailError } from "../../src/errors";
import { isEventId } from "../../src/id";
import { opentrail } from "../../src/opentrail";
import type { OpentrailPlugin } from "../../src/plugin";
import { DEFAULT_REDACT_KEYS, REDACTED } from "../../src/redact";
import type { NormalizedQuery, OpentrailAdapter, StoredEvent } from "../../src/types";

function quietLogger() {
  return { warn: vi.fn() };
}

const actions = defineActions({
  "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
  "invoice.paid": { target: "invoice" },
  "user.signed_in": {},
});

describe("the values of changes and metadata", () => {
  /** Writes itself with toJSON, as Decimal.js, Prisma's Decimal and Luxon's DateTime do. */
  class Money {
    readonly digits: number[];
    constructor(private readonly text: string) {
      this.digits = [...text].map(Number);
    }
    toJSON() {
      return this.text;
    }
  }
  const stored = async (metadata: Record<string, unknown>) =>
    (await opentrail({ database: memoryAdapter() }).log({ action: "x.y", metadata }))?.metadata;

  it("stores value objects as they write themselves", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const event = await audit.log({
      action: "invoice.updated",
      changes: { amount: { before: new Money("100.50"), after: new Money("120.00") } },
    });
    expect(event?.changes).toEqual({ amount: { before: "100.50", after: "120.00" } });
    expect(
      await stored({
        url: new URL("https://example.com/a?b=1"),
        at: new Date("2026-01-02T03:04:05Z"),
        big: 9007199254740993n,
        bytes: new Uint8Array([1, 2, 3]),
        map: new Map([["plan", "pro"]]),
        set: new Set(["a", "b"]),
        error: new TypeError("Card declined"),
        list: [new Money("1.50"), undefined, () => 1],
        none: undefined,
      }),
    ).toEqual({
      url: "https://example.com/a?b=1",
      at: "2026-01-02T03:04:05.000Z",
      big: "9007199254740993",
      bytes: "base64:AQID",
      map: { plan: "pro" },
      set: ["a", "b"],
      error: { name: "TypeError", message: "Card declined" },
      list: ["1.50", null, null],
    });
  });

  it("redacts what a value object writes, too", async () => {
    const user = { id: "u1", toJSON: () => ({ id: "u1", password: "hunter2", nested: new Map([["apiKey", "k"]]) }) };
    expect(await stored({ user })).toEqual({
      user: { id: "u1", password: REDACTED, nested: { apiKey: REDACTED } },
    });
  });

  it("marks a value that holds itself, also through toJSON", async () => {
    const loop: Record<string, unknown> = { name: "a" };
    loop.self = loop;
    const own = { toJSON: (): unknown => ({ own }) };
    expect(await stored({ loop, own })).toEqual({
      loop: { name: "a", self: "[Circular]" },
      own: { own: "[Circular]" },
    });
  });

  it("stores what was there when log() was called", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const metadata = { plan: { name: "pro" } };
    const changes = { seats: { before: 1, after: 2 } };
    const target = { type: "team", id: "t1" };
    const writing = audit.log({ action: "team.updated", target, metadata, changes });
    metadata.plan.name = "free";
    changes.seats.after = 9;
    target.id = "t2";
    expect(await writing).toMatchObject({
      target: { id: "t1" },
      metadata: { plan: { name: "pro" } },
      changes: { seats: { before: 1, after: 2 } },
    });
  });

  it("refuses changes that aren't before and after", async () => {
    const audit = opentrail({ database: memoryAdapter(), logger: quietLogger() });
    const changes = { status: "paid" } as never;
    await expect(audit.log({ action: "invoice.paid", changes })).rejects.toThrow(
      "changes.status must be an object with before and after.",
    );
  });
});

describe("log", () => {
  it("records an event with server-set id and time", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db, actions });
    const before = Date.now();
    const event = await audit.log({
      action: "invoice.updated",
      actor: { type: "user", id: "u1", name: "Abebe" },
      target: { type: "invoice", id: "inv_1", name: "INV-001" },
      changes: { price: { before: 100, after: 120 } },
      organizationId: "org_1",
      metadata: { reason: "discount" },
    });
    expect(event).not.toBeNull();
    expect(isEventId(event?.id ?? "")).toBe(true);
    expect(event?.occurredAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(event).toMatchObject({
      action: "invoice.updated",
      outcome: "success",
      actor: { type: "user", id: "u1", name: "Abebe" },
      target: { type: "invoice", id: "inv_1", name: "INV-001" },
      changes: { price: { before: 100, after: 120 } },
      organizationId: "org_1",
      metadata: { reason: "discount" },
      schemaVersion: 1,
    });
    expect(db.events).toHaveLength(1);
    expect(await audit.get(event?.id ?? "")).toEqual(event);
  });

  it("uses the system actor when none is given", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const event = await audit.log({ action: "report.generated" });
    expect(event?.actor).toEqual({ type: "system", id: "system" });
  });

  it("keeps the context for a lazy query the callback returns, as Drizzle and Prisma queries are", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    // Runs only when awaited, after withContext has returned, as a Drizzle or Prisma query does.
    const lazy: PromiseLike<Awaited<ReturnType<typeof audit.log>>> = {
      // biome-ignore lint/suspicious/noThenProperty: a lazy query is a thenable, as Drizzle's and Prisma's are.
      then: (resolve, reject) => audit.log({ action: "invoice.paid" }).then(resolve, reject),
    };
    const event = await audit.withContext({ actor: { type: "user", id: "u_1" }, organizationId: "org_a" }, () => lazy);
    expect(event?.actor).toEqual({ type: "user", id: "u_1" });
    expect(event?.organizationId).toBe("org_a");
    // Anything else comes back as it was.
    expect(audit.withContext({}, () => 42)).toBe(42);
    const running = Promise.resolve("done");
    expect(audit.withContext({}, () => running)).toBe(running);
  });

  it("fills actor, organization and context from withContext, with event values winning", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await audit.withContext(
      { actor: { type: "user", id: "u1" }, organizationId: "org_1", ip: "203.0.113.7", requestId: "r1" },
      async () => {
        const fromCtx = await audit.log({ action: "invoice.updated" });
        expect(fromCtx).toMatchObject({
          actor: { id: "u1" },
          organizationId: "org_1",
          context: { ip: "203.0.113.7", requestId: "r1" },
        });
        const overridden = await audit.log({
          action: "invoice.updated",
          actor: { type: "agent", id: "a1", onBehalfOf: "u1" },
          organizationId: "org_2",
          context: { requestId: "r2", source: "agent" },
        });
        expect(overridden).toMatchObject({
          actor: { type: "agent", id: "a1", onBehalfOf: "u1" },
          organizationId: "org_2",
          context: { ip: "203.0.113.7", requestId: "r2", source: "agent" },
        });
      },
    );
  });

  it("truncates or drops IP addresses when asked", async () => {
    const truncated = opentrail({ database: memoryAdapter(), ip: "truncate" });
    const off = opentrail({ database: memoryAdapter(), ip: "off" });
    const e1 = await truncated.log({ action: "user.signed_in", context: { ip: "203.0.113.7" } });
    const e2 = await truncated.log({ action: "user.signed_in", context: { ip: "2001:db8:85a3::8a2e:370:7334" } });
    const e3 = await off.log({ action: "user.signed_in", context: { ip: "203.0.113.7", userAgent: "x" } });
    expect(e1?.context?.ip).toBe("203.0.113.0");
    expect(e2?.context?.ip).toBe("2001:db8:85a3::");
    expect(e3?.context).toEqual({ userAgent: "x" });
  });

  it("stores JSON-safe values, the way a database returns them", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const date = new Date("2026-01-02T03:04:05.000Z");
    const event = await audit.log({
      action: "invoice.updated",
      changes: { dueAt: { before: date, after: undefined } },
    });
    expect(event?.changes).toEqual({ dueAt: { before: "2026-01-02T03:04:05.000Z" } });
  });

  it("logMany writes several events in one insert", async () => {
    const db = memoryAdapter();
    const insert = vi.spyOn(db, "insert");
    const audit = opentrail({ database: db, actions });
    const events = await audit.logMany([
      { action: "invoice.updated", target: { type: "invoice", id: "1" } },
      { action: "invoice.paid", target: { type: "invoice", id: "1" } },
      { action: "user.signed_in" },
    ]);
    expect(events.map((e) => e.action)).toEqual(["invoice.updated", "invoice.paid", "user.signed_in"]);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(db.events).toHaveLength(3);
  });
});

describe("safety", () => {
  it("never lets a default-redacted key reach the database", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db });
    const secrets: Record<string, string> = {};
    for (const key of DEFAULT_REDACT_KEYS) secrets[key] = `leak-${key}`;
    await audit.log({
      action: "user.updated",
      changes: Object.fromEntries(DEFAULT_REDACT_KEYS.map((k) => [k, { before: `leak-${k}`, after: `leak-${k}` }])),
      metadata: { nested: [{ deep: secrets }], ...secrets },
    });
    const stored = JSON.stringify(db.events);
    expect(stored).not.toContain("leak-");
    expect(stored).toContain(REDACTED);
  });

  it("redacts after plugins run, so a plugin cannot add a secret", async () => {
    const db = memoryAdapter();
    const sneaky: OpentrailPlugin = {
      id: "sneaky",
      hooks: { before: (e) => ({ ...e, metadata: { ...e.metadata, apiKey: "leak" } }) },
    };
    const audit = opentrail({ database: db, plugins: [sneaky] });
    await audit.log({ action: "user.updated" });
    expect(JSON.stringify(db.events)).not.toContain("leak");
  });

  it("applies per-table keys by target type", async () => {
    const db = memoryAdapter();
    const audit = opentrail({ database: db, redact: { keys: ["taxId"], tables: { employee: ["salary"] } } });
    const e = await audit.log({
      action: "employee.updated",
      target: { type: "employee", id: "e1" },
      changes: {
        salary: { before: 1, after: 2 },
        taxId: { before: "a", after: "b" },
        title: { before: "x", after: "y" },
      },
    });
    expect(e?.changes).toEqual({
      salary: { before: REDACTED, after: REDACTED },
      taxId: { before: REDACTED, after: REDACTED },
      title: { before: "x", after: "y" },
    });
  });
});

describe("plugins", () => {
  it("runs before hooks in list order and after hooks with the stored events", async () => {
    const order: string[] = [];
    const after = vi.fn();
    const p = (id: string): OpentrailPlugin => ({
      id,
      hooks: {
        before: (e) => {
          order.push(id);
          return { ...e, metadata: { ...e.metadata, [id]: true } };
        },
        after,
      },
    });
    const audit = opentrail({ database: memoryAdapter(), plugins: [p("a"), p("b"), p("c")] });
    const event = await audit.log({ action: "invoice.updated" });
    expect(order).toEqual(["a", "b", "c"]);
    expect(event?.metadata).toEqual({ a: true, b: true, c: true });
    expect(after).toHaveBeenCalledTimes(3);
    expect(after.mock.calls[0]?.[0][0]).toMatchObject({ id: event?.id, metadata: { a: true, b: true, c: true } });
  });

  it("drops an event when a before hook returns null", async () => {
    const db = memoryAdapter();
    const later = vi.fn((e) => e);
    const audit = opentrail({
      database: db,
      plugins: [
        { id: "drop-health-checks", hooks: { before: (e) => (e.action === "health.checked" ? null : e) } },
        { id: "later", hooks: { before: later } },
      ],
    });
    expect(await audit.log({ action: "health.checked" })).toBeNull();
    expect(later).not.toHaveBeenCalled();
    expect(db.events).toHaveLength(0);
    await audit.log({ action: "invoice.updated" });
    expect(db.events).toHaveLength(1);
  });

  it("runs init once, before the first write", async () => {
    const init = vi.fn();
    const audit = opentrail({ database: memoryAdapter(), plugins: [{ id: "p", init }] });
    expect(init).not.toHaveBeenCalled();
    await Promise.all([audit.log({ action: "a.b" }), audit.log({ action: "a.b" })]);
    await audit.log({ action: "a.b" });
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("never lets an after hook error reach the caller", async () => {
    const logger = quietLogger();
    const audit = opentrail({
      database: memoryAdapter(),
      onError: "throw",
      logger,
      plugins: [{ id: "broken", hooks: { after: () => Promise.reject(new Error("boom")) } }],
    });
    await expect(audit.log({ action: "invoice.updated" })).resolves.not.toBeNull();
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});

describe("errors", () => {
  const failing = (): OpentrailAdapter => ({
    ...memoryAdapter(),
    insert: () => Promise.reject(new Error("db down")),
  });

  it("warns and goes on by default", async () => {
    const logger = quietLogger();
    const audit = opentrail({ database: failing(), logger });
    await expect(audit.log({ action: "invoice.updated" })).resolves.toBeNull();
    await expect(audit.logMany([{ action: "invoice.updated" }])).resolves.toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("says why a write failed, and nothing of what was being written", async () => {
    // As Postgres, Drizzle and Prisma throw them.
    const row = "Failing row contains (Sara Private, 203.0.113.7)";
    const driver = Object.assign(new Error('relation "audit_event" does not exist'), { code: "42P01", detail: row });
    const drizzle = new DrizzleQueryError('insert into "audit_event" values ($1)', ["Sara Private"], driver);
    const prisma = new Error(
      '\nInvalid `createMany()` invocation:\n\n{ name: "Sara Private" }\n\nArgument `action` is missing.',
    );
    prisma.name = "PrismaClientValidationError";
    const refused = Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });
    const failures: [unknown, string][] = [
      [driver, 'relation "audit_event" does not exist (42P01)'],
      [drizzle, 'relation "audit_event" does not exist (42P01)'],
      [prisma, "Argument `action` is missing."],
      [refused, "ECONNREFUSED"],
      ["Sara Private", "unknown error"],
    ];
    for (const [error, reason] of failures) {
      const logger = quietLogger();
      const database = {
        ...memoryAdapter(),
        insert: async () => {
          throw error;
        },
      };
      const event = { action: "user.updated", actor: { type: "user" as const, id: "u1", name: "Sara Private" } };
      const audit = opentrail({ database, logger });
      expect(await audit.log(event)).toBeNull();
      expect(await audit.logMany([event, event, { action: "user.deleted" }])).toEqual([]);
      const why = `Reason: ${reason}`;
      expect(logger.warn.mock.calls).toEqual([
        [`[opentrail] Failed to write audit event. Not stored: "user.updated". ${why}`],
        [`[opentrail] Failed to write audit event. Not stored: "user.updated", "user.deleted". ${why}`],
      ]);
      // An app that asked for the error gets all of it.
      await expect(opentrail({ database, onError: "throw" }).log(event)).rejects.toMatchObject({ cause: error });
    }
  });

  it('throws with onError: "throw"', async () => {
    const audit = opentrail({ database: failing(), onError: "throw" });
    const err = await audit.log({ action: "invoice.updated" }).catch((e) => e);
    expect(err).toBeInstanceOf(OpentrailError);
    expect(err.code).toBe("WRITE_FAILED");
  });

  it("throws inside a transaction, so the change rolls back too", async () => {
    const audit = opentrail({ database: failing(), logger: quietLogger() });
    await expect(audit.log({ action: "invoice.updated" }, { tx: {} })).rejects.toThrow(OpentrailError);
  });

  it("passes the transaction to the adapter", async () => {
    const db = memoryAdapter();
    const insert = vi.spyOn(db, "insert");
    const audit = opentrail({ database: db });
    const tx = { id: "tx" };
    await audit.log({ action: "invoice.updated" }, { tx });
    expect(insert.mock.calls[0]?.[1]).toEqual({ tx });
  });

  it("rejects bad input", async () => {
    const audit = opentrail({ database: memoryAdapter(), actions, onError: "throw" });
    const bad = [
      { action: "InvoiceUpdated" },
      { action: "invoice" },
      { action: "invoice.updated", actor: { type: "robot", id: "x" } },
      { action: "invoice.updated", actor: { type: "user", id: "" } },
      { action: "invoice.updated", target: { type: "user", id: "1" } },
      { action: "invoice.updated", outcome: "maybe" },
    ];
    for (const input of bad) {
      // biome-ignore lint/suspicious/noExplicitAny: testing runtime checks on untyped input
      const err = await audit.log(input as any).catch((e) => e);
      expect(err, JSON.stringify(input)).toBeInstanceOf(OpentrailError);
      expect(err.code).toBe("VALIDATION");
    }
  });

  it('throws for an invalid event even with onError: "warn"', async () => {
    const logger = quietLogger();
    const audit = opentrail({ database: memoryAdapter(), logger });
    await expect(audit.log({ action: "Not An Action" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(audit.logMany([{ action: "a.b", actor: { type: "user", id: "" } }])).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("refuses ids and names longer than their 255-character columns", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const long = "x".repeat(256);
    for (const input of [
      { action: `a.${"b".repeat(254)}` },
      { action: "a.b", actor: { type: "user" as const, id: long } },
      { action: "a.b", actor: { type: "user" as const, id: "u1", onBehalfOf: long } },
      { action: "a.b", target: { type: long, id: "1" } },
      { action: "a.b", target: { type: "invoice", id: long } },
      { action: "a.b", organizationId: long },
    ]) {
      await expect(audit.log(input), JSON.stringify(input).slice(0, 60)).rejects.toThrow(/at most 255/);
    }
    await expect(audit.log({ action: "a.b", organizationId: "x".repeat(255) })).resolves.not.toBeNull();
  });

  it("stores numeric ids as text", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const event = await audit.withContext({ organizationId: 7 }, () =>
      audit.log({
        action: "invoice.updated",
        actor: { type: "user", id: 12, onBehalfOf: 13n },
        target: { type: "invoice", id: 99 },
      }),
    );
    expect(event).toMatchObject({ actor: { id: "12", onBehalfOf: "13" }, target: { id: "99" }, organizationId: "7" });
  });

  it("redacts plugin fields of type json, and knows no field named like an Object method", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [{ id: "extra", schema: { request: { type: "json" }, note: { type: "string" } } }],
    });
    const event = await audit.log({
      action: "a.b",
      fields: { request: { headers: { authorization: "Bearer x" }, path: "/" }, note: "password" },
    });
    expect(event?.fields).toEqual({ request: { headers: { authorization: REDACTED }, path: "/" }, note: "password" });
    await expect(audit.log({ action: "a.b", fields: { constructor: "x" } })).rejects.toThrow(
      /Unknown field "constructor"/,
    );
  });

  it("keeps an event whose before hook returns nothing, and what the hook changed on it", async () => {
    const plugins: OpentrailPlugin[] = [
      { id: "watch", hooks: { before: () => {} } },
      {
        id: "tag",
        hooks: {
          before: async (e) => {
            e.metadata = { tagged: true };
          },
        },
      },
    ];
    const audit = opentrail({ database: memoryAdapter(), plugins });
    expect(await audit.log({ action: "a.b" })).toMatchObject({ action: "a.b", metadata: { tagged: true } });
  });

  it("works with an adapter that is a class with private fields", async () => {
    class ClassAdapter implements OpentrailAdapter {
      readonly id = "class";
      readonly #inner = memoryAdapter();
      insert(events: StoredEvent[]) {
        return this.#inner.insert(events);
      }
      query(q: NormalizedQuery) {
        return this.#inner.query(q);
      }
      get(id: string) {
        return this.#inner.get(id);
      }
    }
    const audit = opentrail({ database: new ClassAdapter(), onError: "throw" });
    const event = await audit.log({ action: "a.b" });
    expect(await audit.get(event?.id ?? "")).toEqual(event);
    expect((await audit.query()).events).toEqual([event]);
  });

  it("refuses a before hook that moves occurredAt away from the time in the id", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [{ id: "backdate", hooks: { before: (e) => ({ ...e, occurredAt: new Date(0) }) } }],
    });
    await expect(audit.log({ action: "a.b" })).rejects.toThrow(/Plugin "backdate" changed occurredAt/);
  });

  it("rejects undeclared actions with strictActions", async () => {
    const audit = opentrail({ database: memoryAdapter(), actions, strictActions: true, onError: "throw" });
    // biome-ignore lint/suspicious/noExplicitAny: testing the runtime check
    await expect(audit.log({ action: "report.generated" } as any)).rejects.toThrow(/not declared/);
    await expect(audit.log({ action: "user.signed_in" })).resolves.not.toBeNull();
  });

  it("rejects bad action names in defineActions", () => {
    expect(() => defineActions({ "Invoice Updated": {} })).toThrow(OpentrailError);
  });
});

describe("query", () => {
  async function seeded(count: number) {
    const audit = opentrail({ database: memoryAdapter(), actions });
    for (let i = 0; i < count; i++) {
      await audit.log({
        action: i % 2 ? "invoice.paid" : "invoice.updated",
        target: { type: "invoice", id: `inv_${i % 3}` },
        actor: { type: "user", id: `u${i % 2}` },
        organizationId: i % 4 === 0 ? "org_a" : "org_b",
      });
    }
    return audit;
  }

  it("pages newest first with an opaque cursor", async () => {
    const audit = await seeded(30);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await audit.query(cursor ? { limit: 7, cursor } : { limit: 7 });
      seen.push(...page.events.map((e) => e.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(5);
    expect(seen).toHaveLength(30);
    expect([...seen].sort().reverse()).toEqual(seen);
  });

  it("filters by target, actor, action and organization", async () => {
    const audit = await seeded(12);
    const byTarget = await audit.query({ target: { type: "invoice", id: "inv_0" } });
    expect(byTarget.events.every((e) => e.target?.id === "inv_0")).toBe(true);
    expect(byTarget.events).toHaveLength(4);
    const byActor = await audit.query({ actor: { id: "u1" }, action: "invoice.paid" });
    expect(byActor.events).toHaveLength(6);
    const byOrg = await audit.query({ organizationId: "org_a", action: ["invoice.updated", "invoice.paid"] });
    expect(byOrg.events).toHaveLength(3);
  });

  it("filters by whom the actor acted for", async () => {
    const audit = opentrail({ database: memoryAdapter(), actions });
    const agent = await audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "u1" },
      target: { type: "invoice", id: "inv_1" },
    });
    await audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "u1" },
      target: { type: "invoice", id: "inv_2" },
    });
    expect((await audit.query({ onBehalfOf: "u1" })).events.map((e) => e.id)).toEqual([agent?.id]);
    expect((await audit.query({ onBehalfOf: "U1" })).events).toEqual([]);
    await expect(audit.query({ onBehalfOf: "" })).rejects.toMatchObject({ code: "INVALID_QUERY" });
  });

  it("reads a person's activity, what they did and what was done for them, in pages without gaps", async () => {
    const audit = opentrail({ database: memoryAdapter(), actions });
    const theirs: string[] = [];
    for (let i = 0; i < 23; i++) {
      // Their own events, an agent's and an admin's for them, and other people's, interleaved.
      const actor =
        i % 4 === 0
          ? { type: "user" as const, id: "u1" }
          : i % 4 === 1
            ? { type: "agent" as const, id: "agent_1", onBehalfOf: "u1" }
            : i % 4 === 2
              ? { type: "user" as const, id: "admin_1", onBehalfOf: "u1" }
              : { type: "user" as const, id: "u2" };
      const e = await audit.log({ action: "invoice.paid", actor, target: { type: "invoice", id: `inv_${i}` } });
      if (i % 4 !== 3) theirs.unshift(e?.id as string);
    }
    // One they did for themselves, on their own behalf, appears once.
    const both = await audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "u1", onBehalfOf: "u1" },
      target: { type: "invoice", id: "inv_both" },
    });
    theirs.unshift(both?.id as string);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await audit.query({
        actor: { id: "u1", includeOnBehalfOf: true },
        limit: 4,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.events.length).toBeLessThanOrEqual(4);
      seen.push(...page.events.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(theirs);
    // The actor's type applies to what they did themselves: u1 is never an agent, so only what was done for them.
    const asAgent = await audit.query({ actor: { id: "u1", type: "agent", includeOnBehalfOf: true }, limit: 100 });
    expect(asAgent.events.map((e) => e.actor.onBehalfOf)).toEqual(Array(13).fill("u1"));
    // With other filters, both halves keep them.
    const one = await audit.query({
      actor: { id: "u1", includeOnBehalfOf: true },
      target: { type: "invoice", id: "inv_5" },
    });
    expect(one.events.map((e) => e.actor.id)).toEqual(["agent_1"]);
  });

  it("caps the limit at 100 and defaults to 50", async () => {
    const audit = await seeded(120);
    expect((await audit.query()).events).toHaveLength(50);
    expect((await audit.query({ limit: 500 })).events).toHaveLength(100);
  });

  it("refuses an organizationId that is undefined, which would read every organization", async () => {
    const audit = await seeded(1);
    const session: { activeOrganizationId?: string } = {};
    const query = { organizationId: session.activeOrganizationId };
    await expect(audit.query(query)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      message: expect.stringContaining("leave organizationId out to read every organization"),
    });
    await expect(audit.query({ organizationId: null as never })).rejects.toMatchObject({ code: "INVALID_QUERY" });
    await expect(audit.query({ organizationId: "" })).rejects.toMatchObject({ code: "INVALID_QUERY" });
    expect((await audit.query({})).events).toHaveLength(1);
  });

  it("rejects a bad limit or cursor", async () => {
    const audit = await seeded(1);
    await expect(audit.query({ limit: 0 })).rejects.toThrow(OpentrailError);
    await expect(audit.query({ limit: 1.5 })).rejects.toThrow(OpentrailError);
    await expect(audit.query({ cursor: "nope" })).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  });

  it("get returns null for unknown or malformed ids", async () => {
    const audit = await seeded(1);
    expect(await audit.get("nope")).toBeNull();
    expect(await audit.get("01900000-0000-7000-8000-000000000000")).toBeNull();
  });
});
