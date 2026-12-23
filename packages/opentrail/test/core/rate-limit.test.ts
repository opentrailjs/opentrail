import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import type { PluginRateLimitRule, RateLimitOptions, RateLimitStorage, TrustedOrigins } from "../../src/index";
import { toNodeHandler } from "../../src/node";
import { type OpentrailOptions, opentrail } from "../../src/opentrail";
import { memoryStore } from "../../src/rate-limit";
import { opentrailSchema, rateLimitTable } from "../../src/schema";
import { checkDeleteRow, checkSharedCount, pingPlugin } from "./rate-limit-checks";

const APP = "http://app.test/api/audit";

function setup(options: Partial<OpentrailOptions> = {}) {
  const database = memoryAdapter();
  const audit = opentrail({
    database,
    authorize: () => ({ all: true }),
    logger: { warn: vi.fn() },
    plugins: [
      {
        id: "stats",
        endpoints: {
          one: { path: "/stats/:id", handler: ({ params }) => params },
          ping: { method: "POST", path: "/ping", handler: () => "pong" },
        },
      },
    ],
    ...options,
  });
  return { audit, database };
}

/** A request from `ip`, as the proxy in front of the app reports it. */
const from = (ip: string | undefined, path = "/feed", init: RequestInit = {}) =>
  new Request(`${APP}${path}`, { ...init, headers: { ...(ip ? { "x-forwarded-for": ip } : {}), ...init.headers } });

async function statuses(audit: { handler(r: Request): Promise<Response> }, make: () => Request, n: number) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await audit.handler(make())).status);
  return out;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("rate limiting", () => {
  it("is on in production and off otherwise, as in Better Auth, at 100 requests in 10 seconds", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const prod = setup().audit;
    const seen = await statuses(prod, () => from("203.0.113.5"), 101);
    expect(seen.slice(0, 100).every((s) => s === 200)).toBe(true);
    expect(seen[100]).toBe(429);

    vi.stubEnv("NODE_ENV", "development");
    const dev = setup().audit;
    expect((await statuses(dev, () => from("203.0.113.5"), 101)).every((s) => s === 200)).toBe(true);
    const on = setup({ rateLimit: { enabled: true, max: 2 } }).audit;
    expect(await statuses(on, () => from("203.0.113.5"), 3)).toEqual([200, 200, 429]);
  });

  it("answers 429 with Retry-After and X-Retry-After, in the handler's error shape", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T10:00:00Z") });
    const { audit } = setup({ rateLimit: { enabled: true, window: 10, max: 1 } });
    await audit.handler(from("203.0.113.5"));
    vi.setSystemTime(new Date("2026-12-17T10:00:03Z"));
    const res = await audit.handler(from("203.0.113.5"));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(res.headers.get("x-retry-after")).toBe("7");
    expect(await res.json()).toEqual({
      error: { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." },
    });
  });

  it("counts each IP and route in a fixed window, so a steady client under the limit is never stopped", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T10:00:00Z") });
    const { audit } = setup({ rateLimit: { enabled: true, window: 10, max: 3 } });
    expect(await statuses(audit, () => from("203.0.113.5"), 4)).toEqual([200, 200, 200, 429]);
    // Another IP, and another route, have their own counts.
    expect((await audit.handler(from("203.0.113.6"))).status).toBe(200);
    expect((await audit.handler(from("203.0.113.5", "/actions"))).status).toBe(200);
    // One route whatever its parameters: asking for other ids doesn't get around the limit.
    const ids = ["a", "b", "c", "d"];
    const byId = [];
    for (const id of ids) byId.push((await audit.handler(from("203.0.113.5", `/stats/${id}`))).status);
    expect(byId).toEqual([200, 200, 200, 429]);
    // A new window starts ten seconds after the first request of the last one.
    vi.setSystemTime(new Date("2026-12-17T10:00:10Z"));
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(200);

    // One request every 9 seconds, two in a window at most: never limited, however long it goes on.
    const steady = setup({ rateLimit: { enabled: true, window: 10, max: 3 } }).audit;
    for (let i = 0; i < 40; i++) {
      vi.setSystemTime(new Date(Date.parse("2026-12-17T11:00:00Z") + i * 9000));
      expect((await steady.handler(from("203.0.113.9"))).status).toBe(200);
    }
  });

  it("groups IPv6 addresses by /64, and reads an IPv4 address written as IPv6 as IPv4", async () => {
    const { audit } = setup({ rateLimit: { enabled: true, max: 1 } });
    expect((await audit.handler(from("2001:db8:1:2::1"))).status).toBe(200);
    expect((await audit.handler(from("2001:db8:1:2:ffff::9"))).status).toBe(429);
    expect((await audit.handler(from("2001:db8:1:3::1"))).status).toBe(200);
    expect((await audit.handler(from("198.51.100.7"))).status).toBe(200);
    expect((await audit.handler(from("::ffff:198.51.100.7"))).status).toBe(429);
  });

  it("applies customRules by path, with * for any part, false to turn off, or a function", async () => {
    const seen: string[] = [];
    const { audit } = setup({
      rateLimit: {
        enabled: true,
        max: 100,
        customRules: {
          "/actions": { window: 60, max: 1 },
          "/stats/*": { window: 60, max: 2 },
          "/feed": false,
          "/ping": async (request, current) => {
            seen.push(`${request.method} ${current.max}`);
            return { window: current.window, max: 1 };
          },
        },
      },
    });
    expect(await statuses(audit, () => from("203.0.113.5", "/actions"), 2)).toEqual([200, 429]);
    expect(await statuses(audit, () => from("203.0.113.5", "/stats/x"), 3)).toEqual([200, 200, 429]);
    expect((await statuses(audit, () => from("203.0.113.5"), 150)).every((s) => s === 200)).toBe(true);
    expect(await statuses(audit, () => from("203.0.113.5", "/ping", { method: "POST" }), 2)).toEqual([200, 429]);
    expect(seen).toEqual(["POST 100", "POST 100"]);
  });

  it("limits exports more tightly by default: 10 a minute", async () => {
    const { audit } = setup({ rateLimit: { enabled: true } });
    const seen = await statuses(audit, () => from("203.0.113.5", "/export"), 11);
    expect(seen.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(seen[10]).toBe(429);
  });

  it("drops the oldest count to make room for a new client once it holds as many as it keeps", async () => {
    const store = memoryStore(3);
    const allowed = async (key: string) => (await store.consume(key, { window: 60, max: 1 })).allowed;
    for (const key of ["a", "b", "c"]) expect(await allowed(key)).toBe(true);
    // A client it knows takes no room.
    expect(await allowed("a")).toBe(false);
    expect(await allowed("d")).toBe(true);
    expect([await allowed("b"), await allowed("c"), await allowed("d")]).toEqual([false, false, false]);
    expect(await allowed("a")).toBe(true);
  });

  it("asks customStorage, with the key and the rule", async () => {
    const consume = vi.fn(async (_key: string, rule: { window: number; max: number }) => ({
      allowed: rule.max > 1,
      retryAfter: 5,
    }));
    const { audit } = setup({ rateLimit: { enabled: true, customStorage: { consume } } });
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(200);
    expect(consume).toHaveBeenCalledWith(expect.stringContaining("203.0.113.5"), { window: 10, max: 100 });
    expect(consume.mock.calls[0]?.[0]).toContain("/feed");
    const limited = setup({ rateLimit: { enabled: true, max: 1, customStorage: { consume } } }).audit;
    const res = await limited.handler(from("203.0.113.5"));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  it("shares one count among requests with no IP, and says so once", async () => {
    const { audit } = setup({ rateLimit: { enabled: true, max: 2 } });
    expect(await statuses(audit, () => from(undefined), 3)).toEqual([200, 200, 429]);
    const warn = audit.options.logger?.warn as ReturnType<typeof vi.fn>;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("no client IP");
  });

  it("doesn't count OPTIONS", async () => {
    const { audit } = setup({ rateLimit: { enabled: true, max: 1 } });
    const options = () => from("203.0.113.5", "/feed", { method: "OPTIONS" });
    expect(await statuses(audit, options, 3)).toEqual([204, 204, 204]);
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(200);
  });

  it("exports its types, and the origin type, from opentrail", () => {
    const customStorage: RateLimitStorage = { consume: async () => ({ allowed: true, retryAfter: null }) };
    const options: RateLimitOptions = { customStorage, customRules: { "/feed": false } };
    const rule: PluginRateLimitRule = { pathMatcher: (path) => path === "/stats", window: 60, max: 5 };
    const trusted: TrustedOrigins = ["https://admin.example.com"];
    expect(() => opentrail({ database: memoryAdapter(), rateLimit: options, trustedOrigins: trusted })).not.toThrow();
    expect(rule.pathMatcher("/stats")).toBe(true);
  });

  it("refuses rateLimit options that make no sense", () => {
    const database = memoryAdapter();
    expect(() => opentrail({ database, rateLimit: { window: 0 } })).toThrow(/rateLimit.window/);
    expect(() => opentrail({ database, rateLimit: { max: 1.5 } })).toThrow(/rateLimit.max/);
    expect(() => opentrail({ database, rateLimit: { storage: "redis" as never } })).toThrow(/rateLimit.storage/);
    expect(() => opentrail({ database, rateLimit: { customRules: { "/x": { window: 1, max: 0 } } } })).toThrow(
      /rateLimit.customRules/,
    );
  });
});

describe("the client IP from a Node server", () => {
  const closers: Server[] = [];
  afterEach(async () => {
    for (const server of closers.splice(0)) await new Promise((r) => server.close(r));
  });

  async function serve(audit: Parameters<typeof toNodeHandler>[0]) {
    const server = createServer(toNodeHandler(audit));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/audit`;
  }

  it("limits by the socket's address, which a client can't change with headers", async () => {
    const { audit } = setup({ rateLimit: { enabled: true, max: 2 } });
    const base = await serve(audit);
    const seen = [];
    for (const ip of ["10.0.0.1", "10.0.0.2", "10.0.0.3"]) {
      seen.push((await fetch(`${base}/feed`, { headers: { "x-forwarded-for": ip } })).status);
    }
    expect(seen).toEqual([200, 200, 429]);
  });

  it("records it on the export event", async () => {
    const { audit } = setup();
    await audit.log({ action: "invoice.created" });
    const base = await serve(audit);
    expect((await fetch(`${base}/export`)).status).toBe(200);
    const { events } = await audit.query({ action: "audit_log.exported" });
    expect(events[0]?.context?.ip).toBe("127.0.0.1");
  });
});

describe("rate limit counts in the database", () => {
  const TABLE = "audit_rate_limit";
  const options = (extra: Partial<RateLimitOptions> = {}) => ({
    rateLimit: { enabled: true, storage: "database" as const, ...extra },
    authorize: () => ({ all: true as const }),
    plugins: [pingPlugin],
    logger: { warn: vi.fn() },
  });
  const rows = (database: ReturnType<typeof memoryAdapter>) => [...(database.tables.get(TABLE)?.values() ?? [])];

  it("adds the audit_rate_limit table to the schema, or the one tableName names", () => {
    expect(opentrailSchema({ rateLimit: { storage: "database" } }).tables).toEqual({ [TABLE]: rateLimitTable() });
    expect(Object.keys(opentrailSchema({ rateLimit: { storage: "database", tableName: "rl" } }).tables)).toEqual([
      "rl",
    ]);
    expect(opentrailSchema({ rateLimit: { storage: "memory" } }).tables).toEqual({});
    expect(rateLimitTable()).toEqual({
      primaryKey: "key",
      fields: {
        key: { type: "string", required: true },
        count: { type: "number", required: true },
        resetAt: { type: "date", required: true },
        token: { type: "string" },
      },
    });
  });

  it("counts every server's requests together", async () => {
    const database = memoryAdapter();
    const one = opentrail({ database, ...options({ max: 3 }) });
    const two = opentrail({ database, ...options({ max: 3 }) });
    const seen = [];
    for (const audit of [one, two, one, two]) seen.push((await audit.handler(from("203.0.113.5"))).status);
    expect(seen).toEqual([200, 200, 200, 429]);
    expect(rows(database)).toEqual([
      { key: "203.0.113.5|/feed", count: 3, resetAt: expect.any(Date), token: expect.any(String) },
    ]);
    // A changed rule takes the stored count as it is.
    expect((await opentrail({ database, ...options({ max: 4 }) }).handler(from("203.0.113.5"))).status).toBe(200);
  });

  it("starts a new window when the last one has ended, with Retry-After until then", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T10:00:00Z") });
    const database = memoryAdapter();
    const audit = opentrail({ database, ...options({ window: 10, max: 1 }) });
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-17T10:00:04Z"));
    const limited = await audit.handler(from("203.0.113.5"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("6");
    vi.setSystemTime(new Date("2026-12-17T10:00:10Z"));
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(200);
    expect(rows(database)[0]).toMatchObject({ count: 1, resetAt: new Date("2026-12-17T10:00:20Z") });
  });

  it("drops the counts of windows that have ended, a few at a time", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T10:00:00Z") });
    const database = memoryAdapter();
    const audit = opentrail({ database, ...options({ window: 1, max: 1000 }) });
    for (let i = 0; i < 150; i++) await audit.handler(from(`198.51.100.${i}`));
    expect(rows(database)).toHaveLength(150);
    vi.setSystemTime(new Date("2026-12-17T10:00:02Z"));
    for (let i = 0; i < 400; i++) await audit.handler(from("203.0.113.5"));
    await vi.waitFor(() => expect(rows(database).map((r) => r.key)).toEqual(["203.0.113.5|/feed"]));
  });

  it("keeps a key short enough for any database, however long the route", async () => {
    const database = memoryAdapter();
    const path = `/${"long-part/".repeat(40)}end`;
    const audit = opentrail({
      database,
      ...options(),
      plugins: [{ id: "long", endpoints: { long: { path, handler: () => "ok" } } }],
    });
    expect((await audit.handler(from("2001:db8:1:2::1", path))).status).toBe(200);
    const [row] = rows(database);
    expect(String(row?.key).length).toBeLessThanOrEqual(255);
    expect(row?.key).toMatch(/^2001:0db8:0001:0002::\/64\|#[0-9a-f]{64}$/);
  });

  it("needs an adapter that can count", () => {
    const database = memoryAdapter();
    delete (database as { deleteRow?: unknown }).deleteRow;
    expect(() => opentrail({ database, ...options() })).toThrow(
      /can't keep rate limit counts: it needs getRow, insertRow, updateRow, deleteRow and readRows/,
    );
    expect(() => opentrail({ database: memoryAdapter(), ...options({ tableName: "bad name" }) })).toThrow(/bad name/);
  });

  it("deleteRow removes a row only while a field still holds the value", async () => {
    const database = memoryAdapter();
    opentrail({ database, ...options() });
    await checkDeleteRow(database, TABLE);
  });

  it("gives up with 429, and says why once, when it can't read back the count it wrote", async () => {
    // As reads that go to a replica which lags behind.
    const database = memoryAdapter();
    const getRow = vi.fn(async () => null);
    const opts = options();
    const audit = opentrail({ database: { ...database, getRow }, ...opts });
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(429);
    expect((await audit.handler(from("203.0.113.5"))).status).toBe(429);
    expect(getRow.mock.calls.length).toBeLessThanOrEqual(40);
    expect(opts.logger.warn.mock.calls.map(([m]) => m)).toEqual([expect.stringContaining("couldn't read back")]);
  });

  it("lets exactly max requests through when two servers count at once", async () => {
    const database = memoryAdapter();
    await checkSharedCount((o) => opentrail({ database, ...o }), TABLE);
  });
});
