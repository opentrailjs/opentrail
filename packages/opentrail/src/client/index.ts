import { BASE_ERROR_CODES, type RawError } from "../error-codes";
import type { ActionMap, ActionsResponse, ActorType, AuditEvent, FeedResponse, Outcome, WireEvent } from "../index";
import type { PluginEndpointsOf } from "../plugin";

export type { ActionMap, AuditEvent, Changes } from "../index";
export {
  actorName,
  type DescribeOptions,
  describeEvent,
  formatEvent,
  formatValue,
  humanize,
  relativeTime,
  type Segment,
  targetName,
} from "../react/format";
export { type ActivityGroup, groupByTrace } from "../react/trace";

type MaybePromise<T> = T | Promise<T>;

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** A value as it comes back over the wire, as JSON: a `Date` is a string. */
export type Jsonify<T> = T extends Date
  ? string
  : T extends Response
    ? unknown
    : T extends string | number | boolean | null | undefined
      ? T
      : T extends (...args: never[]) => unknown
        ? never
        : T extends readonly (infer U)[]
          ? Jsonify<U>[]
          : T extends object
            ? { [K in keyof T]: Jsonify<T[K]> }
            : unknown;

/** The `:params` of a path, such as `{ id: string }` for `"/stats/notes/:id"`. */
export type PathParams<P extends string> = P extends `${string}:${infer Name}/${infer Rest}`
  ? { [K in Name]: string } & PathParams<`/${Rest}`>
  : P extends `${string}:${infer Name}`
    ? { [K in Name]: string }
    : Empty;

type PathsOf<E> = { [K in keyof E]: E[K] extends { path: infer P extends string } ? P : never }[keyof E];
type EndpointAt<E, P> = { [K in keyof E]: E[K] extends { path: P } ? E[K] : never }[keyof E];
type EndpointResult<E> = E extends { handler(...args: never[]): infer R } ? Awaited<R> : unknown;

/** What `$fetch` takes for any path. */
export interface FetchOptions extends RequestOptions {
  method?: "GET" | "POST";
  query?: Record<string, string>;
  /** Values for the path's `:params`. */
  params?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent with this request, after the client's `headers`. */
  headers?: HeadersInit;
}

type EndpointOptions<Ep, P extends string> = Omit<FetchOptions, "method" | "params"> &
  (Ep extends { method: "POST" } ? { method: "POST" } : { method?: "GET" }) &
  (keyof PathParams<P> extends never ? { params?: Record<string, string> } : { params: PathParams<P> });

type OptionsArg<O> = Partial<O> extends O ? [options?: O] : [options: O];

/**
 * Calls a plugin endpoint by its path and returns its JSON. A path a server
 * plugin's endpoint has is typed: its `:params`, its method, and what its
 * handler returns, as it comes over the wire.
 */
export interface ClientFetch<E = Empty> {
  <P extends PathsOf<E>>(
    path: P,
    ...options: OptionsArg<EndpointOptions<EndpointAt<E, P>, P>>
  ): Promise<Jsonify<EndpointResult<EndpointAt<E, P>>>>;
  <T = unknown, P extends string = string>(path: P extends PathsOf<E> ? never : P, options?: FetchOptions): Promise<T>;
}

/**
 * A client plugin, as Better Auth's: what a plugin's package ships for the
 * browser next to its server plugin.
 *
 * ```ts
 * export const statsClient = () =>
 *   ({
 *     id: "stats",
 *     $InferServerPlugin: {} as ReturnType<typeof stats>,
 *     getActions: ($fetch) => ({ stats: { counts: () => $fetch("/stats/counts") } }),
 *   }) satisfies OpentrailClientPlugin<ReturnType<typeof stats>>;
 * ```
 */
export interface OpentrailClientPlugin<S = unknown> {
  id: string;
  /** Types only: the server plugin, so its endpoints are typed on `$fetch`. */
  $InferServerPlugin?: S;
  /** Types only: a whole `audit` instance, as `inferServer<typeof audit>()` sets it. */
  $InferServer?: unknown;
  /** The plugin's error codes, so `client.$ERROR_CODES` has them. */
  $ERROR_CODES?: Record<string, RawError>;
  /** Methods the plugin adds to the client. */
  getActions?(
    $fetch: ClientFetch<S extends { endpoints: infer E } ? E : Empty>,
    options: OpentrailClientOptions,
  ): Record<string, unknown>;
}

/** Any client plugin, whatever its server plugin: what `plugins` takes. */
export interface AnyClientPlugin {
  id: string;
  $InferServerPlugin?: unknown;
  $InferServer?: unknown;
  $ERROR_CODES?: Record<string, RawError>;
  getActions?(...args: never[]): Record<string, unknown>;
}

/**
 * A client plugin that types the client from your server instance, for when
 * you also pass other client plugins:
 * `createOpentrailClient({ baseURL, plugins: [inferServer<typeof audit>(), statsClient()] })`.
 */
export function inferServer<F>(): OpentrailClientPlugin & { $InferServer: F } {
  return { id: "infer-server", $InferServer: {} as F };
}

/** No type to read from. */
type Empty = Record<never, never>;

type ServerOptionsOf<F> = F extends { options: infer O } ? O : never;
/** The server types the client has: `F`, when given, and `inferServer`'s. */
type ServerOf<F, P> = (unknown extends F ? never : F) | (P extends { $InferServer: infer S } ? S : never);
/** The action names, or any string without a server type. */
type ActionOf<S> = [S] extends [never] ? string : InferAction<S>;

/** Every endpoint the client knows: the server's and the client plugins' servers'. */
export type ClientEndpoints<F, P> = UnionToIntersection<
  | (ServerOf<F, P> extends infer S ? (S extends unknown ? PluginEndpointsOf<ServerOptionsOf<S>> : never) : never)
  | (P extends { $InferServerPlugin: { endpoints: infer E } } ? E : never)
>;

/**
 * Every error code the client has: the handler's and its client plugins'. As
 * in Better Auth, a server plugin's codes come with its client plugin, which
 * brings their values to the browser; the server's type alone can't.
 */
export type ClientErrorCodes<P> = typeof BASE_ERROR_CODES &
  UnionToIntersection<P extends { $ERROR_CODES: infer C extends Record<string, RawError> } ? C : never>;

/** The methods every client plugin's `getActions` adds. */
export type ClientActions<P> = UnionToIntersection<P extends { getActions(...args: never[]): infer R } ? R : never>;

/** The action names of an `audit` instance, read from `typeof audit`. */
export type InferAction<F> = F extends { $Infer: { Action: infer A extends string } } ? A : string;

export interface OpentrailClientOptions {
  /** Where `audit.handler` is mounted, e.g. `"/api/audit"`. */
  baseURL: string;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Sent with every request, e.g. an auth header. */
  headers?: HeadersInit | (() => MaybePromise<HeadersInit>);
  /** Defaults to `"same-origin"`, so the app's session cookie goes along. */
  credentials?: RequestCredentials;
  /** Client plugins, as Better Auth's: they type `$fetch`, add methods and error codes. */
  plugins?: readonly AnyClientPlugin[];
}

export interface FeedParams<A extends string = string> {
  target?: { type: string; id: string };
  /** With `includeOnBehalfOf`, also what others did for this actor: an agent, or an admin impersonating them. */
  actor?: { id: string; type?: ActorType; includeOnBehalfOf?: boolean };
  /** What actors did for this person. */
  onBehalfOf?: string;
  action?: A | readonly A[];
  organizationId?: string;
  /** Every event of one trace: an API call and the jobs it started. */
  traceId?: string;
  /** Only successes, or only failures. */
  outcome?: Outcome;
  /** Text to look for in the action, the actor's id and name, and the target's type, id and name. */
  search?: string;
  /** Inclusive. */
  from?: Date | string;
  /** Exclusive. */
  to?: Date | string;
  /** 1 to 100. The server's default is 50. */
  limit?: number;
  cursor?: string;
}

/** Filters for `client.download()`: the feed's, with `limit` as the most events in the file. */
export interface DownloadParams<A extends string = string> extends Omit<FeedParams<A>, "limit"> {
  /** Most events in the file, up to 10,000, the most one file holds. */
  limit?: number;
  /** `nextCursor` of a file that was cut, for the next part. */
  cursor?: string;
}

/** What `client.download()` returns. */
export interface DownloadedFile {
  file: Blob;
  /** Events in the file. */
  count: number;
  /** Set when more events matched than the file holds: pass it as `cursor` for the next part. */
  nextCursor?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface FeedPage<A extends string = string> {
  events: AuditEvent<A>[];
  nextCursor?: string;
  /** Wording and target types for the actions on this page, from `defineActions`. */
  actions: ActionMap;
}

export interface EventResult<A extends string = string> {
  event: AuditEvent<A>;
  actions: ActionMap;
}

export interface OpentrailClient<A extends string = string, E = Empty, C = typeof BASE_ERROR_CODES> {
  readonly baseURL: string;
  /** One page of events, newest first. Pass `nextCursor` back as `cursor` for the next page. */
  feed(params?: FeedParams<A>, options?: RequestOptions): Promise<FeedPage<A>>;
  /** One event by id. */
  event(id: string, options?: RequestOptions): Promise<EventResult<A>>;
  /** Every action from `defineActions`, with its wording, for a filter list. `authorize` sees the endpoint `"actions"`. */
  actions(options?: RequestOptions): Promise<ActionMap>;
  /**
   * The events that match, newest first, as a CSV or NDJSON file from
   * `GET {basePath}/export`. One file holds up to 10,000 events; when more
   * match, `nextCursor` is set, and passing it as `cursor` gets the next part.
   * `authorize` sees the endpoint `"export"`.
   *
   * ```ts
   * const { file, count, nextCursor } = await opentrailClient.download({ organizationId }, { format: "csv" });
   * ```
   */
  download(
    params?: DownloadParams<A>,
    options?: RequestOptions & { format?: "csv" | "ndjson" },
  ): Promise<DownloadedFile>;
  /** Calls a plugin endpoint by its path, e.g. `client.$fetch("/stats/counts")`, typed when the server's type is known. */
  $fetch: ClientFetch<E>;
  /** Every error code the handler and the plugins answer with, to compare with `error.code`. */
  readonly $ERROR_CODES: C;
}

/**
 * What the React components and hooks read with: the reading part of a client.
 * Every client fits, whatever its plugins.
 */
export type FeedClient<A extends string = string> = Pick<
  OpentrailClient<A>,
  "baseURL" | "feed" | "event" | "actions" | "download"
>;

/** A request to `audit.handler` that did not succeed. */
export class OpentrailClientError extends Error {
  override readonly name = "OpentrailClientError";
  constructor(
    message: string,
    /** HTTP status, or 0 when the request never got an answer. */
    readonly status: number,
    /** The server's error code, e.g. `"FORBIDDEN"`. */
    readonly code: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** For an answer the audit endpoint doesn't send, such as a login page, or the app's own page for a wrong path. */
function unexpected(baseURL: string, status: number): OpentrailClientError {
  return new OpentrailClientError(
    `${baseURL} didn't answer as the audit endpoint does. Check that baseURL is where audit.handler is mounted, ` +
      "and that no login page answers in its place.",
    status,
    "INVALID_RESPONSE",
  );
}

/** Turns a wire event back into an `AuditEvent` with a real `Date`. */
export function reviveEvent<A extends string = string>(event: WireEvent): AuditEvent<A> {
  return { ...event, occurredAt: new Date(event.occurredAt) } as AuditEvent<A>;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Builds the query string `audit.handler` reads. */
export function feedSearchParams(params: FeedParams = {}): URLSearchParams {
  const sp = new URLSearchParams();
  if (params.target) {
    sp.set("targetType", params.target.type);
    sp.set("targetId", params.target.id);
  }
  if (params.actor) {
    sp.set("actorId", params.actor.id);
    if (params.actor.type) sp.set("actorType", params.actor.type);
    if (params.actor.includeOnBehalfOf) sp.set("includeOnBehalfOf", "true");
  }
  if (params.onBehalfOf) sp.set("onBehalfOf", params.onBehalfOf);
  const actions =
    params.action === undefined ? [] : typeof params.action === "string" ? [params.action] : params.action;
  for (const a of actions) sp.append("action", a);
  if (params.organizationId) sp.set("organizationId", params.organizationId);
  if (params.traceId) sp.set("traceId", params.traceId);
  if (params.outcome) sp.set("outcome", params.outcome);
  if (params.search?.trim()) sp.set("search", params.search.trim());
  if (params.from !== undefined) sp.set("from", toIso(params.from));
  if (params.to !== undefined) sp.set("to", toIso(params.to));
  if (params.limit !== undefined) sp.set("limit", String(params.limit));
  if (params.cursor) sp.set("cursor", params.cursor);
  return sp;
}

/**
 * A typed client for `audit.handler`.
 *
 * ```ts
 * const opentrailClient = createOpentrailClient<typeof audit>({ baseURL: "/api/audit" });
 * ```
 */
export function createOpentrailClient<
  F = unknown,
  const P extends readonly AnyClientPlugin[] = readonly AnyClientPlugin[],
>(
  options: OpentrailClientOptions & { plugins?: P },
): OpentrailClient<ActionOf<ServerOf<F, P[number]>>, ClientEndpoints<F, P[number]>, ClientErrorCodes<P[number]>> &
  ClientActions<P[number]> {
  type A = ActionOf<ServerOf<F, P[number]>>;
  const baseURL = options.baseURL.replace(/\/+$/, "");

  async function request<T>(
    path: string,
    init: {
      method?: string;
      search?: URLSearchParams;
      body?: unknown;
      signal?: AbortSignal | undefined;
      /** Return the response itself when it succeeded, for a file. */
      raw?: boolean;
      /** The key every answer of this route has. */
      has?: string;
      headers?: HeadersInit | undefined;
    },
  ): Promise<T> {
    const doFetch = options.fetch ?? globalThis.fetch;
    const extra = typeof options.headers === "function" ? await options.headers() : options.headers;
    const headers = new Headers(extra);
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    headers.set("accept", init.raw ? "*/*" : "application/json");
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const qs = init.search?.toString();
    const url = `${baseURL}${path.startsWith("/") ? path : `/${path}`}${qs ? `?${qs}` : ""}`;

    let res: Response;
    try {
      res = await doFetch(url, {
        method: init.method ?? "GET",
        headers,
        credentials: options.credentials ?? "same-origin",
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
    } catch (cause) {
      if (cause instanceof Error && cause.name === "AbortError") throw cause;
      throw new OpentrailClientError("Could not reach the audit endpoint.", 0, "NETWORK_ERROR", { cause });
    }

    if (init.raw && res.ok) {
      if (/^text\/html/i.test(res.headers.get("content-type") ?? "")) throw unexpected(baseURL, res.status);
      return res as T;
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      if (res.ok) throw unexpected(baseURL, res.status);
    }
    if (res.ok && init.has && !(body as Record<string, unknown> | undefined)?.[init.has]) {
      throw unexpected(baseURL, res.status);
    }
    if (!res.ok) {
      // audit.handler sends { error: { code, message } }; Better Auth's endpoints, { code, message }.
      const sent = body as
        | { error?: { code?: string; message?: string }; code?: unknown; message?: unknown }
        | undefined;
      const error =
        sent?.error ?? (typeof sent?.code === "string" ? (sent as { code: string; message?: string }) : undefined);
      throw new OpentrailClientError(
        error?.message ?? `Request failed with status ${res.status}.`,
        res.status,
        error?.code ?? "HTTP_ERROR",
      );
    }
    return body as T;
  }

  const $fetch = (async (path: string, opts?: FetchOptions) => {
    const filled = path.replace(/:([^/]+)/g, (_, key: string) => {
      const value = opts?.params?.[key];
      if (typeof value !== "string" || value === "") {
        throw new OpentrailClientError(`$fetch("${path}") needs params.${key}.`, 0, "INVALID_PARAMS");
      }
      return encodeURIComponent(value);
    });
    return request(filled, {
      method: opts?.method ?? "GET",
      ...(opts?.query ? { search: new URLSearchParams(opts.query) } : {}),
      body: opts?.body,
      signal: opts?.signal,
      headers: opts?.headers,
    });
  }) as ClientFetch<never>;

  const plugins = options.plugins ?? [];
  const client: OpentrailClient<A, never, never> = {
    baseURL,
    $ERROR_CODES: Object.assign({}, ...plugins.map((p) => p.$ERROR_CODES ?? {}), BASE_ERROR_CODES) as never,
    async feed(params, opts) {
      const body = await request<FeedResponse>("/feed", {
        search: feedSearchParams(params as FeedParams | undefined),
        signal: opts?.signal,
        has: "events",
      });
      return {
        events: body.events.map((e) => reviveEvent<A>(e)),
        ...(body.nextCursor ? { nextCursor: body.nextCursor } : {}),
        actions: body.actions ?? {},
      };
    },
    async event(id, opts) {
      const body = await request<{ event: WireEvent; actions: ActionMap }>(`/events/${encodeURIComponent(id)}`, {
        signal: opts?.signal,
        has: "event",
      });
      return { event: reviveEvent<A>(body.event), actions: body.actions ?? {} };
    },
    async actions(opts) {
      return (await request<ActionsResponse>("/actions", { signal: opts?.signal, has: "actions" })).actions;
    },
    async download(params, opts) {
      const search = feedSearchParams(params as FeedParams | undefined);
      search.set("format", opts?.format ?? "csv");
      const res = await request<Response>("/export", { search, signal: opts?.signal, raw: true });
      const file: DownloadedFile = {
        file: await res.blob(),
        count: Number(res.headers.get("opentrail-export-count") ?? 0),
      };
      const next = res.headers.get("opentrail-next-cursor");
      if (next) file.nextCursor = next;
      return file;
    },
    $fetch,
  };
  for (const plugin of plugins) {
    const getActions = plugin.getActions as ((...args: unknown[]) => Record<string, unknown>) | undefined;
    Object.assign(client, getActions?.($fetch, options));
  }
  return client as never;
}
