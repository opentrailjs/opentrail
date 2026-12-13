import type { OpentrailEndpoint } from "./handler";
import type { OpentrailOptions } from "./opentrail";
import type { AuditEvent, FieldDef, OpentrailAdapter, RequestContext, StoredEvent } from "./types";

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
 * A plain object with an id and optional hooks, like a Better Auth plugin.
 * Plugins run in the order they are listed.
 */
export interface OpentrailPlugin {
  id: string;
  /** Runs once, before the first event is written. */
  init?(ctx: OpentrailContext): void | Promise<void>;
  /** Extra columns, added to the table by the CLI. */
  schema?: Record<string, FieldDef>;
  hooks?: {
    /** Runs before the write, in list order. Return a changed event, or `null` to drop it. */
    before?: (event: AuditEvent, ctx: OpentrailContext) => AuditEvent | null | Promise<AuditEvent | null>;
    /** Runs after the write. Errors are logged and never reach the caller. */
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
