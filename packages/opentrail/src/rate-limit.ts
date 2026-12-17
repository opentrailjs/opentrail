import { bridgedIp } from "./client-ip";
import type { Logger } from "./plugin";
import type { RateLimitOptions, RateLimitRule, RateLimitStorage } from "./rate-limit-config";
import { ipBytes, readClientIp } from "./request";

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
function memoryStore(): RateLimitStorage {
  const counts = new Map<string, { count: number; until: number }>();
  let calls = 0;
  const sweep = (now: number) => {
    for (const [key, entry] of counts) if (entry.until <= now) counts.delete(key);
    // Still full: drop the oldest windows, first in the map.
    for (const key of counts.keys()) {
      if (counts.size < MEMORY_KEYS) break;
      counts.delete(key);
    }
  };
  return {
    async consume(key, rule) {
      const now = Date.now();
      if (++calls % 1000 === 0 || counts.size >= MEMORY_KEYS) sweep(now);
      const entry = counts.get(key);
      if (!entry || entry.until <= now) {
        counts.delete(key);
        counts.set(key, { count: 1, until: now + rule.window * 1000 });
        return { allowed: true, retryAfter: null };
      }
      if (entry.count >= rule.max) return { allowed: false, retryAfter: (entry.until - now) / 1000 };
      entry.count++;
      return { allowed: true, retryAfter: null };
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
export function createRateLimiter(options: RateLimitOptions | undefined, logger: Logger): RateLimiter | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (!(options?.enabled ?? env?.NODE_ENV === "production")) return undefined;
  const base: RateLimitRule = { window: options?.window ?? 10, max: options?.max ?? 100 };
  const store = options?.customStorage ?? memoryStore();
  const custom = Object.entries(options?.customRules ?? {}).map(([key, rule]) => ({ test: pathPattern(key), rule }));
  let warned = false;

  async function ruleFor(request: Request, path: string): Promise<RateLimitRule | false> {
    let rule: RateLimitRule = BUILT_IN[path] ?? base;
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
        "[opentrail] The rate limit found no client IP, so requests without one share a count. Mount the handler with toNodeHandler or toFastifyHandler, or set rateLimit.clientIp to the header your proxy sets.",
      );
    }
    const { allowed, retryAfter } = await store.consume(`${ip ?? "unknown"}|${route}`, rule);
    if (allowed) return undefined;
    const seconds = String(Math.max(1, Math.ceil(retryAfter ?? rule.window)));
    return Response.json(
      { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." } },
      { status: 429, headers: { "retry-after": seconds, "x-retry-after": seconds } },
    );
  };
}
