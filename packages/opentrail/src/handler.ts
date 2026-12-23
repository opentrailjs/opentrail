import type { ActionMap } from "./actions";
import { bridgedIp, setBridgedIp } from "./client-ip";
import { APIError, BASE_ERROR_CODES } from "./error-codes";
import { OpentrailError } from "./errors";
import type { ExportFile } from "./export";
import { type HiddenField, hideFields, toHide } from "./hide";
import { createOriginGuard, preflight, withCors } from "./origins";
import type { TrustedOrigins } from "./origins-config";
import type { Logger, OpentrailContext, OpentrailPlugin } from "./plugin";
import { createRateLimiter } from "./rate-limit";
import type { RateLimitOptions } from "./rate-limit-config";
import type { Actor, ActorType, AuditEvent, OpentrailAdapter, Outcome } from "./types";

type MaybePromise<T> = T | Promise<T>;

/** What a feed request asks for, parsed from the URL. `authorize` sees this before anything is read. */
export interface HandlerQuery {
  /** `"feed"`, `"event"`, `"export"`, `"actions"`, or the key of a plugin endpoint. */
  endpoint: string;
  target?: { type: string; id: string };
  /** With `includeOnBehalfOf`, from `?includeOnBehalfOf=true`: also what others did for this actor. */
  actor?: { id: string; type?: ActorType; includeOnBehalfOf?: boolean };
  /** What actors did for this person, from `?onBehalfOf=`. */
  onBehalfOf?: string;
  action?: string[];
  organizationId?: string;
  /** Events of one trace. */
  traceId?: string;
  /** `"success"` or `"failure"`. */
  outcome?: Outcome;
  /** Text to look for in the action, actor and target, from `?search=`. */
  search?: string;
  /** Inclusive. */
  from?: Date;
  /** Exclusive. */
  to?: Date;
  limit?: number;
  cursor?: string;
  /** The event asked for, on the `event` endpoint. */
  eventId?: string;
  /** `"csv"` or `"ndjson"`, on the `export` endpoint. */
  format?: "csv" | "ndjson";
  /** Path parameters, on plugin endpoints. */
  params: Record<string, string>;
}

/**
 * What `authorize` returns.
 * - `false`, `null` or `undefined`: the request gets 403.
 * - `{ organizationId }`: allowed, and every read is forced into that organization.
 *   An `organizationId` that is `undefined`, `null` or `""` refuses the request, so a
 *   user with no active organization never reads every organization's events.
 * - `{ actorId }`: allowed, and every read is forced to events that actor did, so a
 *   person only ever sees their own activity. Add `actorType` to match the type too.
 *   An `actorId` that is `undefined`, `null` or `""` refuses the request, so a signed-out
 *   visitor never reads everyone's events.
 * - `{ all: true }`: allowed as asked, across every organization. Only for your own
 *   admins, after your own check. `{ all: false }` is the same as `{}`.
 * - `{}`: 403. A scope with nothing in it never means "everything".
 *
 * `organizationId` and `actorId` can be returned together: the read is limited to both.
 * Numeric ids are read as text. Anything else, such as a session object, gets
 * 403. `true`, an object with other keys, or `all: true` next to an id throws,
 * so a mistake never widens a read.
 */
export type AuthorizeResult =
  | false
  | {
      organizationId?: string | number | bigint | null | undefined;
      actorId?: string | number | bigint | null | undefined;
      actorType?: ActorType | undefined;
      /**
       * With `actorId`: also what others did for that actor, with it as
       * `actor.onBehalfOf`, such as an agent or an admin impersonating them.
       * `actorType` applies to what they did themselves.
       */
      includeOnBehalfOf?: boolean | undefined;
      /** `true` reads every organization. Never together with an id. */
      all?: boolean | undefined;
      /**
       * Who is reading. Not a limit: it names the actor of the
       * `audit_log.exported` event a download through `/export` logs.
       * Without it, that event has the request's context actor, or `system` and a warning.
       */
      viewer?: { type?: ActorType; id: string | number; name?: string; onBehalfOf?: string | number } | undefined;
      /**
       * Parts of each event this reader doesn't see, such as
       * `["ip", "userAgent", "changes.salary"]`. Every route leaves them out:
       * the feed, one event, exports and `queryEvents` in plugin routes.
       * What is stored is untouched.
       */
      hide?: readonly HiddenField[] | undefined;
    }
  | null
  | undefined;

/**
 * Decides who may read which events through `audit.handler`. Until the app
 * sets it, every request gets 403, so one team can't read another team's log
 * by mistake.
 */
export type Authorize = (request: Request, query: HandlerQuery) => MaybePromise<AuthorizeResult>;

/** The scope `authorize` allowed. Endpoints must keep every read inside it. */
export interface AccessScope {
  organizationId?: string;
  /** Set when `authorize` limited reads to one actor's own events, and with `includeOnBehalfOf` those done for them. */
  actor?: { id: string; type?: ActorType; includeOnBehalfOf?: boolean };
  /** Who is reading, when `authorize` said. */
  viewer?: Actor;
  /** Parts of each event this reader doesn't see. `hideFields(event, scope.hide)` leaves them out. */
  hide?: HiddenField[];
}

/** A query a plugin endpoint runs. The scope from `authorize` is applied for it. */
export interface ScopedQuery {
  target?: { type: string; id: string };
  actor?: { id: string; type?: ActorType; includeOnBehalfOf?: boolean };
  onBehalfOf?: string;
  action?: string | string[];
  organizationId?: string;
  traceId?: string;
  outcome?: Outcome;
  search?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  cursor?: string;
}

export interface EndpointContext {
  request: Request;
  params: Record<string, string>;
  query: HandlerQuery;
  scope: AccessScope;
  /**
   * Reads events with the scope from `authorize` forced in, without what it
   * hides. Asking for an organization or actor outside the scope finds none.
   */
  queryEvents(q: ScopedQuery): Promise<{ events: AuditEvent[]; nextCursor?: string }>;
  opentrail: OpentrailContext;
}

/** A route a plugin adds to `audit.handler`. Every request passes `authorize` first. */
export interface OpentrailEndpoint {
  /** Default `"GET"`. */
  method?: "GET" | "POST";
  /** Relative to the handler's base path, e.g. `"/stats"` or `"/stats/:actorId"`. */
  path: string;
  /** Return a `Response`, or any value to send as JSON. */
  handler(ctx: EndpointContext): unknown;
}

/** Event as sent over the wire: `occurredAt` is an ISO string. */
export type WireEvent = Omit<AuditEvent, "occurredAt"> & { occurredAt: string };

/** What `GET {basePath}/actions` returns: every action from `defineActions`, for a filter list. */
export interface ActionsResponse {
  actions: ActionMap;
}

/** What `GET {basePath}/feed` returns. */
export interface FeedResponse {
  events: WireEvent[];
  nextCursor?: string;
  /** Wording and target types for the actions in this page, from `defineActions`. */
  actions: ActionMap;
}

interface HandlerDeps {
  basePath: string;
  trustedOrigins?: TrustedOrigins;
  disableCSRFCheck?: boolean;
  rateLimit?: RateLimitOptions;
  /** Where the rate limit keeps its counts with `storage: "database"`. */
  database?: OpentrailAdapter;
  authorize: Authorize | undefined;
  actions: ActionMap | undefined;
  plugins: readonly OpentrailPlugin[];
  pluginCtx: OpentrailContext;
  logger: Logger;
  query(q: ScopedQuery): Promise<{ events: AuditEvent[]; nextCursor?: string }>;
  get(id: string): Promise<AuditEvent | null>;
  /** Logs `audit_log.exported` for an export the handler served. */
  recordExport?(request: Request, scope: AccessScope, details: ExportDetails): Promise<void>;
  /** Reads the events for `GET {basePath}/export` into one file. */
  export?(
    q: ScopedQuery & { format: "csv" | "ndjson"; max: number; hide?: readonly HiddenField[]; signal?: AbortSignal },
  ): Promise<ExportFile>;
}

/**
 * Most events one request to `GET {basePath}/export` returns. When more
 * match, the answer has an `opentrail-next-cursor` header for the next part.
 * Export any number with `audit.export()` on the server.
 */
export const MAX_EXPORT_EVENTS = 10_000;

const ACTOR_TYPES: readonly ActorType[] = ["user", "system", "api_key", "agent"];
/** Most `?action=` values one request may filter by. */
const MAX_ACTIONS = 50;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/i;

/** The data a JSON answer was made from, for `audit.api`: events keep their Dates. */
const DATA = Symbol("opentrail.data");

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("content-type", "application/json; charset=utf-8");
  // Audit events are per-user data; never let a shared cache keep them.
  h.set("cache-control", "no-store");
  const response = new Response(JSON.stringify(body), { status, headers: h });
  Object.defineProperty(response, DATA, { value: body });
  return response;
}

/** What `audit.api` calls with: a route's name and its input. */
export interface ApiCall {
  headers?: HeadersInit;
  /** Decides this call's scope in place of the instance's `authorize`. */
  authorize?: Authorize;
  asResponse?: boolean;
  query?: Record<string, unknown>;
  params?: Record<string, string>;
  body?: unknown;
}

/** `audit.handler`, and `call` for `audit.api`. */
export type Handler = ((request: Request) => Promise<Response>) & {
  call(name: string, input?: ApiCall): Promise<unknown>;
};

function errorResponse(status: number, code: string, message: string, headers?: HeadersInit): Response {
  return json({ error: { code, message } }, status, headers);
}

class BadRequest extends Error {}

function parseQuery(url: URL, endpoint: string, params: Record<string, string>): HandlerQuery {
  const sp = url.searchParams;
  const text = (key: string) => {
    const v = sp.get(key);
    return v === null || v === "" ? undefined : v;
  };
  const q: HandlerQuery = { endpoint, params };
  const targetType = text("targetType");
  const targetId = text("targetId");
  if ((targetType === undefined) !== (targetId === undefined)) {
    throw new BadRequest("targetType and targetId go together.");
  }
  if (targetType && targetId) q.target = { type: targetType, id: targetId };
  const actorId = text("actorId");
  const actorType = text("actorType");
  if (actorType !== undefined && !ACTOR_TYPES.includes(actorType as ActorType)) {
    throw new BadRequest(`actorType must be one of ${ACTOR_TYPES.join(", ")}.`);
  }
  if (actorType !== undefined && actorId === undefined) throw new BadRequest("actorType needs actorId.");
  const includeOnBehalfOf = text("includeOnBehalfOf");
  if (includeOnBehalfOf !== undefined && includeOnBehalfOf !== "true" && includeOnBehalfOf !== "false") {
    throw new BadRequest("includeOnBehalfOf must be true or false.");
  }
  if (includeOnBehalfOf !== undefined && actorId === undefined)
    throw new BadRequest("includeOnBehalfOf needs actorId.");
  if (actorId !== undefined) {
    q.actor = { id: actorId };
    if (actorType !== undefined) q.actor.type = actorType as ActorType;
    if (includeOnBehalfOf !== undefined) q.actor.includeOnBehalfOf = includeOnBehalfOf === "true";
  }
  const onBehalfOf = text("onBehalfOf");
  if (onBehalfOf !== undefined) q.onBehalfOf = onBehalfOf;
  const actions = sp.getAll("action").filter((a) => a !== "");
  if (actions.length > MAX_ACTIONS) throw new BadRequest(`At most ${MAX_ACTIONS} actions.`);
  if (actions.length > 0) q.action = actions;
  const organizationId = text("organizationId");
  if (organizationId !== undefined) q.organizationId = organizationId;
  const traceId = text("traceId");
  if (traceId !== undefined) q.traceId = traceId;
  const outcome = text("outcome");
  if (outcome !== undefined) {
    if (outcome !== "success" && outcome !== "failure") throw new BadRequest('outcome must be "success" or "failure".');
    q.outcome = outcome;
  }
  const search = text("search");
  if (search !== undefined) q.search = search;
  for (const key of ["from", "to"] as const) {
    const v = text(key);
    if (v === undefined) continue;
    // A date, or a date and time with `Z` or an offset: one without would be read in the server's time zone.
    const d = ISO_DATE.test(v) ? new Date(v) : new Date(Number.NaN);
    // JavaScript reads February 30 as March 2.
    const day = v.slice(0, 10);
    if (Number.isNaN(d.getTime()) || new Date(day).toISOString().slice(0, 10) !== day) {
      throw new BadRequest(`${key} must be an ISO 8601 date, such as 2026-12-01 or 2026-12-01T09:00:00Z.`);
    }
    q[key] = d;
  }
  const limit = text("limit");
  if (limit !== undefined) {
    if (!/^\d+$/.test(limit) || Number(limit) < 1) throw new BadRequest("limit must be a whole number of at least 1.");
    q.limit = Number(limit);
  }
  const cursor = text("cursor");
  if (cursor !== undefined) q.cursor = cursor;
  return q;
}

/**
 * Matches `/a/:b` against `/a/1`, segment by segment. Returns the params, or
 * `undefined` when it doesn't match. An empty segment, as in `//a/1` or
 * `/a//1`, matches nothing: a parameter takes one segment that isn't empty.
 */
function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  const want = pattern.replace(/^\/+|\/+$/g, "").split("/");
  const got = path.replace(/^\//, "").split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] as string;
    const g = got[i] as string;
    if (w.startsWith(":")) {
      if (g === "") return undefined;
      try {
        params[w.slice(1)] = decodeURIComponent(g);
      } catch {
        return undefined;
      }
    } else if (w !== g) {
      return undefined;
    }
  }
  return params;
}

const SCOPE_KEYS = ["organizationId", "actorId", "actorType", "includeOnBehalfOf", "all", "viewer", "hide"];

/** What an export record says about the export. */
export interface ExportDetails {
  format: "csv" | "ndjson";
  count: number;
  /** More events matched than the file holds. */
  cut: boolean;
  /** The filters the file was read with, the scope included. */
  filters: ScopedQuery;
  /** What `authorize` hid from the file. */
  hidden?: HiddenField[];
}

/** The `viewer` from `authorize`, checked: an actor with an id. */
function toViewer(value: unknown): Actor | undefined {
  if (value === undefined || value === null) return undefined;
  const bad = (why: string) => new OpentrailError("CONFIG", `authorize returned a viewer ${why}.`);
  if (typeof value !== "object") throw bad("that is not an object");
  const v = value as { type?: unknown; id?: unknown; name?: unknown; onBehalfOf?: unknown };
  const text = (x: unknown) => (typeof x === "number" || typeof x === "bigint" ? String(x) : x);
  const id = text(v.id);
  if (typeof id !== "string" || id === "") throw bad("without an id");
  const type = v.type ?? "user";
  if (!ACTOR_TYPES.includes(type as ActorType)) throw bad(`whose type is not one of ${ACTOR_TYPES.join(", ")}`);
  if (v.name !== undefined && typeof v.name !== "string") throw bad("whose name is not a string");
  const onBehalfOf = text(v.onBehalfOf);
  if (onBehalfOf !== undefined && (typeof onBehalfOf !== "string" || onBehalfOf === "")) {
    throw bad("whose onBehalfOf is not an id");
  }
  const viewer: Actor = { type: type as ActorType, id };
  if (typeof v.name === "string") viewer.name = v.name;
  if (onBehalfOf !== undefined) viewer.onBehalfOf = onBehalfOf;
  return viewer;
}

/** An id from `authorize`: a string, or a number or bigint as text. Empty or missing is `undefined`. */
function scopeId(value: unknown, name: string): string | undefined {
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string")
    throw new OpentrailError("CONFIG", `authorize returned an ${name} that is not a string.`);
  return value;
}

function toScope(result: AuthorizeResult): AccessScope | undefined {
  // `return isAdmin` is easy to write and reads every organization when it is
  // true; the caller has to say so with `{ all: true }`.
  if ((result as unknown) === true) {
    throw new OpentrailError(
      "CONFIG",
      "authorize returned true. Return { all: true } to read every organization, " +
        "or { organizationId } or { actorId } to limit the read.",
    );
  }
  // Only a plain object allows. Anything else (a session, a Response, an
  // array) is refused, so a mistake never reads every organization.
  if (typeof result !== "object" || result === null) return undefined;
  const proto = Object.getPrototypeOf(result);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const unknown = Object.keys(result).filter((k) => !SCOPE_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new OpentrailError(
      "CONFIG",
      `authorize returned unknown keys: ${unknown.join(", ")}. Return an object with only ${SCOPE_KEYS.join(", ")}.`,
    );
  }
  const viewer = toViewer((result as { viewer?: unknown }).viewer);
  const hide = toHide((result as { hide?: unknown }).hide);
  // Who reads and what they can't see. Neither one allows a read by itself.
  const reader: Pick<AccessScope, "viewer" | "hide"> = {};
  if (viewer) reader.viewer = viewer;
  if (hide) reader.hide = hide;
  const all = (result as { all?: unknown }).all;
  if (all !== undefined && typeof all !== "boolean") {
    throw new OpentrailError("CONFIG", "authorize returned an all that is not true or false.");
  }
  if (all === true) {
    const limits = ["organizationId", "actorId", "actorType", "includeOnBehalfOf"].filter(
      (k) => (result as Record<string, unknown>)[k] !== undefined,
    );
    if (limits.length > 0) {
      throw new OpentrailError(
        "CONFIG",
        `authorize returned all: true with ${limits.join(", ")}. Return { all: true } alone to read every organization, or the ids alone to limit the read.`,
      );
    }
    return { ...reader };
  }
  const scope: AccessScope = { ...reader };
  // `{ organizationId: session.activeOrganizationId }` with no active
  // organization must not turn into "every organization": a key that is
  // present but empty refuses the request. The same goes for `actorId`.
  const organizationId = scopeId(result.organizationId, "organizationId");
  if (Object.hasOwn(result, "organizationId") && organizationId === undefined) return undefined;
  if (organizationId !== undefined) scope.organizationId = organizationId;
  const actorId = scopeId(result.actorId, "actorId");
  if (Object.hasOwn(result, "actorId") && actorId === undefined) return undefined;
  if (actorId !== undefined) {
    scope.actor = { id: actorId };
    if (result.actorType !== undefined) {
      if (!ACTOR_TYPES.includes(result.actorType)) {
        throw new OpentrailError(
          "CONFIG",
          `authorize returned an actorType that is not one of ${ACTOR_TYPES.join(", ")}.`,
        );
      }
      scope.actor.type = result.actorType;
    }
  } else if (result.actorType !== undefined) {
    throw new OpentrailError("CONFIG", "authorize returned an actorType without an actorId.");
  }
  const include = (result as { includeOnBehalfOf?: unknown }).includeOnBehalfOf;
  if (include !== undefined && typeof include !== "boolean") {
    throw new OpentrailError("CONFIG", "authorize returned an includeOnBehalfOf that is not true or false.");
  }
  if (include === true) {
    if (!scope.actor) throw new OpentrailError("CONFIG", "authorize returned includeOnBehalfOf without an actorId.");
    scope.actor.includeOnBehalfOf = true;
  }
  // `{}` or `{ all: false }`: nothing allowed. Only `{ all: true }` reads everything.
  if (scope.organizationId === undefined && scope.actor === undefined) return undefined;
  return scope;
}

/** The query with the scope forced in. What it asks for within the scope still narrows it. */
function applyScope(q: ScopedQuery, scope: AccessScope): ScopedQuery {
  const { organizationId, ...rest } = q;
  const id = scope.organizationId ?? organizationId;
  // Left out when there is none: this reader may read every organization.
  const out: ScopedQuery = id === undefined ? rest : { ...rest, organizationId: id };
  if (scope.actor !== undefined) {
    out.actor = { ...scope.actor };
    const type = scope.actor.type ?? q.actor?.type;
    if (type !== undefined) out.actor.type = type;
    if (q.actor?.includeOnBehalfOf === false) out.actor.includeOnBehalfOf = false;
  }
  return out;
}

/** Whether a query asks for an organization or actor that the scope rules out. */
function outsideScope(query: Pick<ScopedQuery, "organizationId" | "actor">, scope: AccessScope): boolean {
  if (scope.organizationId !== undefined && query.organizationId !== undefined) {
    if (query.organizationId !== scope.organizationId) return true;
  }
  if (scope.actor !== undefined && query.actor !== undefined) {
    if (query.actor.id !== scope.actor.id) return true;
    if (scope.actor.type !== undefined && query.actor.type !== undefined && query.actor.type !== scope.actor.type) {
      return true;
    }
  }
  return false;
}

/** Whether one event is inside the scope `authorize` allowed. */
function inScope(event: AuditEvent, scope: AccessScope): boolean {
  if (scope.organizationId !== undefined && event.organizationId !== scope.organizationId) return false;
  if (scope.actor !== undefined) {
    const own =
      event.actor.id === scope.actor.id && (scope.actor.type === undefined || event.actor.type === scope.actor.type);
    const forThem = scope.actor.includeOnBehalfOf === true && event.actor.onBehalfOf === scope.actor.id;
    if (!own && !forThem) return false;
  }
  return true;
}

function toScopedQuery(q: HandlerQuery): ScopedQuery {
  const out: ScopedQuery = {};
  if (q.target) out.target = q.target;
  if (q.actor) out.actor = q.actor;
  if (q.onBehalfOf !== undefined) out.onBehalfOf = q.onBehalfOf;
  if (q.action) out.action = q.action;
  if (q.organizationId !== undefined) out.organizationId = q.organizationId;
  if (q.traceId !== undefined) out.traceId = q.traceId;
  if (q.outcome !== undefined) out.outcome = q.outcome;
  if (q.search !== undefined) out.search = q.search;
  if (q.from) out.from = q.from;
  if (q.to) out.to = q.to;
  if (q.limit !== undefined) out.limit = q.limit;
  if (q.cursor !== undefined) out.cursor = q.cursor;
  return out;
}

function pickActions(all: ActionMap | undefined, events: AuditEvent[]): ActionMap {
  const out: ActionMap = {};
  if (!all) return out;
  for (const e of events) {
    const def = all[e.action];
    if (def && Object.hasOwn(all, e.action)) out[e.action] = def;
  }
  return out;
}

export function normalizeBasePath(basePath: string | undefined): string {
  const p = (basePath ?? "/api/audit").trim();
  if (p === "" || p === "/") return "";
  return `/${p.replace(/^\/+|\/+$/g, "")}`;
}

/** Builds the `Request` to `Response` handler behind `audit.handler`. */
export function createHandler(deps: HandlerDeps): Handler {
  let warnedNoAuthorize = false;
  /** The `authorize` an `audit.api` call brought, by the request it made. */
  const callAuthorize = new WeakMap<Request, Authorize>();
  const origins = createOriginGuard(deps.trustedOrigins, deps.disableCSRFCheck ?? false);
  const limiter = createRateLimiter(deps.rateLimit, deps.logger, deps.database, deps.plugins);

  /** The plugins' onRequest, in order: an answer, or the request to route. */
  async function pluginRequest(request: Request): Promise<{ response: Response } | { request: Request }> {
    let current = request;
    for (const plugin of deps.plugins) {
      if (!plugin.onRequest) continue;
      const out = await plugin.onRequest(current, deps.pluginCtx);
      if (out && "response" in out) return { response: out.response };
      if (out && "request" in out) {
        // A request the plugin made has no address from the Node bridge: keep the one it had.
        if (!bridgedIp(out.request)) setBridgedIp(out.request, bridgedIp(current));
        current = out.request;
      }
    }
    return { request: current };
  }

  /** The plugins' onResponse, in order, each seeing the one before's change. */
  async function pluginResponse(response: Response): Promise<Response> {
    let current = response;
    for (const plugin of deps.plugins) {
      if (!plugin.onResponse) continue;
      const out = await plugin.onResponse(current, deps.pluginCtx);
      if (out && "response" in out) current = out.response;
    }
    return current;
  }

  /** The request's path under basePath, or `undefined` outside it. */
  function under(request: Request): string | undefined {
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (deps.basePath !== "" && path !== deps.basePath && !path.startsWith(`${deps.basePath}/`)) return undefined;
    return path.slice(deps.basePath.length) || "/";
  }

  /** The route a path reaches, its parameters left as they are written: `/events/:id`. */
  function routeOf(sub: string): string {
    if (sub === "/feed" || sub === "/export" || sub === "/actions") return sub;
    if (matchPath("/events/:id", sub)) return "/events/:id";
    for (const plugin of deps.plugins) {
      for (const endpoint of Object.values(plugin.endpoints ?? {})) {
        if (matchPath(endpoint.path, sub)) return endpoint.path;
      }
    }
    return "*";
  }

  /** A 429 when the client has made too many requests to this route. OPTIONS isn't counted. */
  async function limited(request: Request): Promise<Response | undefined> {
    if (!limiter || request.method.toUpperCase() === "OPTIONS") return undefined;
    const sub = under(request);
    return sub === undefined ? undefined : limiter(request, sub, routeOf(sub));
  }

  async function authorizeRequest(request: Request, query: HandlerQuery): Promise<AccessScope | undefined> {
    const own = callAuthorize.get(request);
    if (own) return toScope(await own(request, query));
    if (!deps.authorize) {
      if (!warnedNoAuthorize) {
        warnedNoAuthorize = true;
        deps.logger.warn(
          "[opentrail] audit.handler refused a request because no authorize function is set. Pass authorize to opentrail() to serve the feed. If Better Auth serves it, call auth.api.getAuditFeed() instead of audit.api.feed().",
        );
      }
      return undefined;
    }
    return toScope(await deps.authorize(request, query));
  }

  const forbidden = () => errorResponse(403, "FORBIDDEN", BASE_ERROR_CODES.FORBIDDEN.message);

  /**
   * Parses the query and asks `authorize`. A refused request gets 403 even
   * when its query is bad, so only an allowed caller learns why it is bad.
   * `authorize` sees `{ endpoint, params }` alone when the query didn't parse.
   */
  async function authorized(
    request: Request,
    url: URL,
    endpoint: string,
    params: Record<string, string>,
    finish?: (q: HandlerQuery) => void,
  ): Promise<{ query: HandlerQuery; scope: AccessScope } | Response> {
    let query: HandlerQuery;
    let bad: BadRequest | undefined;
    try {
      query = parseQuery(url, endpoint, params);
      finish?.(query);
    } catch (error) {
      if (!(error instanceof BadRequest)) throw error;
      bad = error;
      query = { endpoint, params };
    }
    const scope = await authorizeRequest(request, query);
    if (!scope) return forbidden();
    if (bad) throw bad;
    // A request for another organization or person is refused, not answered
    // with the scope's events: the caller would read something other than it asked for.
    if (outsideScope(query, scope)) return forbidden();
    return { query, scope };
  }

  async function route(request: Request, corsOrigin: string | undefined): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    if (deps.basePath !== "" && path !== deps.basePath && !path.startsWith(`${deps.basePath}/`)) {
      return errorResponse(404, "NOT_FOUND", "Not found.");
    }
    const sub = path.slice(deps.basePath.length) || "/";
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") return preflight(request, corsOrigin);

    if (sub === "/feed") {
      if (method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET.", { allow: "GET" });
      const auth = await authorized(request, url, "feed", {});
      if (auth instanceof Response) return auth;
      const { query, scope } = auth;
      const result = await deps.query(applyScope(toScopedQuery(query), scope));
      const events = result.events.map((e) => hideFields(e, scope.hide));
      const body: FeedResponse = {
        events: events as unknown as WireEvent[],
        actions: pickActions(deps.actions, events),
      };
      if (result.nextCursor) body.nextCursor = result.nextCursor;
      return json(body);
    }

    if (sub === "/export" && deps.export) {
      if (method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET.", { allow: "GET" });
      const auth = await authorized(request, url, "export", {}, (q) => {
        const format = url.searchParams.get("format") || "csv";
        if (format !== "csv" && format !== "ndjson") throw new BadRequest('format must be "csv" or "ndjson".');
        q.format = format;
      });
      if (auth instanceof Response) return auth;
      const { query, scope } = auth;
      const format = query.format ?? "csv";
      const { limit, cursor, ...q } = applyScope(toScopedQuery(query), scope);
      const max = Math.min(limit ?? MAX_EXPORT_EVENTS, MAX_EXPORT_EVENTS);
      // Read in full before answering: a database error then answers 500, not a file cut short with 200.
      const file = await deps.export({
        ...q,
        ...(cursor !== undefined ? { cursor } : {}),
        format,
        max,
        signal: request.signal,
        ...(scope.hide ? { hide: scope.hide } : {}),
      });
      // Nothing was downloaded, so nothing is recorded.
      request.signal?.throwIfAborted();
      const day = new Date().toISOString().slice(0, 10);
      const headers: Record<string, string> = {
        "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
        "content-disposition": `attachment; filename="audit-events-${day}.${format}"`,
        "cache-control": "no-store",
        "opentrail-export-count": String(file.count),
        "access-control-expose-headers": "opentrail-export-count, opentrail-next-cursor",
      };
      // More events matched than one file holds: the next part starts from this cursor.
      if (file.nextCursor) headers["opentrail-next-cursor"] = file.nextCursor;
      // Who downloaded what is itself worth an event. A write that fails follows onError, like any other.
      await deps.recordExport?.(request, scope, {
        format,
        count: file.count,
        cut: Boolean(file.nextCursor),
        filters: q,
        ...(scope.hide ? { hidden: scope.hide } : {}),
      });
      return new Response(file.body, { headers });
    }

    if (sub === "/actions") {
      if (method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET.", { allow: "GET" });
      const auth = await authorized(request, url, "actions", {});
      if (auth instanceof Response) return auth;
      const body: ActionsResponse = { actions: deps.actions ?? {} };
      return json(body);
    }

    const eventParams = matchPath("/events/:id", sub);
    if (eventParams) {
      if (method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET.", { allow: "GET" });
      const auth = await authorized(request, url, "event", eventParams, (q) => {
        q.eventId = eventParams.id as string;
      });
      if (auth instanceof Response) return auth;
      const { scope } = auth;
      const event = await deps.get(eventParams.id as string);
      // Out-of-scope events answer 404, so a caller can't tell they exist.
      if (!event || !inScope(event, scope)) {
        return errorResponse(404, "NOT_FOUND", "Event not found.");
      }
      return json({ event: hideFields(event, scope.hide), actions: pickActions(deps.actions, [event]) });
    }

    // Endpoints can share a path with different methods: 405 only when none takes this one.
    const allowed = new Set<string>();
    for (const plugin of deps.plugins) {
      for (const [key, endpoint] of Object.entries(plugin.endpoints ?? {})) {
        const params = matchPath(endpoint.path, sub);
        if (!params) continue;
        const want = endpoint.method ?? "GET";
        if (method !== want) {
          allowed.add(want);
          continue;
        }
        const auth = await authorized(request, url, key, params);
        if (auth instanceof Response) return auth;
        const { query, scope } = auth;
        const out = await endpoint.handler({
          request,
          params,
          query,
          scope,
          queryEvents: async (q) => {
            // Nothing the reader may see matches. The scope's own events would be an answer to another question.
            if (outsideScope(q, scope)) return { events: [] };
            const result = await deps.query(applyScope(q, scope));
            return { ...result, events: result.events.map((e) => hideFields(e, scope.hide)) };
          },
          opentrail: deps.pluginCtx,
        });
        return out instanceof Response ? out : json(out ?? null);
      }
    }
    if (allowed.size > 0) {
      const methods = [...allowed];
      return errorResponse(405, "METHOD_NOT_ALLOWED", `Use ${methods.join(" or ")}.`, { allow: methods.join(", ") });
    }

    return errorResponse(404, "NOT_FOUND", "Not found.");
  }

  function failed(error: unknown, request: Request): Response {
    // The client has left, so nobody reads this answer and nothing went wrong.
    if (request.signal?.aborted && error === request.signal.reason) return new Response(null, { status: 499 });
    // A plugin meant it: answer as it says, without a warning.
    if (APIError.is(error)) return errorResponse(error.status, error.code, error.message, error.headers);
    if (error instanceof BadRequest) return errorResponse(400, "INVALID_QUERY", error.message);
    if (error instanceof OpentrailError && (error.code === "INVALID_QUERY" || error.code === "INVALID_CURSOR")) {
      return errorResponse(400, error.code, error.message.replace(/^\[opentrail\] /, ""));
    }
    deps.logger.warn("[opentrail] audit.handler failed.", error);
    return errorResponse(500, "INTERNAL_ERROR", BASE_ERROR_CODES.INTERNAL_ERROR.message);
  }

  /** The method and path of the route `audit.api[name]` calls. */
  function apiRoute(name: string, params: Record<string, string> = {}): { method: string; path: string } {
    const fill = (path: string) =>
      path.replace(/:([^/]+)/g, (_, key: string) => {
        const value = params[key];
        if (typeof value !== "string" || value === "") {
          throw new OpentrailError("VALIDATION", `audit.api.${name} needs params.${key}.`);
        }
        return encodeURIComponent(value);
      });
    if (name === "feed" || name === "export" || name === "actions") return { method: "GET", path: `/${name}` };
    if (name === "event") return { method: "GET", path: fill("/events/:id") };
    for (const plugin of deps.plugins) {
      const endpoint = plugin.endpoints?.[name];
      if (endpoint) return { method: endpoint.method ?? "GET", path: fill(endpoint.path) };
    }
    throw new OpentrailError("VALIDATION", `audit.api has no route named "${name}".`);
  }

  /**
   * Runs a route as a request with these headers would, `authorize` first,
   * as Better Auth's `auth.api`: without the rate limit, the plugins'
   * onRequest and onResponse or the origin check. Answers with the route's
   * data, or throws an `APIError` with its status and code.
   */
  async function call(name: string, input: ApiCall = {}): Promise<unknown> {
    const { method, path } = apiRoute(name, input.params);
    const url = new URL(`http://localhost${deps.basePath}${path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      for (const one of Array.isArray(value) ? value : [value]) {
        if (one === undefined || one === null) continue;
        url.searchParams.append(key, one instanceof Date ? one.toISOString() : String(one));
      }
    }
    const headers = new Headers(input.headers);
    let body: string | undefined;
    if (input.body !== undefined) {
      body = JSON.stringify(input.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    const request = new Request(url, { method, headers, body });
    if (input.authorize) callAuthorize.set(request, input.authorize);
    let response: Response;
    try {
      response = await route(request, undefined);
    } catch (error) {
      response = failed(error, request);
    }
    if (input.asResponse) return response;
    // A file, or a Response a plugin made itself, goes back as it is.
    if (!(DATA in response)) return response;
    const data = (response as { [DATA]: unknown })[DATA];
    if (response.ok) return data;
    const error = (data as { error?: { code: string; message: string } } | null)?.error;
    throw new APIError(response.status, error ?? { code: "INTERNAL_ERROR" }, { headers: response.headers });
  }

  const handle = async (request: Request): Promise<Response> => {
    let corsOrigin: string | undefined;
    let response: Response;
    try {
      corsOrigin = await origins.corsOrigin(request);
      // As Better Auth: the rate limit, the plugins' onRequest, then the origin check and the route.
      const limit = await limited(request);
      const before = limit ? { response: limit } : await pluginRequest(request);
      if ("response" in before) response = before.response;
      else {
        let answer: Response;
        try {
          answer = (await origins.check(before.request)) ?? (await route(before.request, corsOrigin));
        } catch (error) {
          answer = failed(error, request);
        }
        response = await pluginResponse(answer);
      }
    } catch (error) {
      response = failed(error, request);
    }
    // Errors too, so the page on the other origin can read why.
    return corsOrigin ? withCors(response, corsOrigin) : response;
  };
  return Object.assign(handle, { call });
}
