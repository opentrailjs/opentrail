import type { RawError } from "./error-codes";
import type { OpentrailEndpoint } from "./handler";
import type { OpentrailOptions } from "./opentrail";
import type { PluginRateLimitRule } from "./rate-limit-config";
import type { AuditEvent, FieldDef, OpentrailAdapter, RequestContext, StoredEvent, TableDef } from "./types";

/** What plugins get to work with. */
export interface OpentrailContext {
  options: OpentrailOptions;
  adapter: OpentrailAdapter;
  /** The current request context, if any. */
  context(): RequestContext | undefined;
  logger: Logger;
  /**
   * A plugin by id, as Better Auth's `getPlugin`. Typed from
   * `OpentrailPluginRegistry` when the plugin's package adds itself there, or
   * by the type you give: `ctx.getPlugin<ReturnType<typeof stats>>("stats")`.
   */
  getPlugin<K extends keyof OpentrailPluginRegistry>(id: K): OpentrailPluginRegistry[K] | undefined;
  getPlugin<P extends OpentrailPlugin = OpentrailPlugin>(id: string): P | undefined;
  /** Whether a plugin with this id is in `plugins`. */
  hasPlugin(id: string): boolean;
}

/**
 * Plugins by id, for `getPlugin`'s types. A plugin's package adds itself:
 *
 * ```ts
 * declare module "opentrail" {
 *   interface OpentrailPluginRegistry {
 *     stats: ReturnType<typeof stats>;
 *   }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: plugin packages add to it by declaration merging.
export interface OpentrailPluginRegistry {}

export interface Logger {
  warn(message: string, ...args: unknown[]): void;
}

/**
 * Sends stored events somewhere else: a webhook, Kafka, a security tool.
 * `send` is never called from `log()`. `audit.deliver()` reads events from
 * the table after they commit and calls it with batches, oldest first.
 * Throw to have the batch sent again later, or throw `rejected(message)`
 * when the receiver refused it for good (see `onRejected`).
 */
export interface OpentrailSink {
  /**
   * Sends one batch. Delivery is at least once: the same event can arrive
   * twice, so receivers should drop an event id they have already seen.
   * `signal` aborts after `timeout`: pass it to `fetch`, for example.
   */
  send(events: AuditEvent[], info: { attempt: number; signal: AbortSignal }): Promise<void>;
  /** Most events per batch. Default 100. */
  batchSize?: number;
  /**
   * Holds a batch smaller than `batchSize` until its oldest event is this
   * old, so a quiet time sends a few full batches instead of many small ones.
   * The report counts the events held in `held`. Default `0`: send at once.
   */
  maxWait?: Duration;
  /**
   * How long one `send` may take. After that its `signal` aborts, and the
   * batch counts as failed and is sent again later. Default `"2m"`. `0` sets
   * no limit, for a `send` that limits its own requests.
   */
  timeout?: Duration;
  /**
   * Where a new sink starts: every event already in the table, or only
   * events from about now on. Default `"beginning"`.
   */
  startFrom?: "beginning" | "now";
  /**
   * Waits between tries after a failure: doubles from `base` up to `max`.
   * Default 1s and 5m. An error with a `retryAfter` (ms), for example from a
   * Retry-After header, waits at least that long.
   */
  retry?: { base?: Duration; max?: Duration };
  /**
   * What to do with an event the receiver refused for good (`send` threw an
   * error made with `rejected()`). Delivery first sends the batch again in
   * halves to find it. `"stop"` keeps trying that event, and the sink waits
   * on it; `"skip"` logs a warning, keeps a dead letter (see
   * `audit.deadLetters()`) and goes past it. Default `"stop"`.
   */
  onRejected?: "stop" | "skip";
}

/**
 * How a sink writes each event, for receivers that expect a standard shape.
 * `opentrail/formats` has OCSF and CloudEvents. Without one, sinks send the
 * event as Opentrail's own JSON.
 */
export interface EventFormat<T = unknown> {
  /** A short name, such as `"ocsf"`. */
  id: string;
  /** The media type of one formatted event, such as `"application/cloudevents+json"`. */
  contentType: string;
  /** Turns one event into the JSON value to send. */
  format(event: AuditEvent): T;
}

/** Milliseconds, or text such as `"500ms"`, `"5s"`, `"1m"`, `"1h"` or `"1d"`. */
export type Duration = number | `${number}${"ms" | "s" | "m" | "h" | "d"}`;

/** What `onRequest` returns: an answer, a changed request, or `undefined` to go on. */
export type OnRequestResult = { response: Response } | { request: Request } | undefined;

/** What `onResponse` returns: a changed response, or `undefined` to keep it. */
export type OnResponseResult = { response: Response } | undefined;

/**
 * A plain object with an id and optional hooks, like a Better Auth plugin.
 * Plugins run in the order they are listed.
 */
export interface OpentrailPlugin {
  id: string;
  /** Runs once, before the first event is written. */
  init?(ctx: OpentrailContext): void | Promise<void>;
  /**
   * Extra columns on the event table, added by the CLI. Set their values in
   * `event.fields`, for example in a `before` hook.
   */
  schema?: Record<string, FieldDef>;
  /** The plugin's own tables, by table name. The CLI creates them. */
  tables?: Record<string, TableDef>;
  /** Makes the plugin a sink: stored events are sent out by `audit.deliver()`. The plugin id names the sink. */
  sink?: OpentrailSink;
  hooks?: {
    /**
     * Runs before the write, in list order. Return a changed event, or `null`
     * to drop it. Returning nothing keeps the event you were given.
     */
    before?: (
      event: AuditEvent,
      ctx: OpentrailContext,
    ) => AuditEvent | null | undefined | Promise<AuditEvent | null | undefined>;
    /**
     * Runs after the write, even inside a transaction that may still roll
     * back. Errors are logged and never reach the caller. To send events
     * elsewhere reliably, use a `sink` instead.
     */
    after?: (events: StoredEvent[], ctx: OpentrailContext) => void | Promise<void>;
  };
  /** Routes served by `audit.handler`. Each one passes the app's `authorize` first. */
  endpoints?: Record<string, OpentrailEndpoint>;
  /**
   * Rate limit rules for paths under `basePath`, as Better Auth's: the first
   * plugin with a rule whose `pathMatcher` takes the path sets its limit,
   * over the built-in rules and under the app's `rateLimit.customRules`.
   */
  rateLimit?: readonly PluginRateLimitRule[];
  /**
   * Runs on each request to `audit.handler`, in plugin order: after the rate
   * limit, before the origin check and the route. Return `{ response }` to
   * answer in place of the handler (the plugins after this one don't run),
   * `{ request }` to change the request for the plugins after this one and
   * the route, or nothing.
   */
  onRequest?(
    request: Request,
    ctx: OpentrailContext,
  ): OnRequestResult | void | Promise<OnRequestResult> | Promise<void>;
  /**
   * Runs on each answer from the origin check and the routes, errors
   * included, in plugin order. Return `{ response }` to change it: the
   * plugins after this one see the change. A 429 from the rate limit and an
   * answer from `onRequest` don't come here, as in Better Auth.
   */
  onResponse?(
    response: Response,
    ctx: OpentrailContext,
  ): OnResponseResult | void | Promise<OnResponseResult> | Promise<void>;
  /**
   * The plugin's own options, as Better Auth's: other plugins and your code
   * read them with `getPlugin(id).options`, typed.
   */
  options?: Record<string, unknown>;
  /**
   * The error codes the plugin's routes answer with, made with
   * `defineErrorCodes`. `audit.$ERROR_CODES` has them, with the handler's own.
   */
  $ERROR_CODES?: Record<string, RawError>;
  /** Types the plugin adds to `audit.$Infer`, such as `{ Counts: {} as Counts }`. Types only. */
  $Infer?: Record<string, unknown>;
}

/**
 * Types a plugin without changing it, so plugin authors get autocomplete and
 * checks on every field.
 *
 * ```ts
 * export const region = (name: string) =>
 *   definePlugin({
 *     id: "region",
 *     hooks: { before: (event) => ({ ...event, metadata: { ...event.metadata, region: name } }) },
 *   });
 * ```
 */
export function definePlugin<const P extends OpentrailPlugin>(plugin: P): P {
  return plugin;
}

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** The plugins in options, as a union. */
type PluginOf<O> = O extends { plugins?: readonly (infer P)[] } ? P : never;

/** Every plugin's `$ERROR_CODES`, together. */
export type InferPluginErrorCodes<O> = UnionToIntersection<
  PluginOf<O> extends infer P ? (P extends { $ERROR_CODES: infer E } ? E : never) : never
>;

/** Every plugin's `$Infer`, together, as Better Auth's `InferPluginTypes`. */
export type InferPluginTypes<O> = UnionToIntersection<
  PluginOf<O> extends infer P ? (P extends { $Infer: infer I } ? I : never) : never
>;

/** Every plugin's `endpoints`, together: `audit.api` has one call for each. */
export type PluginEndpointsOf<O> = UnionToIntersection<
  PluginOf<O> extends infer P ? (P extends { endpoints: infer E } ? E : never) : never
>;
