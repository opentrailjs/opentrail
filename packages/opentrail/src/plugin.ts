import type { OpentrailEndpoint } from "./handler";
import type { OpentrailOptions } from "./opentrail";
import type { AuditEvent, FieldDef, OpentrailAdapter, RequestContext, StoredEvent, TableDef } from "./types";

/** What plugins get to work with. */
export interface OpentrailContext {
  options: OpentrailOptions;
  adapter: OpentrailAdapter;
  /** The current request context, if any. */
  context(): RequestContext | undefined;
  logger: Logger;
}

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
   */
  send(events: AuditEvent[], info: { attempt: number }): Promise<void>;
  /** Most events per batch. Default 100. */
  batchSize?: number;
  /**
   * Holds a batch smaller than `batchSize` until its oldest event is this
   * old, so a quiet time sends a few full batches instead of many small ones.
   * The report counts the events held in `held`. Default `0`: send at once.
   */
  maxWait?: Duration;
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
   * error made with `rejected()`). Delivery first sends the batch one event at
   * a time to find it. `"stop"` keeps trying that event, and the sink waits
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
    /** Runs before the write, in list order. Return a changed event, or `null` to drop it. */
    before?: (event: AuditEvent, ctx: OpentrailContext) => AuditEvent | null | Promise<AuditEvent | null>;
    /**
     * Runs after the write, even inside a transaction that may still roll
     * back. Errors are logged and never reach the caller. To send events
     * elsewhere reliably, use a `sink` instead.
     */
    after?: (events: StoredEvent[], ctx: OpentrailContext) => void | Promise<void>;
  };
  /** Routes served by `audit.handler`. Each one passes the app's `authorize` first. */
  endpoints?: Record<string, OpentrailEndpoint>;
  /** Extra types for the client. */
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
