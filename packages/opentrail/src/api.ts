import type { ActionMap } from "./actions";
import type { ActionsResponse, Authorize } from "./handler";
import type { PluginEndpointsOf } from "./plugin";
import type { ActorType, AuditEvent, Outcome } from "./types";

/** What every `audit.api` call takes. */
export interface ApiInput {
  /** The request's headers, such as `await headers()` in a Next.js Server Component: `authorize` reads them. */
  headers?: HeadersInit;
  /**
   * Decides this call's scope in place of `opentrail({ authorize })`, for code
   * that already knows who is reading, as the Better Auth plugin's endpoints
   * do with the session. It takes and returns what `authorize` does.
   */
  authorize?: Authorize;
  /** Answer with the `Response` the handler would send, instead of its data. */
  asResponse?: boolean;
}

/** The feed's filters, as `GET {basePath}/feed` takes them. */
export interface ApiFeedQuery<A extends string = string> {
  targetType?: string;
  targetId?: string;
  actorId?: string;
  actorType?: ActorType;
  /** With `actorId`: also what others did for that actor. */
  includeOnBehalfOf?: boolean;
  /** What actors did for this person. */
  onBehalfOf?: string;
  action?: A | readonly A[];
  organizationId?: string;
  traceId?: string;
  outcome?: Outcome;
  search?: string;
  from?: string | Date;
  to?: string | Date;
  limit?: number;
  cursor?: string;
}

/** What a plugin endpoint's call takes. */
export interface ApiEndpointInput extends ApiInput {
  query?: Record<string, string | readonly string[] | number | Date | undefined>;
  /** The values of the path's `:params`. */
  params?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
}

type Answer<I, T> = I extends { asResponse: true } ? Response : T;

/** The handler's own routes, called on the server. */
export interface OpentrailApi<A extends string = string> {
  /** `GET {basePath}/feed`: a page of events, newest first. */
  feed<I extends ApiInput & { query?: ApiFeedQuery<A> }>(
    input?: I,
  ): Promise<Answer<I, { events: AuditEvent<A>[]; nextCursor?: string; actions: ActionMap }>>;
  /** `GET {basePath}/events/:id`: one event in scope. */
  event<I extends ApiInput & { params: { id: string } }>(
    input: I,
  ): Promise<Answer<I, { event: AuditEvent<A>; actions: ActionMap }>>;
  /** `GET {basePath}/export`: the file, recorded as `audit_log.exported`. */
  export(input?: ApiInput & { query?: ApiFeedQuery<A> & { format?: "csv" | "ndjson" } }): Promise<Response>;
  /** `GET {basePath}/actions`. */
  actions<I extends ApiInput>(input?: I): Promise<Answer<I, ActionsResponse>>;
}

type EndpointResult<E> = E extends { handler(...args: never[]): infer R } ? Awaited<R> : unknown;

/** Each plugin endpoint, by its name. */
export type PluginApi<O> = {
  [K in keyof PluginEndpointsOf<O>]: <I extends ApiEndpointInput>(
    input?: I,
  ) => Promise<Answer<I, EndpointResult<PluginEndpointsOf<O>[K]>>>;
};

/** The routes `audit.api` has: the handler's, then each plugin endpoint's name. */
export const API_ROUTES = ["feed", "event", "export", "actions"] as const;
