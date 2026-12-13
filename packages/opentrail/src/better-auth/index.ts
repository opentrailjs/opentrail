import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { type Actor, type Authorize, defineActions, headersContext, parseTraceparent } from "../index";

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
  "organization.member_added": { target: "user" },
  "organization.member_removed": { target: "user" },
  "organization.member_role_changed": { target: "user" },
  "organization.invitation_sent": { target: "invitation" },
});

export type AuthAction = keyof typeof authActions;

/** The part of an Opentrail instance the plugin uses. */
export interface AuditLogger {
  // biome-ignore lint/suspicious/noExplicitAny: accepts any Opentrail instance, whatever its declared actions
  log(event: any): Promise<unknown>;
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
}

interface SessionLike {
  user: UserLike;
  session: { impersonatedBy?: string | null; activeOrganizationId?: string | null };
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

/** `"/sign-in/email"` is `"email"`, `"/callback/google"` is `"google"`, `"/magic-link/verify"` is `"magic-link"`. */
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

function userTarget(user: UserLike): { type: "user"; id: string; name?: string } {
  const target: { type: "user"; id: string; name?: string } = { type: "user", id: user.id };
  if (user.name) target.name = user.name;
  return target;
}

function defined<T extends Record<string, unknown>>(obj: T): T | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return Object.keys(out).length > 0 ? (out as T) : undefined;
}

/**
 * A Better Auth plugin that records sign-ups, sign-ins, sign-outs, password
 * and email changes, account deletion and organization membership changes,
 * with no other code.
 *
 * ```ts
 * export const auth = betterAuth({
 *   plugins: [organization(), opentrailAudit({ audit })],
 * });
 * ```
 *
 * List it after plugins that change how a sign-in ends, such as `twoFactor()`,
 * so it sees their result.
 */
export function opentrailAudit(options: OpentrailAuditOptions) {
  const { audit } = options;
  const source = options.source ?? "better-auth";
  const enabled = (action: AuthAction) => options.events?.[action] !== false;
  // Values read in a before hook for the matching after hook, per request.
  const pending = new WeakMap<object, { userId?: string; member?: MemberLike }>();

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
      context = {
        ...context,
        ip: fromHeaders.ip,
        userAgent: fromHeaders.userAgent,
        // Only a real request id; otherwise one set by the app's own middleware stays.
        requestId: headers.get("x-request-id") ?? undefined,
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

  /** Like `currentSession`, reading the session cookie when an endpoint's middleware kept the session to itself. */
  async function resolveSession(ctx: Ctx): Promise<SessionLike | null> {
    const known = currentSession(ctx);
    if (known) return known;
    if (!ctx?.headers) return null;
    const read = (await getSessionFromCtx(ctx, { disableRefresh: true }).catch(() => null)) as SessionLike | null;
    return read?.user && read.session ? read : null;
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
    init() {
      return {
        options: {
          databaseHooks: {
            user: {
              create: {
                // Covers every way in: email, social, magic link, admin-created users.
                async after(user: UserLike, ctx: Ctx | null) {
                  const session = ctx ? currentSession(ctx) : null;
                  await record(ctx, "user.signed_up", {
                    actor: session ? sessionActor(session) : userActor(user),
                    target: userTarget(user),
                    metadata: { method: methodOf(ctx) },
                  });
                },
              },
              update: {
                async after(user: UserLike, ctx: Ctx | null) {
                  if (!ctx || !VERIFY_EMAIL_PATHS.has(ctx.path) || user.emailVerified !== true) return;
                  await record(ctx, "user.email_verified", { actor: userActor(user), target: userTarget(user) });
                },
              },
              delete: {
                // Runs once the deletion has committed.
                async after(user: UserLike, ctx: Ctx | null) {
                  const session = ctx ? currentSession(ctx) : null;
                  await record(ctx, "user.deleted", {
                    actor: session ? sessionActor(session) : userActor(user),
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
          // The session is gone once sign-out finishes, so read the actor first.
          matcher: (ctx: Ctx) => ctx?.path === "/sign-out",
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("user.signed_out")) return;
            const session = (await getSessionFromCtx(ctx, { disableRefresh: true }).catch(
              () => null,
            )) as SessionLike | null;
            if (!session) return;
            await record(ctx, "user.signed_out", { actor: sessionActor(session), target: userTarget(session.user) });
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
          // Keep the old role so the event can show the change.
          matcher: (ctx: Ctx) => ctx?.path === "/organization/update-member-role",
          handler: createAuthMiddleware(async (ctx) => {
            if (!enabled("organization.member_role_changed")) return;
            const member = await findMember(ctx, (ctx.body as { memberId?: unknown } | undefined)?.memberId);
            if (member) pending.set(ctx.context, { member });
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
            if (!failure) {
              const newSession = ctx.context.newSession as SessionLike | null | undefined;
              // With two-factor on, the first step only asks for the second factor.
              const waitingForSecondFactor =
                typeof returned === "object" && returned !== null && "twoFactorRedirect" in returned;
              if (!newSession?.user || waitingForSecondFactor) return;
              await record(ctx, "user.signed_in", {
                actor: sessionActor(newSession),
                target: userTarget(newSession.user),
                metadata: { method },
              });
              return;
            }
            // Only sign-in forms fail in a way worth recording; failed OAuth callbacks redirect.
            if (!ctx.path.startsWith("/sign-in/") && !ctx.path.startsWith("/two-factor/")) return;
            const body = (ctx.body ?? {}) as { email?: unknown };
            const email = typeof body.email === "string" ? body.email : undefined;
            let user: UserLike | null = null;
            if (email) {
              const found = await ctx.context.internalAdapter.findUserByEmail(email).catch(() => null);
              user = (found?.user as UserLike | undefined) ?? null;
            }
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
          matcher: (ctx: Ctx) => ctx?.path === "/change-password",
          handler: createAuthMiddleware(async (ctx) => {
            if (!succeeded(ctx)) return;
            const session = await resolveSession(ctx);
            if (!session) return;
            await record(ctx, "user.password_changed", {
              actor: sessionActor(session),
              target: userTarget(session.user),
            });
          }),
        },
        {
          matcher: (ctx: Ctx) => ctx?.path === "/reset-password",
          handler: createAuthMiddleware(async (ctx) => {
            const userId = pending.get(ctx.context)?.userId;
            if (!succeeded(ctx) || !userId) return;
            const user = (await findUser(ctx, userId)) ?? { id: userId };
            await record(ctx, "user.password_reset", { actor: userActor(user), target: userTarget(user) });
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

/** Anything that carries the request: a `Request`, or a Hono context. */
type RequestSource = Request | { req: { raw: Request } };

/** The part of a Better Auth instance `betterAuthContext` uses. */
export interface SessionReader {
  api: {
    // biome-ignore lint/suspicious/noExplicitAny: Better Auth's session type depends on the app's plugins
    getSession(opts: { headers: Headers }): Promise<any>;
  };
}

/**
 * Fills the Opentrail actor and organization from the Better Auth session, for
 * the rest of the app. Spread it into the Next.js or Hono helper:
 *
 * ```ts
 * export const POST = withOpentrail(audit, handler, betterAuthContext(auth));
 * app.use(opentrailHono(audit, betterAuthContext(auth)));
 * ```
 *
 * The session is read once per request.
 */
export function betterAuthContext(auth: SessionReader) {
  const cache = new WeakMap<Request, Promise<SessionLike | null>>();
  function read(input: RequestSource): Promise<SessionLike | null> {
    const request = input instanceof Request ? input : input.req.raw;
    let pendingSession = cache.get(request);
    if (!pendingSession) {
      pendingSession = auth.api
        .getSession({ headers: request.headers })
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

/**
 * An `authorize` for apps where each person only sees their own activity:
 * every feed read is limited to events the signed-in user did, and a
 * signed-out request gets 403. Pass `{ organization: true }` to also keep the
 * reads inside the user's active organization.
 *
 * ```ts
 * export const audit = opentrail({ database, actions, authorize: ownActivity(auth) });
 * ```
 */
export function ownActivity(auth: SessionReader, options: { organization?: boolean } = {}): Authorize {
  return async (request) => {
    const session = (await auth.api.getSession({ headers: request.headers }).catch(() => null)) as SessionLike | null;
    if (!session?.user?.id) return false;
    if (options.organization) {
      return { actorId: session.user.id, actorType: "user", organizationId: session.session?.activeOrganizationId };
    }
    return { actorId: session.user.id, actorType: "user" };
  };
}
