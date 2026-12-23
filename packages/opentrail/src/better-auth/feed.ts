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
 * What one organization role reads, inside the person's active organization:
 * - `"organization"`: everything in it.
 * - `"own"`: their own activity in it, with what an agent or an admin
 *   impersonating them did for them.
 */
export type RoleAccess = "organization" | "own";

/** Access by the person's role in their active organization, from Better Auth's `organization()` plugin. */
export interface RolesAccess {
  /** What each role reads, e.g. `{ owner: "organization", admin: "organization", member: "own" }`. */
  roles: Record<string, RoleAccess>;
  /** What a role that isn't listed reads. Default `false`: nothing. */
  otherRoles?: RoleAccess | false;
}

/**
 * Who reads what at the plugin's feed endpoints:
 * - `"own"`, the default: each person their own activity, with what an
 *   agent or an admin impersonating them did for them.
 * - `"organization"`: everything in the person's active organization, and
 *   nothing without one.
 * - `{ roles }`: by the person's role in their active organization. A person
 *   with several roles reads what the widest one allows.
 *
 *   Both look the person up among the organization's members on each request:
 *   someone removed from it reads nothing, whatever their session says.
 * - A function of the session and the request's query, returning what
 *   `opentrail({ authorize })` returns.
 */
export type FeedAccess =
  | "own"
  | "organization"
  | RolesAccess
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

const REACHES: readonly unknown[] = ["organization", "own"];

/** Throws unless `access` is roles this can read, so a typo never widens or silently empties a read. */
export function checkRoles(access: unknown, where: string): asserts access is RolesAccess {
  const roles = (access as { roles?: unknown } | null)?.roles;
  if (typeof roles !== "object" || roles === null || Array.isArray(roles)) {
    throw new OpentrailError(
      "CONFIG",
      `${where}: roles must be an object of role names, such as { owner: "organization", member: "own" }.`,
    );
  }
  for (const [role, reach] of Object.entries(roles)) {
    if (!REACHES.includes(reach)) {
      throw new OpentrailError("CONFIG", `${where}: roles.${role} must be "organization" or "own".`);
    }
  }
  const other = (access as RolesAccess).otherRoles;
  if (other !== undefined && other !== false && !REACHES.includes(other)) {
    throw new OpentrailError("CONFIG", `${where}: otherRoles must be "organization", "own" or false.`);
  }
}

/** What a member reads. Better Auth keeps several roles as `"member,admin"`: the widest one wins. */
export function reachOf(role: unknown, access: RolesAccess): RoleAccess | false {
  const names = (Array.isArray(role) ? role : String(role ?? "").split(","))
    .map((r) => String(r).trim())
    .filter((r) => r !== "");
  let reach: RoleAccess | false = false;
  for (const name of names) {
    // Own keys only: "constructor" is in every object.
    const one = Object.hasOwn(access.roles, name) ? access.roles[name] : (access.otherRoles ?? false);
    if (one === "organization") return "organization";
    if (one === "own") reach = "own";
  }
  return reach;
}

/** The scope a reach gives, always inside the active organization. */
export function roleScope(
  reach: RoleAccess | false,
  userId: string,
  organizationId: string,
  viewer: { type?: "user"; id: string; name?: string; onBehalfOf?: string },
): AuthorizeResult {
  if (reach === "organization") return { organizationId, viewer };
  if (reach === "own") return { organizationId, actorId: userId, actorType: "user", includeOnBehalfOf: true, viewer };
  return false;
}

/** The part of Better Auth's adapter that reads the member. It maps the model name, so a renamed table works. */
interface MemberReader {
  // biome-ignore lint/suspicious/noExplicitAny: Better Auth's adapter takes any model
  findOne(args: { model: string; where: { field: string; value: string }[] }): Promise<any>;
}

function authorizeFor(access: FeedAccess, session: FeedSession, adapter: MemberReader): Authorize {
  return async (_request, q) => {
    if (typeof access === "function") return access(session, q);
    const viewer = viewerOf(session);
    if (access !== "own") {
      const organizationId = session.session.activeOrganizationId;
      if (!organizationId) return false;
      // The session keeps the organization after someone else removes the person from it.
      const member = await adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: session.user.id },
          { field: "organizationId", value: organizationId },
        ],
      });
      if (!member) return false;
      const reach = access === "organization" ? access : reachOf(member.role, access);
      return roleScope(reach, session.user.id, organizationId, viewer);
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
  if (typeof access === "object" && access !== null) checkRoles(access, "feed.access");
  else if (access !== "own" && access !== "organization" && typeof access !== "function") {
    throw new OpentrailError("CONFIG", 'feed.access must be "own", "organization", { roles } or a function.');
  }
  const authorize = (ctx: { context: { session: unknown; adapter: unknown } }) =>
    authorizeFor(access, ctx.context.session as FeedSession, ctx.context.adapter as MemberReader);

  return {
    getAuditFeed: createAuthEndpoint(
      "/audit/feed",
      { method: "GET", use: [sessionMiddleware], query: query<FeedQuery>() },
      async (ctx) => {
        const page: { events: AuditEvent[]; nextCursor?: string; actions: ActionMap } = await asAuthError(() =>
          api.feed({ headers: ctx.headers, query: ctx.query, authorize: authorize(ctx) }),
        );
        ctx.setHeader("cache-control", NO_STORE);
        return ctx.json(page);
      },
    ),
    getAuditEvent: createAuthEndpoint("/audit/events/:id", { method: "GET", use: [sessionMiddleware] }, async (ctx) => {
      const found: { event: AuditEvent; actions: ActionMap } = await asAuthError(() =>
        api.event({ headers: ctx.headers, params: { id: ctx.params.id }, authorize: authorize(ctx) }),
      );
      ctx.setHeader("cache-control", NO_STORE);
      return ctx.json(found);
    }),
    getAuditActions: createAuthEndpoint("/audit/actions", { method: "GET", use: [sessionMiddleware] }, async (ctx) => {
      const list: { actions: ActionMap } = await asAuthError(() =>
        api.actions({ headers: ctx.headers, authorize: authorize(ctx) }),
      );
      ctx.setHeader("cache-control", NO_STORE);
      return ctx.json(list);
    }),
    exportAuditLog: createAuthEndpoint(
      "/audit/export",
      { method: "GET", use: [sessionMiddleware], query: query<FeedQuery & { format?: "csv" | "ndjson" }>() },
      // The file goes back as audit.handler sends it, with its headers.
      async (ctx) =>
        asAuthError(() => api.export({ headers: ctx.headers, query: ctx.query, authorize: authorize(ctx) })),
    ),
  };
}

export type FeedEndpoints = ReturnType<typeof feedEndpoints>;
