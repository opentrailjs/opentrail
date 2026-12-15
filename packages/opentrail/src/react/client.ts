import type { ActionMap, ActionsResponse, ActorType, AuditEvent, FeedResponse, Outcome, WireEvent } from "../index";

type MaybePromise<T> = T | Promise<T>;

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
}

export interface FeedParams<A extends string = string> {
  target?: { type: string; id: string };
  actor?: { id: string; type?: ActorType };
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

export interface OpentrailClient<A extends string = string> {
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
  /** Calls a plugin endpoint, e.g. `client.$fetch("/stats")`, and returns its JSON. */
  $fetch<T = unknown>(
    path: string,
    options?: RequestOptions & { method?: "GET" | "POST"; query?: Record<string, string>; body?: unknown },
  ): Promise<T>;
}

/** A request to `audit.handler` that did not succeed. */
export class OpentrailClientError extends Error {
  override readonly name = "OpentrailClientError";
  constructor(
    message: string,
    /** HTTP status, or 0 when the request never got an answer. */
    readonly status: number,
    /** The server's error code, e.g. `"FORBIDDEN"`. */
    readonly code: string,
  ) {
    super(message);
  }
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
  }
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
export function createOpentrailClient<F = unknown>(options: OpentrailClientOptions): OpentrailClient<InferAction<F>> {
  type A = InferAction<F>;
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
    },
  ): Promise<T> {
    const doFetch = options.fetch ?? globalThis.fetch;
    const extra = typeof options.headers === "function" ? await options.headers() : options.headers;
    const headers = new Headers(extra);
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
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw new OpentrailClientError("Could not reach the audit endpoint.", 0, "NETWORK_ERROR");
    }

    if (init.raw && res.ok) return res as T;
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const error = (body as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new OpentrailClientError(
        error?.message ?? `Request failed with status ${res.status}.`,
        res.status,
        error?.code ?? "HTTP_ERROR",
      );
    }
    return body as T;
  }

  return {
    baseURL,
    async feed(params, opts) {
      const body = await request<FeedResponse>("/feed", {
        search: feedSearchParams(params as FeedParams | undefined),
        signal: opts?.signal,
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
      });
      return { event: reviveEvent<A>(body.event), actions: body.actions ?? {} };
    },
    async actions(opts) {
      return (await request<ActionsResponse>("/actions", { signal: opts?.signal })).actions ?? {};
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
    $fetch(path, opts) {
      return request(path, {
        method: opts?.method ?? "GET",
        ...(opts?.query ? { search: new URLSearchParams(opts.query) } : {}),
        body: opts?.body,
        signal: opts?.signal,
      });
    },
  };
}
