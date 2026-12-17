import { expect } from "vitest";
import type { OpentrailAdapter, OpentrailOptions } from "../../src/index";

/** A plugin with a route that reads nothing, so the checks measure the rate limit alone. */
export const pingPlugin = {
  id: "ping",
  endpoints: { ping: { method: "POST" as const, path: "/ping", handler: () => "pong" } },
};

/** What the checks pass to make an instance on the adapter under test, as one server would. */
export type MakeAudit = (options: Pick<OpentrailOptions, "rateLimit" | "plugins" | "authorize" | "logger">) => {
  handler(request: Request): Promise<Response>;
};

/**
 * `deleteRow` on the rate limit table, the way its sweep uses it: the row
 * goes only while `token` still holds the value given, or is empty when that value is `null`.
 */
export async function checkDeleteRow(adapter: OpentrailAdapter, table: string): Promise<void> {
  expect(adapter.deleteRow).toBeTypeOf("function");
  const row = (key: string, token: string | null) => ({
    key,
    count: 3,
    resetAt: new Date("2026-12-17T10:00:10.123Z"),
    token,
  });
  await adapter.insertRow?.(table, row("203.0.113.5|/feed", "one"));
  await adapter.insertRow?.(table, row("203.0.113.6|/feed", null));
  const where = (equals: string | null) => ({ where: { field: "token", equals } });
  // Another server counted a request since: the token it read is gone.
  expect(await adapter.deleteRow?.(table, "203.0.113.5|/feed", where("two"))).toBe(false);
  expect(await adapter.deleteRow?.(table, "203.0.113.5|/feed", where(null))).toBe(false);
  expect(await adapter.getRow?.(table, "203.0.113.5|/feed")).toMatchObject({ count: 3, token: "one" });
  expect(await adapter.deleteRow?.(table, "203.0.113.5|/feed", where("one"))).toBe(true);
  expect(await adapter.getRow?.(table, "203.0.113.5|/feed")).toBeNull();
  expect(await adapter.deleteRow?.(table, "203.0.113.5|/feed", where("one"))).toBe(false);
  // An empty field matches null, and only null.
  expect(await adapter.deleteRow?.(table, "203.0.113.6|/feed", where("one"))).toBe(false);
  expect(await adapter.deleteRow?.(table, "203.0.113.6|/feed", where(null))).toBe(true);
  expect(await adapter.deleteRow?.(table, "missing", where(null))).toBe(false);
}

/**
 * Two servers counting the same client at the same moment, in the database:
 * exactly `max` requests get through, none lost to a race, none counted twice.
 */
export async function checkSharedCount(make: MakeAudit, table: string): Promise<void> {
  const options = {
    rateLimit: { enabled: true, storage: "database" as const, tableName: table, window: 60, max: 10 },
    plugins: [pingPlugin],
    authorize: () => ({ all: true as const }),
    logger: { warn: () => {} },
  };
  const servers = [make(options), make(options)];
  const ping = (i: number) =>
    (servers[i % 2] as (typeof servers)[number]).handler(
      new Request("http://app.test/api/audit/ping", { method: "POST", headers: { "x-forwarded-for": "203.0.113.7" } }),
    );
  const statuses = (await Promise.all(Array.from({ length: 24 }, (_, i) => ping(i)))).map((r) => r.status);
  expect(statuses.filter((s) => s === 200)).toHaveLength(10);
  expect(statuses.filter((s) => s === 429)).toHaveLength(14);
  // Another client has its own count.
  const other = await (servers[0] as (typeof servers)[number]).handler(
    new Request("http://app.test/api/audit/ping", { method: "POST", headers: { "x-forwarded-for": "203.0.113.8" } }),
  );
  expect(other.status).toBe(200);
}
