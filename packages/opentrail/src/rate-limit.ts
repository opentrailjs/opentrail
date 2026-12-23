import { bridgedIp } from "./client-ip";
import { BASE_ERROR_CODES } from "./error-codes";
import type { Logger } from "./plugin";
import type { PluginRateLimitRule, RateLimitOptions, RateLimitRule, RateLimitStorage } from "./rate-limit-config";
import { ipBytes, readClientIp } from "./request";
import { DEFAULT_RATE_LIMIT_TABLE } from "./schema";
import type { OpentrailAdapter } from "./types";

/** Rules the handler always has: an export reads up to 10,000 events, so fewer are allowed. */
const BUILT_IN: Record<string, RateLimitRule> = { "/export": { window: 60, max: 10 } };

/** Most counts the memory store keeps before it drops the oldest. */
const MEMORY_KEYS = 100_000;

/** `*` is one part of a path, `**` any number of parts. */
function pathPattern(key: string): RegExp {
  const source = key
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]+" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`);
}

/**
 * Counts in memory, in a fixed window from each key's first request: a
 * client that stays under the limit is never stopped, however long it goes on.
 */
export function memoryStore(most = MEMORY_KEYS): RateLimitStorage {
  const counts = new Map<string, { count: number; until: number }>();
  let calls = 0;
  const sweep = (now: number) => {
    for (const [key, entry] of counts) if (entry.until <= now) counts.delete(key);
  };
  return {
    async consume(key, rule) {
      const now = Date.now();
      if (++calls % 1000 === 0) sweep(now);
      const entry = counts.get(key);
      if (!entry || entry.until <= now) {
        counts.delete(key);
        // Full: the oldest windows go, first in the map, 1% at a time so the next clients find room.
        // Looking through all of them for ended ones would make each new client cost more.
        if (counts.size >= most) {
          for (const oldest of counts.keys()) {
            if (counts.size < most * 0.99) break;
            counts.delete(oldest);
          }
        }
        counts.set(key, { count: 1, until: now + rule.window * 1000 });
        return { allowed: true, retryAfter: null };
      }
      if (entry.count >= rule.max) return { allowed: false, retryAfter: (entry.until - now) / 1000 };
      entry.count++;
      return { allowed: true, retryAfter: null };
    },
  };
}

/** Tries at a count that other requests from the same client keep changing first. */
const TRIES = 20;
/** The database store looks for ended windows once in this many requests... */
const SWEEP_EVERY = 100;
/** ...this many rows at a time, from where it stopped. */
const SWEEP_ROWS = 100;
/** The longest key every database takes as a primary key. */
const MAX_KEY = 255;

const ALLOWED = { allowed: true, retryAfter: null } as const;

/** A key the database takes: a route too long for one is kept by its SHA-256. */
async function storedKey(ip: string, route: string): Promise<string> {
  const key = `${ip}|${route}`;
  if (key.length <= MAX_KEY) return key;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(route)));
  return `${ip}|#${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

type CountingAdapter = Required<
  Pick<OpentrailAdapter, "getRow" | "insertRow" | "updateRow" | "deleteRow" | "readRows">
>;

/**
 * Counts in a table, shared by every server. Each change is a conditional
 * write on the row's `token`, new on every write: when another server wrote
 * first, the count is read again, so no request is lost or counted twice.
 */
function databaseStore(adapter: CountingAdapter, table: string, logger: Logger): RateLimitStorage {
  let calls = 0;
  let cursor: string | undefined;
  let sweeping = false;
  let warned = false;
  let warnedUnseen = false;

  /** Drops the counts of ended windows in the next rows, unless a request counted on since. */
  async function sweep(): Promise<void> {
    const rows = await adapter.readRows(table, { after: cursor, limit: SWEEP_ROWS });
    const now = Date.now();
    for (const row of rows) {
      if ((row.resetAt as Date).getTime() > now) continue;
      const token = (row.token as string | null | undefined) ?? null;
      await adapter.deleteRow(table, row.key as string, { where: { field: "token", equals: token } });
    }
    cursor = rows.length < SWEEP_ROWS ? undefined : (rows.at(-1)?.key as string);
  }

  return {
    async consume(key, rule) {
      if (++calls % SWEEP_EVERY === 0 && !sweeping) {
        sweeping = true;
        sweep()
          .catch((error) => {
            if (warned) return;
            warned = true;
            logger.warn(
              `[opentrail] Couldn't drop ended rate limit counts from "${table}": ${(error as Error)?.message ?? error}`,
            );
          })
          .finally(() => {
            sweeping = false;
          });
      }
      const token = () => crypto.randomUUID();
      const window = () => new Date(Date.now() + rule.window * 1000);
      let unseen = false;
      for (let missed = 0; missed < TRIES; ) {
        const row = await adapter.getRow(table, key);
        if (!row) {
          // An empty count, counted on below like any other: when another server
          // made the row at the same moment, its row is kept and this one isn't.
          if (!unseen) await adapter.insertRow(table, { key, count: 0, resetAt: window(), token: token() });
          else await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 * missed));
          unseen = true;
          missed++;
          continue;
        }
        unseen = false;
        const now = Date.now();
        const resetAt = (row.resetAt as Date).getTime();
        const count = row.count as number;
        const where = { where: { field: "token", equals: (row.token as string | null | undefined) ?? null } };
        const next =
          resetAt <= now
            ? { count: 1, resetAt: window(), token: token() }
            : count < rule.max
              ? { count: count + 1, token: token() }
              : undefined;
        if (!next) return { allowed: false, retryAfter: (resetAt - now) / 1000 };
        if (await adapter.updateRow(table, key, next, where)) return ALLOWED;
        missed++;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 * missed));
      }
      if (unseen && !warnedUnseen) {
        warnedUnseen = true;
        logger.warn(
          `[opentrail] The rate limit couldn't read back a count it wrote to "${table}", so it refused the request. Give the adapter a connection that reads from the primary database, not from a replica.`,
        );
      }
      // Or other requests from this client changed the count first, every time: it is sending a great many at once.
      return { allowed: false, retryAfter: 1 };
    },
  };
}

/** The client a count belongs to: an IPv4 address, or an IPv6 address's /64. */
function clientKey(request: Request, options: RateLimitOptions | undefined): string | undefined {
  const raw = options?.clientIp
    ? readClientIp(request.headers, options.clientIp)
    : (bridgedIp(request) ?? readClientIp(request.headers, undefined));
  const bytes = raw ? ipBytes(raw) : undefined;
  if (!bytes) return undefined;
  if (bytes.length === 4) return bytes.join(".");
  const hex = bytes.slice(0, 8).map((b) => b.toString(16).padStart(2, "0"));
  return `${hex.join("").replace(/(.{4})(?!$)/g, "$1:")}::/64`;
}

export type RateLimiter = (request: Request, path: string, route: string) => Promise<Response | undefined>;

/**
 * The handler's rate limit, or `undefined` when it is off. `path` is the
 * request's path under `basePath`, which rules match; `route` the route it
 * reached (`/events/:id`), which counts are kept by, so changing a parameter
 * doesn't start a new count.
 */
export function createRateLimiter(
  options: RateLimitOptions | undefined,
  logger: Logger,
  database?: OpentrailAdapter,
  plugins: readonly { rateLimit?: readonly PluginRateLimitRule[] }[] = [],
): RateLimiter | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (!(options?.enabled ?? env?.NODE_ENV === "production")) return undefined;
  const base: RateLimitRule = { window: options?.window ?? 10, max: options?.max ?? 100 };
  const store =
    options?.customStorage ??
    (options?.storage === "database" && database
      ? databaseStore(database as CountingAdapter, options.tableName ?? DEFAULT_RATE_LIMIT_TABLE, logger)
      : memoryStore());
  const inDatabase = options?.storage === "database" && !options.customStorage;
  const custom = Object.entries(options?.customRules ?? {}).map(([key, rule]) => ({ test: pathPattern(key), rule }));
  let warned = false;

  async function ruleFor(request: Request, path: string): Promise<RateLimitRule | false> {
    let rule: RateLimitRule = BUILT_IN[path] ?? base;
    // The first plugin with a rule for the path, as Better Auth.
    for (const plugin of plugins) {
      const match = plugin.rateLimit?.find((r) => r.pathMatcher(path));
      if (match) {
        rule = { window: match.window, max: match.max };
        break;
      }
    }
    const match = custom.find((c) => c.test.test(path));
    if (!match) return rule;
    const chosen = typeof match.rule === "function" ? await match.rule(request, rule) : match.rule;
    if (chosen === false) return false;
    if (chosen) rule = chosen;
    return rule;
  }

  return async (request, path, route) => {
    const rule = await ruleFor(request, path);
    if (rule === false) return undefined;
    const ip = clientKey(request, options);
    if (!ip && !warned) {
      warned = true;
      logger.warn(
        "[opentrail] The rate limit found no client IP, so requests without one share a count. Mount the handler with toNodeHandler or toFastifyHandler, add opentrailHono before it, or set rateLimit.clientIp to the header your proxy sets.",
      );
    }
    const client = ip ?? "unknown";
    const key = inDatabase ? await storedKey(client, route) : `${client}|${route}`;
    const { allowed, retryAfter } = await store.consume(key, rule);
    if (allowed) return undefined;
    const seconds = String(Math.max(1, Math.ceil(retryAfter ?? rule.window)));
    return Response.json(
      { error: { code: "TOO_MANY_REQUESTS", message: BASE_ERROR_CODES.TOO_MANY_REQUESTS.message } },
      { status: 429, headers: { "retry-after": seconds, "x-retry-after": seconds } },
    );
  };
}
