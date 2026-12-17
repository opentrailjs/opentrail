import { APIError as AuthAPIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import {
  type ActionMap,
  APIError,
  type AuditEvent,
  type Authorize,
  type AuthorizeResult,
  type HandlerQuery,
  OpentrailError,
} from "../index";

/** The session Better Auth's `sessionMiddleware` gives an endpoint, as the feed reads it. */
export interface FeedSession {
  user: { id: string; name?: string | null; email?: string | null } & Record<string, unknown>;
  session: { impersonatedBy?: string | null; activeOrganizationId?: string | null } & Record<string, unknown>;
}

/**
 * Who reads what at the plugin's feed endpoints:
 * - `"own"`, the default: each person their own activity, with what an
 *   agent or an admin impersonating them did for them.
 * - `"organization"`: everything in the person's active organization, and
 *   nothing without one.
 * - A function of the session and the request's query, returning what
 *   `opentrail({ authorize })` returns.
 */
export type FeedAccess =
  | "own"
  | "organization"
  | ((session: FeedSession, query: HandlerQuery) => AuthorizeResult | Promise<AuthorizeResult>);

export interface FeedOptions {
  /** Default `"own"`. */
  access?: FeedAccess;
}

/** The feed's filters, as the endpoint's query takes them. */
export interface FeedQuery {
  targetType?: string;
  targetId?: string;
  actorId?: string;
  actorType?: string;
  /** `"true"` with `actorId`: also what others did for that actor. */
  includeOnBehalfOf?: boolean | "true" | "false";
  onBehalfOf?: string;
  action?: string | string[];
  organizationId?: string;
  traceId?: string;
  outcome?: "success" | "failure";
  search?: string;
  /** An ISO date. */
  from?: string;
  /** An ISO date. */
  to?: string;
  limit?: number | string;
  cursor?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: any Opentrail instance's api, whatever its actions and plugins
type Loose = any;

/** The part of `audit.api` the endpoints call. */
export interface FeedApi {
  feed(input: Loose): Promise<Loose>;
  event(input: Loose): Promise<Loose>;
  actions(input: Loose): Promise<Loose>;
  export(input: Loose): Promise<Response>;
}

/**
 * A Standard Schema that takes the query as it is: the feed checks it as its
 * own route does. It types the query for `auth.api` and the auth client.
 */
function query<T>() {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "opentrail",
      validate: (value: unknown) => ({ value: (value ?? {}) as T }),
      // Optional: a request without a query reads the newest events.
      types: undefined as unknown as { input: T | undefined; output: T },
    },
  };
}

/** Opentrail's `APIError` as Better Auth's, with the same status and code. */
async function asAuthError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!APIError.is(error)) throw error;
    // biome-ignore lint/suspicious/noExplicitAny: Better Auth takes a status code by its number too
    throw new AuthAPIError(error.status as any, { code: error.code, message: error.message }, error.headers ?? {});
  }
}

/** The person reading, as the feed records them: an admin impersonating someone reads as themself. */
function viewerOf(session: FeedSession): { type: "user"; id: string; name?: string; onBehalfOf?: string } {
  const impersonator = session.session.impersonatedBy;
  if (impersonator) return { type: "user", id: impersonator, onBehalfOf: session.user.id };
  return session.user.name
    ? { type: "user", id: session.user.id, name: session.user.name }
    : { type: "user", id: session.user.id };
}

/** As `audit.handler` sends it: audit events are per-person data, which no shared cache may keep. */
const NO_STORE = "no-store";

function authorizeFor(access: FeedAccess, session: FeedSession): Authorize {
  return async (_request, q) => {
    if (typeof access === "function") return access(session, q);
    const viewer = viewerOf(session);
    if (access === "organization") {
      const organizationId = session.session.activeOrganizationId;
      return organizationId ? { organizationId, viewer } : false;
    }
    // Their activity includes what an agent or an impersonating admin did for them.
    return { actorId: session.user.id, actorType: "user", includeOnBehalfOf: true, viewer };
  };
}

/**
 * The feed's endpoints, at the paths `audit.handler` uses under
 * `/audit`, so `createOpentrailClient({ baseURL: "/api/auth/audit" })` reads
 * them. Each needs a session, and reads through `audit.api` with the scope
 * `access` gives it.
 */
export function feedEndpoints(api: FeedApi | undefined, options: FeedOptions) {
  if (!api) {
    throw new OpentrailError(
      "CONFIG",
      "opentrailAudit({ feed }) needs the app's Opentrail instance as audit: it reads through audit.api.",
    );
  }
  const access = options.access ?? "own";
  if (access !== "own" && access !== "organization" && typeof access !== "function") {
    throw new OpentrailError("CONFIG", 'feed.access must be "own", "organization" or a function.');
  }
  const authorize = (session: unknown) => authorizeFor(access, session as FeedSession);

  return {
    getAuditFeed: createAuthEndpoint(
      "/audit/feed",
      { method: "GET", use: [sessionMiddleware], query: query<FeedQuery>() },
      async (ctx) => {
        const page: { events: AuditEvent[]; nextCursor?: string; actions: ActionMap } = await asAuthError(() =>
          api.feed({ headers: ctx.headers, query: ctx.query, authorize: authorize(ctx.context.session) }),
        );
        ctx.setHeader("cache-control", NO_STORE);
        return ctx.json(page);
      },
    ),
    getAuditEvent: createAuthEndpoint("/audit/events/:id", { method: "GET", use: [sessionMiddleware] }, async (ctx) => {
      const found: { event: AuditEvent; actions: ActionMap } = await asAuthError(() =>
        api.event({ headers: ctx.headers, params: { id: ctx.params.id }, authorize: authorize(ctx.context.session) }),
      );
      ctx.setHeader("cache-control", NO_STORE);
      return ctx.json(found);
    }),
    getAuditActions: createAuthEndpoint("/audit/actions", { method: "GET", use: [sessionMiddleware] }, async (ctx) => {
      const list: { actions: ActionMap } = await asAuthError(() =>
        api.actions({ headers: ctx.headers, authorize: authorize(ctx.context.session) }),
      );
      ctx.setHeader("cache-control", NO_STORE);
      return ctx.json(list);
    }),
    exportAuditLog: createAuthEndpoint(
      "/audit/export",
      { method: "GET", use: [sessionMiddleware], query: query<FeedQuery & { format?: "csv" | "ndjson" }>() },
      // The file goes back as audit.handler sends it, with its headers.
      async (ctx) =>
        asAuthError(() =>
          api.export({ headers: ctx.headers, query: ctx.query, authorize: authorize(ctx.context.session) }),
        ),
    ),
  };
}

export type FeedEndpoints = ReturnType<typeof feedEndpoints>;
