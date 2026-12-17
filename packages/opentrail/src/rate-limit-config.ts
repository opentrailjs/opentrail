import { OpentrailError } from "./errors";
import type { ClientIp } from "./request";
import type { ColumnNames, RateLimitField } from "./schema";
import type { OpentrailAdapter } from "./types";

/** How many requests a client may make to a route in a window. */
export interface RateLimitRule {
  /** Seconds. */
  window: number;
  max: number;
}

/**
 * A rule for one path, relative to `basePath`: a rule, `false` for no limit,
 * or a function of the request that returns either. A function that returns
 * nothing keeps the rule that would apply without it.
 */
export type RateLimitCustomRule =
  | RateLimitRule
  | false
  | ((
      request: Request,
      current: RateLimitRule,
    ) => RateLimitRule | false | null | undefined | Promise<RateLimitRule | false | null | undefined>);

/** A plugin's rule: the limit for the paths `pathMatcher` takes, relative to `basePath`. */
export interface PluginRateLimitRule extends RateLimitRule {
  pathMatcher(path: string): boolean;
}

/** A store of your own, such as Redis: one atomic call per request. */
export interface RateLimitStorage {
  consume(key: string, rule: RateLimitRule): Promise<{ allowed: boolean; retryAfter: number | null }>;
}

/** `audit.handler`'s rate limit, as Better Auth's. */
export interface RateLimitOptions {
  /** Default: on when `NODE_ENV` is `"production"`, off otherwise. */
  enabled?: boolean;
  /** Seconds. Default 10. */
  window?: number;
  /** Requests per window, for each client IP and route. Default 100. */
  max?: number;
  /**
   * Where the counts are kept. `"memory"` (the default) counts on each
   * server on its own; `"database"` counts every server's requests together,
   * in the `audit_rate_limit` table that `opentrail generate` adds.
   */
  storage?: "memory" | "database";
  /** The table with `storage: "database"`. Default `"audit_rate_limit"`. */
  tableName?: string;
  /** Renamed columns of that table, by field name, as Better Auth's `rateLimit.fields`. */
  fields?: ColumnNames<RateLimitField>;
  /** Your own store, used instead of `storage`. */
  customStorage?: RateLimitStorage;
  /**
   * Rules by path, relative to `basePath`: `"/export"`, `"/stats/*"` (`*`
   * is one part of the path, `**` any number). The first key that matches wins.
   */
  customRules?: Record<string, RateLimitCustomRule>;
  /**
   * How the client IP is read from the headers. Default: the address
   * `toNodeHandler` or `toFastifyHandler` got from the server, else
   * `x-forwarded-for`, one hop from the right, as the framework helpers read it.
   */
  clientIp?: ClientIp;
}

function badRule(where: string, rule: unknown): void {
  if (rule === false || typeof rule === "function") return;
  const r = rule as Partial<RateLimitRule> | null;
  const ok =
    typeof r === "object" &&
    r !== null &&
    typeof r.window === "number" &&
    r.window > 0 &&
    Number.isFinite(r.window) &&
    Number.isInteger(r.max) &&
    (r.max as number) >= 1;
  if (!ok) {
    throw new OpentrailError(
      "CONFIG",
      `${where} must be { window, max }, with window in seconds above 0 and max a whole number of 1 or more, false, or a function.`,
    );
  }
}

/** Checks `rateLimit` when `opentrail()` starts. */
export function checkRateLimitOptions(options: RateLimitOptions | undefined): void {
  if (options === undefined) return;
  if (typeof options !== "object" || options === null) {
    throw new OpentrailError("CONFIG", "rateLimit must be an object.");
  }
  const { window, max, storage, customStorage, customRules } = options;
  if (window !== undefined && !(typeof window === "number" && window > 0 && Number.isFinite(window))) {
    throw new OpentrailError("CONFIG", "rateLimit.window is in seconds and must be above 0.");
  }
  if (max !== undefined && !(Number.isInteger(max) && max >= 1)) {
    throw new OpentrailError("CONFIG", "rateLimit.max must be a whole number of 1 or more.");
  }
  if (storage !== undefined && storage !== "memory" && storage !== "database") {
    throw new OpentrailError("CONFIG", 'rateLimit.storage must be "memory" or "database", or use customStorage.');
  }
  if (customStorage !== undefined && typeof customStorage?.consume !== "function") {
    throw new OpentrailError("CONFIG", "rateLimit.customStorage needs a consume(key, rule) function.");
  }
  for (const [path, rule] of Object.entries(customRules ?? {})) badRule(`rateLimit.customRules["${path}"]`, rule);
}

/** With `storage: "database"`, the adapter must be able to count: checked when `opentrail()` starts. */
export function checkRateLimitAdapter(options: RateLimitOptions | undefined, adapter: OpentrailAdapter): void {
  if (options?.storage !== "database" || options.customStorage) return;
  const a = adapter;
  if (!a.getRow || !a.insertRow || !a.updateRow || !a.deleteRow || !a.readRows) {
    throw new OpentrailError(
      "CONFIG",
      `The "${a.id}" adapter can't keep rate limit counts: it needs getRow, insertRow, updateRow, deleteRow and readRows. Use storage: "memory" or customStorage.`,
    );
  }
}

/** Checks the plugins' `rateLimit` rules when `opentrail()` starts. */
export function checkPluginRateLimits(plugins: readonly { id: string; rateLimit?: unknown }[]): void {
  for (const { id, rateLimit } of plugins) {
    if (rateLimit === undefined) continue;
    if (!Array.isArray(rateLimit)) {
      throw new OpentrailError("CONFIG", `Plugin "${id}": rateLimit must be a list of { pathMatcher, window, max }.`);
    }
    rateLimit.forEach((rule: Partial<PluginRateLimitRule> | null, i) => {
      const ok =
        typeof rule?.pathMatcher === "function" &&
        typeof rule.window === "number" &&
        rule.window > 0 &&
        Number.isFinite(rule.window) &&
        Number.isInteger(rule.max) &&
        (rule.max as number) >= 1;
      if (!ok) {
        throw new OpentrailError(
          "CONFIG",
          `Plugin "${id}": rateLimit[${i}] needs a pathMatcher function, a window in seconds above 0 and a max of 1 or more, a whole number.`,
        );
      }
    });
  }
}
