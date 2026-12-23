import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { type Actor, type Authorize, defineActions, headersContext, OpentrailError, parseTraceparent } from "../index";
import { type NodeHeaders, nodeHeaders } from "../node-headers";
import { cleanIp, inIpRange, ipBytes, ipRange } from "../request";
import {
  checkRoles,
  type FeedApi,
  type FeedEndpoints,
  type FeedOptions,
  feedEndpoints,
  type RolesAccess,
  reachOf,
  roleScope,
} from "./feed";

export type {
  FeedAccess,
  FeedApi,
  FeedEndpoints,
  FeedOptions,
  FeedQuery,
  FeedSession,
  RoleAccess,
  RolesAccess,
} from "./feed";

/**
 * The actions this plugin records. Spread them into `defineActions` when the
 * app uses `strictActions`, or to get them in `audit.$Infer`:
 *
 * ```ts
 * actions: defineActions({ ...authActions, "invoice.updated": { target: "invoice" } })
 * ```
 *
 * They carry no `message`: `opentrail/react` has wording for them that reads
 * well whether people act on their own account or on someone else's.
 */
export const authActions = defineActions({
  "user.signed_up": { target: "user" },
  "user.signed_in": { target: "user" },
  "user.signed_out": { target: "user" },
  "user.deleted": { target: "user" },
  "user.password_changed": { target: "user" },
  "user.password_reset": { target: "user" },
  "user.email_verified": { target: "user" },
  "user.email_changed": { target: "user" },
  "user.two_factor_enabled": { target: "user" },
  "user.two_factor_disabled": { target: "user" },
  "user.impersonation_started": { target: "user" },
  "user.impersonation_stopped": { target: "user" },
  "user.banned": { target: "user" },
  "user.unbanned": { target: "user" },
  "user.role_changed": { target: "user" },
  "user.password_set": { target: "user" },
  "user.session_revoked": { target: "user" },
  "user.account_linked": { target: "user" },
  "user.account_unlinked": { target: "user" },
  "user.passkey_added": { target: "user" },
  "user.passkey_removed": { target: "user" },
  "api_key.created": { target: "api_key" },
  "api_key.updated": { target: "api_key" },
  "api_key.deleted": { target: "api_key" },
  "organization.member_added": { target: "user" },
  "organization.member_removed": { target: "user" },
  "organization.member_role_changed": { target: "user" },
  "organization.invitation_sent": { target: "invitation" },
  "organization.invitation_canceled": { target: "invitation" },
  "organization.invitation_rejected": { target: "invitation" },
  "organization.created": { target: "organization" },
  "organization.updated": { target: "organization" },
  "organization.deleted": { target: "organization" },
});

export type AuthAction = keyof typeof authActions;

/** The part of an Opentrail instance the plugin uses. */
export interface AuditLogger {
  // biome-ignore lint/suspicious/noExplicitAny: accepts any Opentrail instance, whatever its declared actions
  log(event: any): Promise<unknown>;
  /** The context the app's own Opentrail middleware set, if any. */
  context?(): { ip?: string | undefined } | undefined;
  /** `audit.api`, which the feed endpoints read through. */
  api?: FeedApi;
}

export interface OpentrailAuditOptions {
  /** The app's Opentrail instance. */
  audit: AuditLogger;
  /** Turn single events off, e.g. `{ "user.signed_in": false }`. All are on by default. */
  events?: Partial<Record<AuthAction, boolean>>;
  /**
   * Keep the email address a failed sign-in was tried with, when no account
   * has it. Off by default, because it is personal data about someone who may
   * not be a user.
   */
  logUnknownEmails?: boolean;
  /** `context.source` on every event. Default `"better-auth"`. */
  source?: string;
  /**
   * Serve the feed as Better Auth endpoints, under `/audit` in Better Auth's
   * path: `/api/auth/audit/feed`, `/events/:id`, `/actions` and `/export`.
   * Each needs a session, and `access` says what it reads: each person's
   * own activity by default. The app's `opentrail({ authorize })` isn't asked.
   */
  feed?: boolean | FeedOptions;
}

/** The plugin's endpoints: the feed's, unless `feed` is left out or `false`. */
type EndpointsOf<O> = O extends { feed: infer F }
  ? [F] extends [false | undefined]
    ? Record<never, never>
    : FeedEndpoints
  : Record<never, never>;

/** The parts of Better Auth's `advanced.ipAddress` that say where the client IP is. */
interface AuthIpOptions {
  ipAddressHeaders?: string[] | undefined;
  trustedProxies?: string[] | undefined;
  disableIpTracking?: boolean | undefined;
}

/**
 * The client IP, read the way Better Auth reads it for the session: from the
 * first of `ipAddressHeaders` (default `x-forwarded-for`) that gives one.
 * With `trustedProxies`, addresses are dropped from the right while they are
 * trusted proxies, and the next one is the client. Without, only a header
 * with a single address counts, since nothing says which of several to trust.
 * Unlike Better Auth, the address is kept whole, not cut to its IPv6 /64.
 */
function authIp(headers: Headers, options: AuthIpOptions | undefined): string | undefined {
  if (options?.disableIpTracking) return undefined;
  const proxies = (options?.trustedProxies ?? []).flatMap((p) => ipRange(p) ?? []);
  for (const name of options?.ipAddressHeaders ?? ["x-forwarded-for"]) {
    const entries = (headers.get(name) ?? "")
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    let ip: string | undefined;
    if (proxies.length > 0) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const bytes = ipBytes(entries[i] as string);
        if (!bytes) break;
        if (!proxies.some((p) => inIpRange(bytes, p))) {
          ip = entries[i];
          break;
        }
      }
    } else if (entries.length === 1) ip = entries[0];
    const clean = cleanIp(ip);
    if (clean) return clean;
  }
  return undefined;
}

// Better Auth's endpoint context is large and changes between versions; the
// plugin reads a few fields from it and checks each one.
// biome-ignore lint/suspicious/noExplicitAny: see above
type Ctx = any;

interface UserLike {
  id: string;
  name?: string | null;
  email?: string | null;
  emailVerified?: boolean | null;
  twoFactorEnabled?: boolean | null;
}

interface SessionLike {
  user: UserLike;
  session: { impersonatedBy?: string | null; activeOrganizationId?: string | null; token?: string };
}

interface AccountLike {
  userId?: string;
  providerId?: string;
}

/** A passkey as the passkey plugin stores it. Its public key and credential id are never recorded. */
interface PasskeyLike {
  id?: string;
  name?: string | null;
  userId?: string;
  deviceType?: string;
}

/** An API key as the api-key plugin stores it, without its hash. Its key is never recorded. */
interface ApiKeyLike {
  id?: string;
  name?: string | null;
  enabled?: boolean;
  expiresAt?: Date | string | null;
  /** The user, or the organization, that owns it. */
  referenceId?: string;
}

interface OrganizationLike {
  id?: string;
  name?: string;
  slug?: string;
  logo?: string | null;
}

interface InvitationLike {
  id?: string;
  email?: string;
  role?: string;
  organizationId?: string;
}

function organizationTarget(org: OrganizationLike & { id: string }): {
  type: "organization";
  id: string;
  name?: string;
} {
  return org.name ? { type: "organization", id: org.id, name: org.name } : { type: "organization", id: org.id };
}

function invitationTarget(invitation: InvitationLike & { id: string }): { type: string; id: string; name?: string } {
  return invitation.email
    ? { type: "invitation", id: invitation.id, name: invitation.email }
    : { type: "invitation", id: invitation.id };
}

function apiKeyTarget(key: ApiKeyLike & { id: string }): { type: "api_key"; id: string; name?: string } {
  return key.name ? { type: "api_key", id: key.id, name: key.name } : { type: "api_key", id: key.id };
}

interface MemberLike {
  id: string;
  userId: string;
  organizationId: string;
  role: string;
}

/** Paths that finish a sign-in when they set a new session. */
const SIGN_IN_PATHS = new Set([
  "/verify-email",
  "/magic-link/verify",
  "/email-otp/verify-email",
  "/two-factor/verify-totp",
  "/two-factor/verify-otp",
  "/two-factor/verify-backup-code",
  "/passkey/verify-authentication",
  "/phone-number/verify",
  "/siwe/verify",
  "/one-tap/callback",
  "/one-time-token/verify",
]);

const VERIFY_EMAIL_PATHS = new Set(["/verify-email", "/email-otp/verify-email"]);

/** Routes that set a new password for someone signed out: with a link, or a code by email or phone. */
const RESET_PASSWORD_PATHS = new Set(["/reset-password", "/email-otp/reset-password", "/phone-number/reset-password"]);

/** Routes where someone signed in changes their own email. */
const CHANGE_EMAIL_PATHS = new Set(["/change-email", "/email-otp/change-email"]);

/** The admin plugin's routes that change a user: what changed is read before and after. */
const ADMIN_USER_PATHS = new Set(["/admin/set-role", "/admin/update-user", "/admin/ban-user", "/admin/unban-user"]);

/** Routes that end sessions, and how many: one, the caller's others, or all of someone's. */
const SESSION_REVOKE_PATHS: Record<string, "one" | "others" | "all"> = {
  "/revoke-session": "one",
  "/revoke-other-sessions": "others",
  "/revoke-sessions": "all",
  "/admin/revoke-user-session": "one",
  "/admin/revoke-user-sessions": "all",
};

/** A date as ISO text, for metadata. */
function isoOf(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Plugins whose after hooks decide whether a sign-in finished, so they must run before this one's. */
const DECIDES_SIGN_IN: Record<string, string> = { "two-factor": "twoFactor()" };

/** Better Auth's two-factor plugin keeps a pending sign-in in this cookie between the password and the code. */
const TWO_FACTOR_COOKIE = "two_factor";

/** Routes that start a session and say so another way: `user.signed_up` and `user.password_changed`. */
function startsSessionOtherwise(path: string): boolean {
  return path.startsWith("/sign-up/") || path === "/change-password";
}

function isSignInPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  return (
    path.startsWith("/sign-in/") ||
    path.startsWith("/callback/") ||
    path.startsWith("/oauth2/callback/") ||
    SIGN_IN_PATHS.has(path)
  );
}

/** An `APIError` with a 4xx or 5xx status. Redirects are errors in Better Auth but mean success. */
function failedStatus(returned: unknown): { code?: string } | undefined {
  if (!(returned instanceof Error)) return undefined;
  const status = (returned as { statusCode?: unknown }).statusCode;
  if (typeof status !== "number" || status < 400) return undefined;
  const body = (returned as { body?: { code?: unknown } }).body;
  return typeof body?.code === "string" ? { code: body.code } : {};
}

/**
 * `"/sign-in/email"` is `"email"`, `"/callback/google"` is `"google"`,
 * `"/magic-link/verify"` is `"magic-link"`, `"/sso/callback/acme"` is `"sso"`.
 */
function methodOf(ctx: Ctx): string | undefined {
  const path: unknown = ctx?.path;
  if (typeof path !== "string") return undefined;
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "sign-in" || parts[0] === "sign-up") return parts[1];
  if (parts[0] === "callback" || (parts[0] === "oauth2" && parts[1] === "callback")) {
    const id = ctx?.params?.id ?? ctx?.params?.providerId ?? parts.at(-1);
    return typeof id === "string" ? id : undefined;
  }
  if (parts[0] === "verify-email") return "email-verification";
  return parts[0];
}

function userActor(user: UserLike): Actor {
  const actor: Actor = { type: "user", id: user.id };
  if (user.name) actor.name = user.name;
  return actor;
}

/** The person acting. An admin impersonating someone acts on their behalf. */
function sessionActor(session: SessionLike): Actor {
  const impersonator = session.session.impersonatedBy;
  if (impersonator) return { type: "user", id: impersonator, onBehalfOf: session.user.id };
  return userActor(session.user);
}

/**
 * Who did something with their own account, and in which organization: the one
 * active in their session, when there is one. Without a session, `user` did it.
 */
function actedBy(session: SessionLike | null, user?: UserLike): { actor: Actor; organizationId?: string } {
  if (!session) return { actor: userActor(user as UserLike) };
  const organizationId = session.session.activeOrganizationId;
  return organizationId ? { actor: sessionActor(session), organizationId } : { actor: sessionActor(session) };
}

function userTarget(user: UserLike): { type: "user"; id: string; name?: string } {
  const target: { type: "user"; id: string; name?: string } = { type: "user", id: user.id };
  if (user.name) target.name = user.name;
  return target;
}

/**
 * A JWT's claims, read without checking the signature. Only used for a token
 * Better Auth has checked and acted on in the same request.
 */
function jwtClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== "string") return undefined;
  try {
    const part = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0))));
    return typeof claims === "object" && claims !== null ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function defined<T extends Record<string, unknown>>(obj: T): T | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return Object.keys(out).length > 0 ? (out as T) : undefined;
}

/**
 * A Better Auth plugin that records sign-ups, sign-ins, sign-outs, password
 * changes and resets, email verification and changes, account deletion,
 * organizations and their invitations and members, with no other code. With Better Auth's
 * `twoFactor()` plugin it also records two-factor being turned on and off,
 * and with `admin()`, impersonation, bans, role changes and passwords an
 * admin sets. Sessions someone ends, linked accounts, and with Better Auth's
 * passkey and api-key plugins, passkeys and API keys are recorded too.
 *
 * ```ts
 * export const auth = betterAuth({
 *   plugins: [organization(), opentrailAudit({ audit })],
 * });
 * ```
 *
 * List it after `twoFactor()`, whose hooks decide whether a sign-in has
 * finished. Listed before it, Better Auth refuses to start, with an error that says so.
 */
export function opentrailAudit<const O extends OpentrailAuditOptions>(options: O) {
  const { audit } = options;
  const endpoints = (
    options.feed ? feedEndpoints(audit.api, options.feed === true ? {} : options.feed) : {}
  ) as EndpointsOf<O>;
  const source = options.source ?? "better-auth";
  const enabled = (action: AuthAction) => options.events?.[action] !== false;
  // Values read in a before hook for the matching after hook, per request.
  const pending = new WeakMap<
    object,
    {
      userId?: string;
      member?: MemberLike;
      email?: { userId: string; before: string };
      impersonated?: UserLike;
      /** Who the request was already signed in as. Renewing their own session isn't a sign-in. */
      signedInAs?: string;
      /** Whom a pending two-factor sign-in belongs to, from the two-factor cookie. */
      signingIn?: UserLike;
      /** The user an admin route changes, as it was before. */
      adminTarget?: UserLike & { role?: unknown; banned?: unknown };
      /** The organization an update changes, as it was before. */
      organization?: OrganizationLike;
      /** The passkey a delete removes, read before it is gone. */
      passkey?: PasskeyLike;
      /** The API key an update or delete is about, as it was before. */
      apiKey?: ApiKeyLike;
      /** The sessions a revoke ends, counted before it runs, and who ends them. */
      sessions?: { userId: string; count: number; by: ReturnType<typeof actedBy> };
    }
  >();
  // Requests that started a session. Better Auth's own paths are known; SSO, device sign-in and any
  // other plugin's are found by this, whatever their path.
  const startedSession = new WeakSet<object>();
  // Users created in this request: the account a sign-up makes alongside one isn't a link.
  const createdUsers = new WeakMap<object, Set<string>>();
  const remember = (ctx: Ctx, values: NonNullable<ReturnType<typeof pending.get>>) =>
    pending.set(ctx.context, { ...pending.get(ctx.context), ...values });

  async function record(
    ctx: Ctx,
    action: AuthAction,
    event: {
      actor: Actor;
      target?: { type: string; id: string; name?: string };
      outcome?: "success" | "failure";
      organizationId?: string;
      changes?: Record<string, { before: unknown; after: unknown }>;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    if (!enabled(action)) return;
    const headers: unknown = ctx?.headers ?? ctx?.request?.headers;
    let context: Record<string, string | undefined> = { source };
    if (headers instanceof Headers) {
      const fromHeaders = headersContext(headers);
      const rawId = headers.get("x-request-id");
      context = {
        ...context,
        // The app's own Opentrail middleware may know the connection's address (Express's req.ip), so
        // its IP stays. Otherwise read it as Better Auth does, so it matches the session.
        ip:
          audit.context?.()?.ip === undefined ? authIp(headers, ctx?.context?.options?.advanced?.ipAddress) : undefined,
        userAgent: fromHeaders.userAgent,
        // Only a real, valid request id (checked by the core); otherwise one set by the app's own middleware stays.
        requestId: rawId && rawId === fromHeaders.requestId ? rawId : undefined,
        // Likewise only a real trace id, from a W3C traceparent header.
        traceId: parseTraceparent(headers.get("traceparent")),
      };
    }
    const metadata = event.metadata ? defined(event.metadata) : undefined;
    await audit.log({
      action,
      outcome: event.outcome ?? "success",
      actor: event.actor,
      ...(event.target ? { target: event.target } : {}),
      ...(event.organizationId ? { organizationId: event.organizationId } : {}),
      ...(event.changes ? { changes: event.changes } : {}),
      ...(metadata ? { metadata } : {}),
      context: defined(context),
    });
  }

  async function findUser(ctx: Ctx, userId: string): Promise<UserLike | null> {
    try {
      return (await ctx.context.internalAdapter.findUserById(userId)) ?? null;
    } catch {
      return null;
    }
  }

  /** The person a request without a session names, by the email, username or phone number in its body. */
  async function userByLogin(
    ctx: Ctx,
    body: { email?: unknown; username?: unknown; phoneNumber?: unknown },
  ): Promise<UserLike | null> {
    try {
      if (typeof body.email === "string") {
        return (await ctx.context.internalAdapter.findUserByEmail(body.email.toLowerCase()))?.user ?? null;
      }
      const field = typeof body.username === "string" ? "username" : "phoneNumber";
      let value = body[field];
      if (typeof value !== "string") return null;
      if (field === "username") {
        // As the username() plugin stores it: in lower case, or as its own option says.
        const plugins: { id?: unknown; options?: { usernameNormalization?: unknown } }[] =
          ctx.context.options?.plugins ?? [];
        const normalize = plugins.find((p) => p?.id === "username")?.options?.usernameNormalization;
        if (typeof normalize === "function") value = normalize(value);
        else if (normalize !== false) value = value.toLowerCase();
      }
      const where = [{ field, value }];
      return (await ctx.context.adapter.findOne({ model: "user", where })) ?? null;
    } catch {
      return null;
    }
  }

  async function findMember(ctx: Ctx, memberId: unknown): Promise<MemberLike | null> {
    if (typeof memberId !== "string") return null;
    try {
      return await ctx.context.adapter.findOne({ model: "member", where: [{ field: "id", value: memberId }] });
    } catch {
      return null;
    }
  }

  /** The signed-in user making this request, if any. */
  function currentSession(ctx: Ctx): SessionLike | null {
    const s = ctx?.context?.session;
    return s?.user && s?.session ? (s as SessionLike) : null;
  }

  /**
   * The request's session, read from its cookie on a copy of the context: the
   * read doesn't cache the session for the endpoint, refresh it or set cookies.
   */
  async function readSession(ctx: Ctx): Promise<SessionLike | null> {
    if (!ctx?.headers) return null;
    const copy = { ...ctx, context: { ...ctx.context, session: null }, responseHeaders: new Headers() };
    const read = (await getSessionFromCtx(copy, { disableRefresh: true }).catch(() => null)) as SessionLike | null;
    return read?.user && read.session ? read : null;
  }

  /** Like `currentSession`, reading the session cookie when an endpoint's middleware kept the session to itself. */
  async function resolveSession(ctx: Ctx): Promise<SessionLike | null> {
    return currentSession(ctx) ?? (await readSession(ctx));
  }

  /** The person a pending two-factor sign-in belongs to, from the two-factor cookie. */
  async function twoFactorUser(ctx: Ctx): Promise<UserLike | null> {
    const cookie = ctx.context.createAuthCookie?.(TWO_FACTOR_COOKIE);
    if (!cookie) return null;
    const identifier: unknown = await ctx.getSignedCookie(cookie.name, ctx.context.secret).catch(() => null);
    if (typeof identifier !== "string") return null;
    const found = await ctx.context.internalAdapter.findVerificationValue(identifier).catch(() => null);
    if (!found?.value || new Date(found.expiresAt).getTime() <= Date.now()) return null;
    return ((await ctx.context.internalAdapter.findUserById(found.value).catch(() => null)) as UserLike | null) ?? null;
  }

  /**
   * The sessions a revoke route is about to end, read before it runs: after
   * it, they are gone. Tokens are only used to look sessions up, never kept.
   */
  async function sessionsToEnd(ctx: Ctx): Promise<NonNullable<ReturnType<typeof pending.get>>["sessions"]> {
    const adapter = ctx.context.internalAdapter;
    const caller = await resolveSession(ctx);
    if (!caller) return undefined;
    // An admin's own organization has nothing to do with whose sessions they end.
    const by = ctx.path.startsWith("/admin/") ? { actor: sessionActor(caller) } : actedBy(caller);
    const body = (ctx.body ?? {}) as { token?: unknown; sessionToken?: unknown; userId?: unknown };
    const active = async (userId: string) =>
      ((await adapter.listSessions(userId).catch(() => [])) as { token: string; expiresAt: Date | string }[]).filter(
        (s) => new Date(s.expiresAt).getTime() > Date.now(),
      );
    switch (ctx.path) {
      case "/revoke-session":
      case "/admin/revoke-user-session": {
        const token = ctx.path === "/revoke-session" ? body.token : body.sessionToken;
        if (typeof token !== "string") return undefined;
        const found = await adapter.findSession(token).catch(() => null);
        const userId: unknown = found?.session?.userId;
        if (typeof userId !== "string") return undefined;
        // A person may only end their own: Better Auth ignores anyone else's token.
        if (ctx.path === "/revoke-session" && userId !== caller.user.id) return undefined;
        return { userId, count: 1, by };
      }
      case "/revoke-other-sessions": {
        const others = (await active(caller.user.id)).filter((s) => s.token !== caller.session.token);
        return { userId: caller.user.id, count: others.length, by };
      }
      case "/revoke-sessions":
        return { userId: caller.user.id, count: (await active(caller.user.id)).length, by };
      case "/admin/revoke-user-sessions": {
        if (typeof body.userId !== "string" && typeof body.userId !== "number") return undefined;
        const userId = String(body.userId);
        return { userId, count: (await active(userId)).length, by };
      }
      default:
        return undefined;
    }
  }

  async function memberEvent(
    ctx: Ctx,
    action: "organization.member_added" | "organization.member_removed" | "organization.member_role_changed",
    member: MemberLike | undefined,
    extra: { changes?: Record<string, { before: unknown; after: unknown }>; metadata?: Record<string, unknown> } = {},
  ) {
    if (!member?.userId || !member.organizationId) return;
    const session = await resolveSession(ctx);
    const user =
      session && session.user.id === member.userId
        ? session.user
        : ((await findUser(ctx, member.userId)) ?? { id: member.userId });
    await record(ctx, action, {
      actor: session ? sessionActor(session) : { type: "system", id: "system" },
      target: userTarget(user),
      organizationId: member.organizationId,
      ...extra,
      metadata: { memberId: member.id, role: member.role, ...extra.metadata },
    });
  }

  const succeeded = (ctx: Ctx) => failedStatus(ctx?.context?.returned) === undefined;

  return {
    id: "opentrail-audit",
    endpoints,
    init(ctx: Ctx) {
      // After hooks run in the order plugins are listed. Listed before twoFactor(), this
      // plugin would see the password step's session before two-factor takes it back.
      const ids: unknown[] = (ctx?.options?.plugins ?? []).map((p: { id?: unknown }) => p?.id);
      const at = ids.indexOf("opentrail-audit");
      // Own keys only: "constructor" is in every object.
      const later = ids
        .slice(at + 1)
        .find((id): id is string => typeof id === "string" && Object.hasOwn(DECIDES_SIGN_IN, id));
      // Both read the member, which only the organization() plugin keeps.
      const feed = typeof options.feed === "object" ? options.feed : undefined;
      if ((feed?.access === "organization" || typeof feed?.access === "object") && !ids.includes("organization")) {
        throw new OpentrailError(
          "CONFIG",
          "opentrailAudit({ feed: { access } }) looks up the person's place in the organization: add Better Auth's organization() plugin.",
        );
      }
      if (at !== -1 && later) {
        const name = DECIDES_SIGN_IN[later];
        throw new OpentrailError(
          "CONFIG",
          `List opentrailAudit() after ${name} in Better Auth's plugins. ` +
            `Listed before it, the password step of a sign-in that still needs a second factor would be recorded as a sign-in.`,
        );
      }
      return {
        options: {
          databaseHooks: {
            account: {
              create: {
                // A link: a provider's account added to someone who already had an account, whether
                // they linked it while signed in or signed in through it with their verified email.
                async after(account: AccountLike, ctx: Ctx | null) {
                  const userId = account.userId;
                  // Passwords have their own events; an account made with a new user is a sign-up.
                  if (!ctx?.context || !userId || !account.providerId || account.providerId === "credential") return;
                  if (createdUsers.get(ctx.context)?.has(userId)) return;
                  const user = (await findUser(ctx, userId)) ?? { id: userId };
                  const session = await resolveSession(ctx);
                  await record(ctx, "user.account_linked", {
                    ...actedBy(session, user),
                    target: userTarget(user),
                    metadata: { provider: account.providerId },
                  });
                },
              },
              delete: {
                async after(account: AccountLike, ctx: Ctx | null) {
                  // Only an unlink: deleting a user deletes their accounts too.
                  if (ctx?.path !== "/unlink-account" || !account.userId || !account.providerId) return;
                  const user = (await findUser(ctx, account.userId)) ?? { id: account.userId };
                  const session = await resolveSession(ctx);
                  await record(ctx, "user.account_unlinked", {
                    ...actedBy(session, user),
                    target: userTarget(user),
                    metadata: { provider: account.providerId },
                  });
                },
              },
            },
            session: {
              create: {
                async after(_session: unknown, ctx: Ctx | null) {
                  if (ctx?.context) startedSession.add(ctx.context);
                },
              },
            },
            user: {
              create: {
                // Covers every way in: email, social, magic link, admin-created users.
                async after(user: UserLike, ctx: Ctx | null) {
                  if (ctx?.context)
                    createdUsers.set(ctx.context, (createdUsers.get(ctx.context) ?? new Set()).add(user.id));
                  const session = ctx ? currentSession(ctx) : null;
                  await record(ctx, "user.signed_up", {
                    ...actedBy(session, user),
                    target: userTarget(user),
                    metadata: { method: methodOf(ctx) },
                  });
                },
              },
              update: {
                async after(user: UserLike, ctx: Ctx | null) {
                  if (!ctx) return;
                  // A new email, from the routes that change it or the link that confirms it.
                  const from = pending.get(ctx.context)?.email;
                  if (from && from.userId === user.id && user.email && user.email !== from.before) {
                    const session = currentSession(ctx);
                    await record(ctx, "user.email_changed", {
                      ...actedBy(session, user),
                      target: userTarget(user),
                      changes: { email: { before: from.before, after: user.email } },
                    });
                    return;
                  }
                  // The twoFactor() plugin changes the user only to turn two-factor on or off.
                  if (String(ctx.path).startsWith("/two-factor/") && typeof user.twoFactorEnabled === "boolean") {
                    const session = await resolveSession(ctx);
                    await record(ctx, user.twoFactorEnabled ? "user.two_factor_enabled" : "user.two_factor_disabled", {
                      ...actedBy(session, user),
                      target: userTarget(user),
                    });
                    return;
                  }
                  if (!VERIFY_EMAIL_PATHS.has(ctx.path) || user.emailVerified !== true) return;
                  await record(ctx, "user.email_verified", { actor: userActor(user), target: userTarget(user) });
                },
              },
              delete: {
                // Runs once the deletion has committed.
                async after(user: UserLike, ctx: Ctx | null) {
                  const session = ctx ? currentSession(ctx) : null;
                  await record(ctx, "user.deleted", {
                    ...actedBy(session, user),
                    target: userTarget(user),
                  });
                },
              },
            },
          },
        },
      };
    },
    hooks: {
      before: [
        {
          matcher: (ctx: Ctx) => ctx?.path === "/organization/update",
          handler: createAuthMiddleware(async (ctx) => {
            // As Better Auth reads it: the one named, or the person's active organization.
            const named: unknown = (ctx.body as { organizationId?: unknown } | undefined)?.organizationId;
            const id =
              typeof named === "string" && named ? named : (await resolveSession(ctx))?.session.activeOrganizationId;
            if (!id) return;
            const found = (await ctx.context.adapter
              .findOne({ model: "organization", where: [{ field: "id", value: id }] })
              .catch(() => null)) as OrganizationLike | null;
            if (found) remember(ctx, { organization: found });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/passkey/delete-passkey",
          handler: createAuthMiddleware(async (ctx) => {
            const id: unknown = (ctx.body as { id?: unknown } | undefined)?.id;
            if (typeof id !== "string") return;
            const found = (await ctx.context.adapter
              .findOne({ model: "passkey", where: [{ field: "id", value: id }] })
              .catch(() => null)) as PasskeyLike | null;
            if (found) remember(ctx, { passkey: found });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/api-key/update" || ctx?.path === "/api-key/delete",
          handler: createAuthMiddleware(async (ctx) => {
            const keyId: unknown = (ctx.body as { keyId?: unknown } | undefined)?.keyId;
            if (typeof keyId !== "string") return;
            const found = (await ctx.context.adapter
              .findOne({ model: "apikey", where: [{ field: "id", value: keyId }] })
              .catch(() => null)) as ApiKeyLike | null;
            if (found) remember(ctx, { apiKey: found });
          }),
        },
        {
          matcher: (ctx: Ctx) => typeof ctx?.path === "string" && ADMIN_USER_PATHS.has(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const userId: unknown = (ctx.body as { userId?: unknown } | undefined)?.userId;
            if (typeof userId !== "string" && typeof userId !== "number") return;
            const user = await findUser(ctx, String(userId));
            if (user) remember(ctx, { adminTarget: user });
          }),
        },
        {
          matcher: (ctx: Ctx) => typeof ctx?.path === "string" && Object.hasOwn(SESSION_REVOKE_PATHS, ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const ended = await sessionsToEnd(ctx);
            if (ended) remember(ctx, { sessions: ended });
          }),
        },
        {
          // The session is gone once sign-out finishes, so read the actor first.
          matcher: (ctx: Ctx) => ctx?.path === "/sign-out",
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("user.signed_out")) return;
            const session = (await getSessionFromCtx(ctx, { disableRefresh: true }).catch(
              () => null,
            )) as SessionLike | null;
            if (!session) return;
            await record(ctx, "user.signed_out", { ...actedBy(session), target: userTarget(session.user) });
          }),
        },
        {
          // The reset token is used up by the time the after hook runs, so find its user first.
          matcher: (ctx: Ctx) => ctx?.path === "/reset-password",
          handler: createAuthMiddleware(async (ctx) => {
            const token: unknown = (ctx.body as { token?: unknown } | undefined)?.token ?? ctx.query?.token;
            if (typeof token !== "string" || !enabled("user.password_reset")) return;
            const found = await ctx.context.internalAdapter
              .findVerificationValue(`reset-password:${token}`)
              .catch(() => null);
            if (found?.value) pending.set(ctx.context, { userId: found.value });
          }),
        },
        {
          // Keep the old email: the user is changed before the after hook runs.
          matcher: (ctx: Ctx) => CHANGE_EMAIL_PATHS.has(ctx?.path),
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("user.email_changed")) return;
            const session = await readSession(ctx);
            if (session?.user.email) remember(ctx, { email: { userId: session.user.id, before: session.user.email } });
          }),
        },
        {
          // The link that confirms a new email carries the old one.
          matcher: (ctx: Ctx) => ctx?.path === "/verify-email",
          handler: createAuthMiddleware(async (ctx) => {
            const claims = jwtClaims(ctx.query?.token);
            if (!enabled("user.email_changed") || typeof claims?.updateTo !== "string") return;
            if (typeof claims.userId === "string" && typeof claims.email === "string") {
              remember(ctx, { email: { userId: claims.userId, before: claims.email } });
            }
          }),
        },
        {
          // The impersonation session is gone once stopping finishes, so read whom it was for first.
          matcher: (ctx: Ctx) => ctx?.path === "/admin/stop-impersonating",
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("user.impersonation_stopped")) return;
            const session = await readSession(ctx);
            if (session?.session.impersonatedBy) remember(ctx, { impersonated: session.user });
          }),
        },
        {
          // Keep the old role so the event can show the change.
          matcher: (ctx: Ctx) => ctx?.path === "/organization/update-member-role",
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("organization.member_role_changed")) return;
            const member = await findMember(ctx, (ctx.body as { memberId?: unknown } | undefined)?.memberId);
            if (member) remember(ctx, { member });
          }),
        },
        {
          // Confirming an email or turning two-factor on renews the session of someone already
          // signed in: read who that was before the endpoint replaces the session.
          matcher: (ctx: Ctx) => typeof ctx?.path === "string" && SIGN_IN_PATHS.has(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("user.signed_in")) return;
            const session = await readSession(ctx);
            if (session) {
              remember(ctx, { signedInAs: session.user.id });
              return;
            }
            // The code step of a sign-in: the cookie says whose it is, even when the code is wrong.
            if (ctx.path.startsWith("/two-factor/")) {
              const user = await twoFactorUser(ctx);
              if (user) remember(ctx, { signingIn: user });
            }
          }),
        },
      ],
      after: [
        {
          matcher: (ctx: Ctx) => isSignInPath(ctx?.path),
          handler: createAuthMiddleware(async (ctx) => {
            const returned: unknown = ctx.context.returned;
            const failure = failedStatus(returned);
            const method = methodOf(ctx);
            const before = pending.get(ctx.context);
            if (!failure) {
              const newSession = ctx.context.newSession as SessionLike | null | undefined;
              // With two-factor on, the first step only asks for the second factor.
              const waitingForSecondFactor =
                typeof returned === "object" && returned !== null && "twoFactorRedirect" in returned;
              if (!newSession?.user || waitingForSecondFactor) return;
              // Someone already signed in who confirms an email or turns two-factor on gets a renewed session, not a sign-in.
              if (before?.signedInAs === newSession.user.id) return;
              await record(ctx, "user.signed_in", {
                ...actedBy(newSession),
                target: userTarget(newSession.user),
                metadata: { method },
              });
              return;
            }
            // Only sign-in forms fail in a way worth recording; failed OAuth callbacks redirect.
            const form = ctx.path.startsWith("/sign-in/") || ctx.path.startsWith("/two-factor/");
            if (!form && ctx.path !== "/phone-number/verify") return;
            // A wrong code from someone signed in, for two-factor or a new number, isn't a failed sign-in.
            if (before?.signedInAs) return;
            const body = (ctx.body ?? {}) as { email?: unknown; username?: unknown; phoneNumber?: unknown };
            const email = typeof body.email === "string" ? body.email : undefined;
            const user = before?.signingIn ?? (await userByLogin(ctx, body));
            // No password or other secret from the body is ever recorded.
            await record(ctx, "user.signed_in", {
              outcome: "failure",
              actor: user ? userActor(user) : { type: "user", id: "unknown" },
              ...(user ? { target: userTarget(user) } : {}),
              metadata: {
                method,
                reason: failure.code,
                email: !user && options.logUnknownEmails ? email : undefined,
              },
            });
          }),
        },
        {
          matcher: (ctx: Ctx) =>
            typeof ctx?.path === "string" &&
            startedSession.has(ctx.context) &&
            !isSignInPath(ctx.path) &&
            !startsSessionOtherwise(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const newSession = ctx.context.newSession as SessionLike | null | undefined;
            // An admin who starts to impersonate someone isn't that person signing in.
            if (!newSession?.user || newSession.session.impersonatedBy || failedStatus(ctx.context.returned)) return;
            // Someone already signed in gets a renewed session, not a sign-in.
            if ((await resolveSession(ctx))?.user.id === newSession.user.id) return;
            const provider: unknown = ctx.params?.providerId;
            await record(ctx, "user.signed_in", {
              ...actedBy(newSession),
              target: userTarget(newSession.user),
              metadata: { method: methodOf(ctx), provider: typeof provider === "string" ? provider : undefined },
            });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/change-password",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const session = await resolveSession(ctx);
            if (!session) return;
            await record(ctx, "user.password_changed", {
              ...actedBy(session),
              target: userTarget(session.user),
            });
          }),
        },
        {
          matcher: (ctx: Ctx) => typeof ctx?.path === "string" && ADMIN_USER_PATHS.has(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const before = pending.get(ctx.context)?.adminTarget;
            const out = ctx.context.returned as { user?: unknown } | undefined;
            // set-role, ban-user and unban-user answer { user }; update-user answers the user.
            const after = (out && typeof out === "object" && "user" in out ? out.user : out) as
              | (UserLike & { role?: unknown; banned?: unknown; banReason?: unknown; banExpires?: unknown })
              | undefined;
            if (!succeeded(ctx) || !before || !after?.id || after.id !== before.id) return;
            const session = await resolveSession(ctx);
            const actor = session ? sessionActor(session) : ({ type: "system", id: "system" } as Actor);
            const target = userTarget(after);
            const roleBefore = before.role ?? null;
            const roleAfter = after.role ?? null;
            if (roleBefore !== roleAfter) {
              await record(ctx, "user.role_changed", {
                actor,
                target,
                changes: { role: { before: roleBefore, after: roleAfter } },
              });
            }
            // ban-user and unban-user always say so; update-user only when it changes the ban.
            const banned =
              ctx.path === "/admin/ban-user" ? true : ctx.path === "/admin/unban-user" ? false : after.banned;
            const changed =
              ctx.path === "/admin/ban-user" || ctx.path === "/admin/unban-user" || !!before.banned !== !!after.banned;
            if (changed && banned === true) {
              await record(ctx, "user.banned", {
                actor,
                target,
                metadata: {
                  reason: typeof after.banReason === "string" ? after.banReason : undefined,
                  expiresAt: isoOf(after.banExpires),
                },
              });
            } else if (changed && !banned) {
              await record(ctx, "user.unbanned", { actor, target });
            }
            if (before.email && after.email && before.email !== after.email) {
              await record(ctx, "user.email_changed", {
                actor,
                target,
                changes: { email: { before: before.email, after: after.email } },
              });
            }
          }),
        },
        {
          // `setPassword` is server-only and has no path, so match its operation id.
          matcher: (ctx: Ctx) => ctx?.path === "/admin/set-user-password" || ctx?.operationId === "setPassword",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const session = await resolveSession(ctx);
            if (!session) return;
            if (ctx.path === "/admin/set-user-password") {
              const userId: unknown = (ctx.body as { userId?: unknown } | undefined)?.userId;
              if (typeof userId !== "string" && typeof userId !== "number") return;
              const user = (await findUser(ctx, String(userId))) ?? { id: String(userId) };
              await record(ctx, "user.password_set", { actor: sessionActor(session), target: userTarget(user) });
              return;
            }
            await record(ctx, "user.password_set", { ...actedBy(session), target: userTarget(session.user) });
          }),
        },
        {
          matcher: (ctx: Ctx) => typeof ctx?.path === "string" && Object.hasOwn(SESSION_REVOKE_PATHS, ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const ended = pending.get(ctx.context)?.sessions;
            const out = ctx.context.returned as { status?: unknown; success?: unknown } | undefined;
            // revoke-session and revoke-user-session answer false when the session is still there.
            if (!succeeded(ctx) || !ended || out?.status === false || out?.success === false) return;
            const user = (await findUser(ctx, ended.userId)) ?? { id: ended.userId };
            await record(ctx, "user.session_revoked", {
              ...ended.by,
              target: userTarget(user),
              metadata: { sessions: SESSION_REVOKE_PATHS[ctx.path], count: ended.count },
            });
          }),
        },
        {
          matcher: (ctx: Ctx) =>
            ctx?.path === "/passkey/verify-registration" || ctx?.path === "/passkey/delete-passkey",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const added = ctx.path === "/passkey/verify-registration";
            const key = added ? (ctx.context.returned as PasskeyLike | undefined) : pending.get(ctx.context)?.passkey;
            if (!key?.id || !key.userId) return;
            const user = (await findUser(ctx, key.userId)) ?? { id: key.userId };
            const session = await resolveSession(ctx);
            await record(ctx, added ? "user.passkey_added" : "user.passkey_removed", {
              ...actedBy(session, user),
              target: userTarget(user),
              metadata: { passkeyId: key.id, name: key.name ?? undefined, deviceType: key.deviceType },
            });
          }),
        },
        {
          matcher: (ctx: Ctx) =>
            ctx?.path === "/api-key/create" || ctx?.path === "/api-key/update" || ctx?.path === "/api-key/delete",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const body = (ctx.body ?? {}) as { keyId?: unknown; userId?: unknown; organizationId?: unknown };
            const session = await resolveSession(ctx);
            // A server call may act for a user it names, with no session.
            const actor = session ? sessionActor(session) : ({ type: "system", id: "system" } as Actor);
            const userId = session?.user.id ?? (typeof body.userId === "string" ? body.userId : undefined);
            const before = pending.get(ctx.context)?.apiKey;
            const out = ctx.context.returned as ApiKeyLike | undefined;
            const key = ctx.path === "/api-key/delete" ? before : out;
            const id = key?.id ?? (typeof body.keyId === "string" ? body.keyId : undefined);
            if (!id) return;
            // A key an organization owns has the organization as its owner, not the person.
            const owner = key?.referenceId;
            const organizationId =
              ctx.path === "/api-key/create"
                ? typeof body.organizationId === "string"
                  ? body.organizationId
                  : undefined
                : owner && owner !== userId
                  ? owner
                  : undefined;
            const base = { actor, target: apiKeyTarget({ ...key, id }), ...(organizationId ? { organizationId } : {}) };
            if (ctx.path === "/api-key/create") {
              await record(ctx, "api_key.created", { ...base, metadata: { expiresAt: isoOf(out?.expiresAt) } });
              return;
            }
            if (ctx.path === "/api-key/delete") {
              await record(ctx, "api_key.deleted", base);
              return;
            }
            const changes: Record<string, { before: unknown; after: unknown }> = {};
            for (const field of ["name", "enabled", "expiresAt"] as const) {
              const was = field === "expiresAt" ? (isoOf(before?.expiresAt) ?? null) : (before?.[field] ?? null);
              const now = field === "expiresAt" ? (isoOf(out?.expiresAt) ?? null) : (out?.[field] ?? null);
              if (before && was !== now) changes[field] = { before: was, after: now };
            }
            await record(ctx, "api_key.updated", { ...base, ...(Object.keys(changes).length ? { changes } : {}) });
          }),
        },
        {
          matcher: (ctx: Ctx) => RESET_PASSWORD_PATHS.has(ctx?.path),
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx) || !enabled("user.password_reset")) return;
            const userId = pending.get(ctx.context)?.userId;
            const user = userId
              ? ((await findUser(ctx, userId)) ?? { id: userId })
              : await userByLogin(ctx, ctx.body ?? {});
            if (!user) return;
            await record(ctx, "user.password_reset", { actor: userActor(user), target: userTarget(user) });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/admin/impersonate-user",
          handler: createAuthMiddleware(async (ctx) => {
            const out = ctx.context.returned as { session?: { impersonatedBy?: unknown }; user?: UserLike } | undefined;
            const adminId = out?.session?.impersonatedBy;
            if (!succeeded(ctx) || typeof adminId !== "string" || !out?.user?.id) return;
            const admin = (await findUser(ctx, adminId)) ?? { id: adminId };
            await record(ctx, "user.impersonation_started", { actor: userActor(admin), target: userTarget(out.user) });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/admin/stop-impersonating",
          handler: createAuthMiddleware(async (ctx) => {
            const impersonated = pending.get(ctx.context)?.impersonated;
            const admin = (ctx.context.returned as { user?: UserLike } | undefined)?.user;
            if (!succeeded(ctx) || !impersonated || !admin?.id) return;
            await record(ctx, "user.impersonation_stopped", {
              actor: userActor(admin),
              target: userTarget(impersonated),
            });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/organization/invite-member",
          handler: createAuthMiddleware(async (ctx) => {
            const invitation = ctx.context.returned as
              | { id?: string; email?: string; role?: string; organizationId?: string }
              | undefined;
            if (!succeeded(ctx) || !invitation?.id || !invitation.organizationId) return;
            const session = await resolveSession(ctx);
            const target: { type: string; id: string; name?: string } = { type: "invitation", id: invitation.id };
            if (invitation.email) target.name = invitation.email;
            await record(ctx, "organization.invitation_sent", {
              actor: session ? sessionActor(session) : { type: "system", id: "system" },
              target,
              organizationId: invitation.organizationId,
              metadata: { role: invitation.role },
            });
          }),
        },
        {
          matcher: (ctx: Ctx) =>
            ctx?.path === "/organization/create" ||
            ctx?.path === "/organization/update" ||
            ctx?.path === "/organization/delete",
          handler: createAuthMiddleware(async (ctx) => {
            const org = ctx.context.returned as OrganizationLike | undefined;
            if (!succeeded(ctx) || !org?.id) return;
            const session = await resolveSession(ctx);
            // A server call that makes one for a user it names has no session: the system did it.
            const actor = session ? sessionActor(session) : ({ type: "system", id: "system" } as Actor);
            const base = { actor, target: organizationTarget({ ...org, id: org.id }), organizationId: org.id };
            if (ctx.path === "/organization/create") {
              await record(ctx, "organization.created", { ...base, metadata: { slug: org.slug } });
              return;
            }
            if (ctx.path === "/organization/delete") {
              await record(ctx, "organization.deleted", base);
              return;
            }
            const before = pending.get(ctx.context)?.organization;
            const changes: Record<string, { before: unknown; after: unknown }> = {};
            for (const field of ["name", "slug", "logo"] as const) {
              const was = before?.[field] ?? null;
              const now = org[field] ?? null;
              if (before && was !== now) changes[field] = { before: was, after: now };
            }
            await record(ctx, "organization.updated", { ...base, ...(Object.keys(changes).length ? { changes } : {}) });
          }),
        },
        {
          matcher: (ctx: Ctx) =>
            ctx?.path === "/organization/cancel-invitation" || ctx?.path === "/organization/reject-invitation",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const out = ctx.context.returned as (InvitationLike & { invitation?: InvitationLike }) | undefined;
            // cancel-invitation answers the invitation; reject-invitation answers { invitation, member }.
            const invitation = ctx.path === "/organization/reject-invitation" ? out?.invitation : out;
            if (!invitation?.id || !invitation.organizationId) return;
            const session = await resolveSession(ctx);
            await record(
              ctx,
              ctx.path === "/organization/cancel-invitation"
                ? "organization.invitation_canceled"
                : "organization.invitation_rejected",
              {
                actor: session ? sessionActor(session) : { type: "system", id: "system" },
                target: invitationTarget({ ...invitation, id: invitation.id }),
                organizationId: invitation.organizationId,
                metadata: { role: invitation.role },
              },
            );
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/organization/accept-invitation",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const out = ctx.context.returned as { member?: MemberLike; invitation?: { id?: string } } | undefined;
            await memberEvent(ctx, "organization.member_added", out?.member, {
              metadata: { invitationId: out?.invitation?.id },
            });
          }),
        },
        {
          // `addMember` is server-only and has no path, so match its operation id.
          matcher: (ctx: Ctx) =>
            ctx?.path === "/organization/add-member" || ctx?.operationId === "addOrganizationMember",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            await memberEvent(ctx, "organization.member_added", ctx.context.returned as MemberLike | undefined);
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/organization/remove-member",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const out = ctx.context.returned as { member?: MemberLike } | undefined;
            await memberEvent(ctx, "organization.member_removed", out?.member);
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/organization/leave",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            await memberEvent(ctx, "organization.member_removed", ctx.context.returned as MemberLike | undefined, {
              metadata: { left: true },
            });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/organization/update-member-role",
          handler: createAuthMiddleware(async (ctx) => {
            const updated = ctx.context.returned as MemberLike | undefined;
            const before = pending.get(ctx.context)?.member;
            if (!succeeded(ctx) || !updated) return;
            await memberEvent(ctx, "organization.member_role_changed", updated, {
              changes: { role: { before: before?.role ?? null, after: updated.role } },
            });
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/** Anything that carries the request: a `Request`, a Hono context, or the request of Express, Fastify or Node. */
type RequestSource = Request | { req: { raw: Request } } | { headers: NodeHeaders };

/** The part of a Better Auth instance `betterAuthContext` uses. */
export interface SessionReader {
  api: {
    // biome-ignore lint/suspicious/noExplicitAny: Better Auth's session type depends on the app's plugins
    getSession(opts: { headers: Headers }): Promise<any>;
  };
}

/**
 * Fills the Opentrail actor and organization from the Better Auth session, for
 * the rest of the app. Pass it to your framework's helper:
 *
 * ```ts
 * export const POST = withOpentrail(audit, handler, betterAuthContext(auth)); // Next.js
 * app.use(opentrailHono(audit, betterAuthContext(auth))); // and Express, Fastify and NestJS
 * ```
 *
 * The session is read once per request.
 */
export function betterAuthContext(auth: SessionReader) {
  const cache = new WeakMap<object, Promise<SessionLike | null>>();
  function read(input: RequestSource): Promise<SessionLike | null> {
    const request = "headers" in input ? input : input.req.raw;
    let pendingSession = cache.get(request);
    if (!pendingSession) {
      pendingSession = auth.api
        .getSession({ headers: request.headers instanceof Headers ? request.headers : nodeHeaders(request.headers) })
        .then((s: SessionLike | null) => (s?.user ? s : null));
      cache.set(request, pendingSession);
    }
    return pendingSession;
  }
  return {
    async getActor(input: RequestSource): Promise<Actor | undefined> {
      const session = await read(input);
      return session ? sessionActor(session) : undefined;
    },
    async getOrganizationId(input: RequestSource): Promise<string | undefined> {
      return (await read(input))?.session.activeOrganizationId ?? undefined;
    },
  };
}

/** A Better Auth instance with the `organization()` plugin, as `accessByRole` reads it. */
export interface MemberRoleReader {
  api: SessionReader["api"] & {
    // biome-ignore lint/suspicious/noExplicitAny: the member's type depends on the app's plugins
    getActiveMember?(opts: { headers: Headers }): Promise<any>;
  };
}

/** For what Better Auth refuses, with a 4xx: nothing. Any other error, such as the database being down, is thrown on. */
function refused(error: unknown): null {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === "number" && status < 500) return null;
  throw error;
}

/**
 * The person's member row in the organization, or null when they aren't in it.
 * The session alone doesn't say: it keeps the organization after someone else
 * removes the person from it.
 */
async function memberOf(auth: MemberRoleReader, headers: Headers, userId: string, organizationId: string) {
  // Not a member: Better Auth answers 400.
  const member = await auth.api.getActiveMember?.({ headers }).catch(refused);
  return member && member.userId === userId && member.organizationId === organizationId ? member : null;
}

/**
 * An `authorize` that reads by the person's role in their active
 * organization, for a feed served by `audit.handler` on a route of your own.
 * Each role reads everything in the organization or only their own activity
 * there; a role that isn't listed, no active organization, or no session
 * gets 403. With several roles, the widest one wins.
 *
 * Only without the `opentrailAudit` plugin: with it, `audit.ts` and `auth.ts`
 * would import each other and the app wouldn't start. Pass `feed` to the
 * plugin instead.
 *
 * ```ts
 * authorize: accessByRole(auth, { roles: { owner: "organization", admin: "organization", member: "own" } }),
 * ```
 */
export function accessByRole(auth: MemberRoleReader, access: RolesAccess): Authorize {
  if (typeof auth.api.getActiveMember !== "function") {
    throw new OpentrailError(
      "CONFIG",
      "accessByRole reads each person's role through auth.api.getActiveMember: add Better Auth's organization() plugin.",
    );
  }
  checkRoles(access, "accessByRole");
  return async (request) => {
    const session = (await auth.api.getSession({ headers: request.headers }).catch(refused)) as SessionLike | null;
    if (!session?.user?.id) return false;
    const organizationId = session.session?.activeOrganizationId;
    if (!organizationId) return false;
    const member = await memberOf(auth, request.headers, session.user.id, organizationId);
    if (!member) return false;
    const viewer = sessionActor({ ...session, session: session.session ?? {} } as SessionLike);
    return roleScope(reachOf(member.role, access), session.user.id, organizationId, viewer as never);
  };
}

/**
 * An `authorize` for apps where each person only sees their own activity:
 * every feed read is limited to events the signed-in user did, or that an
 * agent or an admin impersonating them did for them, and a signed-out
 * request gets 403. Pass `{ organization: true }` to also keep the
 * reads inside the user's active organization, while they are a member of it.
 * The signed-in user is the
 * `viewer`: the actor of the `audit_log.exported` event each download logs.
 *
 * Only without the `opentrailAudit` plugin: with it, `audit.ts` and `auth.ts`
 * would import each other and the app wouldn't start. Pass `feed` to the
 * plugin instead.
 *
 * ```ts
 * export const audit = opentrail({ database, actions, authorize: ownActivity(auth) });
 * ```
 */
export function ownActivity(auth: MemberRoleReader, options: { organization?: boolean } = {}): Authorize {
  return async (request) => {
    const session = (await auth.api.getSession({ headers: request.headers }).catch(refused)) as SessionLike | null;
    if (!session?.user?.id) return false;
    // An admin impersonating the user reads the user's events, and is the one who did.
    const viewer = sessionActor({ ...session, session: session.session ?? {} } as SessionLike);
    if (options.organization) {
      const organizationId = session.session?.activeOrganizationId;
      if (!organizationId) return false;
      // Without the organization() plugin the app keeps the organization itself, and there is no member to look up.
      if (auth.api.getActiveMember && !(await memberOf(auth, request.headers, session.user.id, organizationId))) {
        return false;
      }
      return { actorId: session.user.id, actorType: "user", includeOnBehalfOf: true, organizationId, viewer };
    }
    return { actorId: session.user.id, actorType: "user", includeOnBehalfOf: true, viewer };
  };
}
