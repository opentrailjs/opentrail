import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { memoryAdapter as authMemoryAdapter } from "better-auth/adapters/memory";
import { organization, twoFactor } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import express from "express";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  type AuthAction,
  accessByRole,
  authActions,
  betterAuthContext,
  type OpentrailAuditOptions,
  opentrailAudit,
  ownActivity,
} from "../../src/better-auth";
import { opentrailExpress } from "../../src/express";
import { opentrailFastify } from "../../src/fastify";
import { type AuditEvent, defineActions, memoryAdapter, opentrail } from "../../src/index";

const PASSWORD = "correct horse battery staple";

type Setup = {
  /** Add Better Auth's twoFactor() plugin, listed before Opentrail's plugin (as the docs say) or after it. */
  twoFactor?: "first" | "last";
  /** emailVerification.autoSignInAfterVerification */
  autoSignIn?: boolean;
  /** user.changeEmail.enabled */
  changeEmail?: boolean;
  /** Better Auth's advanced options, such as ipAddress. */
  advanced?: BetterAuthOptions["advanced"];
};

async function setup(pluginOptions: Omit<OpentrailAuditOptions, "audit"> = {}, more: Setup = {}) {
  const db = memoryAdapter();
  const logger = { warn: vi.fn() };
  // strictActions proves every event the plugin writes is one it declares.
  const audit = opentrail({ database: db, actions: defineActions({ ...authActions }), strictActions: true, logger });
  const mail: { resetToken?: string; verifyToken?: string; otp?: string } = {};
  const audited = opentrailAudit({ audit, ...pluginOptions });
  const secondFactor = twoFactor({
    otpOptions: {
      sendOTP: async ({ otp }) => {
        mail.otp = otp;
      },
    },
  });
  const plugins =
    more.twoFactor === "first"
      ? [organization(), secondFactor, audited]
      : more.twoFactor === "last"
        ? [organization(), audited, secondFactor]
        : [organization(), audited];
  const instance = await getTestInstance(
    {
      emailAndPassword: {
        enabled: true,
        sendResetPassword: async ({ token }) => {
          mail.resetToken = token;
        },
      },
      emailVerification: {
        sendVerificationEmail: async ({ token }) => {
          mail.verifyToken = token;
        },
        autoSignInAfterVerification: more.autoSignIn,
      },
      user: { deleteUser: { enabled: true }, changeEmail: { enabled: more.changeEmail ?? false } },
      plugins,
      ...(more.advanced ? { advanced: more.advanced } : {}),
    },
    { disableTestUser: true },
  );
  const { auth } = instance;

  const events = (action: AuthAction) => db.events.filter((e) => e.action === action);
  const last = async (action: AuthAction): Promise<AuditEvent | undefined> => {
    const { events: found } = await audit.query({ action, limit: 1 });
    return found[0];
  };

  async function signUp(email: string, name: string, headers: Record<string, string> = {}) {
    const res = await auth.api.signUpEmail({
      body: { email, password: PASSWORD, name },
      headers: new Headers(headers),
      returnHeaders: true,
    });
    return { user: res.response.user, cookie: cookieFrom(res.headers) };
  }

  async function signIn(email: string, password = PASSWORD) {
    const res = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
    return { user: res.response.user, headers: new Headers({ cookie: cookieFrom(res.headers) }) };
  }

  return { ...instance, audit, db, logger, mail, events, last, signUp, signIn };
}

function cookieFrom(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

describe("the client IP", () => {
  const ipOf = async (t: Awaited<ReturnType<typeof setup>>) => (await t.last("user.signed_up"))?.context?.ip;

  it("is read from the headers Better Auth's advanced.ipAddress names", async () => {
    const t = await setup({}, { advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } } });
    await t.signUp("abebe@example.com", "Abebe", {
      "cf-connecting-ip": "198.51.100.4",
      "x-forwarded-for": "203.0.113.7",
    });
    expect(await ipOf(t)).toBe("198.51.100.4");
  });

  it("is the first address from the right that isn't one of Better Auth's trustedProxies", async () => {
    const t = await setup({}, { advanced: { ipAddress: { trustedProxies: ["10.0.0.0/8", "2001:db8::/32"] } } });
    await t.signUp("abebe@example.com", "Abebe", {
      "x-forwarded-for": "203.0.113.7, 198.51.100.4, 2001:db8::9, ::ffff:10.0.0.2",
    });
    expect(await ipOf(t)).toBe("198.51.100.4");
  });

  it("is left out when a header has several addresses and no proxy is trusted, as Better Auth does", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe", { "x-forwarded-for": "203.0.113.7, 198.51.100.4" });
    expect(await ipOf(t)).toBeUndefined();
  });

  it("is left out with Better Auth's disableIpTracking", async () => {
    const t = await setup({}, { advanced: { ipAddress: { disableIpTracking: true } } });
    await t.signUp("abebe@example.com", "Abebe", { "x-forwarded-for": "203.0.113.7" });
    expect(await ipOf(t)).toBeUndefined();
  });

  it("is read from x-real-ip only when Better Auth is told to", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe", { "x-real-ip": "203.0.113.7" });
    expect(await ipOf(t)).toBeUndefined();
    const named = await setup({}, { advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip"] } } });
    await named.signUp("abebe@example.com", "Abebe", { "x-real-ip": "203.0.113.7" });
    expect(await ipOf(named)).toBe("203.0.113.7");
  });

  it("is the one the app's own Opentrail middleware worked out, when there is one", async () => {
    const t = await setup();
    // As opentrailExpress sets it from req.ip, which knows the connection's address.
    await t.audit.withContext({ ip: "198.51.100.9" }, () =>
      t.signUp("abebe@example.com", "Abebe", { "x-forwarded-for": "203.0.113.7" }),
    );
    expect(await ipOf(t)).toBe("198.51.100.9");
  });
});

describe("sign-up and sign-in", () => {
  it("records a sign-up with the request's IP and user agent", async () => {
    const t = await setup();
    const { user } = await t.signUp("abebe@example.com", "Abebe", {
      "x-forwarded-for": "203.0.113.7",
      "user-agent": "vitest",
    });
    const event = await t.last("user.signed_up");
    expect(event).toMatchObject({
      action: "user.signed_up",
      outcome: "success",
      actor: { type: "user", id: user.id, name: "Abebe" },
      target: { type: "user", id: user.id, name: "Abebe" },
      metadata: { method: "email" },
      context: { ip: "203.0.113.7", userAgent: "vitest", source: "better-auth" },
    });
  });

  it("records a sign-in", async () => {
    const t = await setup();
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    await t.signIn("abebe@example.com");
    expect(t.events("user.signed_in")).toHaveLength(1);
    expect(await t.last("user.signed_in")).toMatchObject({
      outcome: "success",
      actor: { type: "user", id: user.id, name: "Abebe" },
      metadata: { method: "email" },
    });
  });

  it("records a failed sign-in against the account, without the password", async () => {
    const t = await setup();
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    await expect(t.signIn("abebe@example.com", "wrong password")).rejects.toThrow();
    const event = await t.last("user.signed_in");
    expect(event).toMatchObject({
      outcome: "failure",
      actor: { type: "user", id: user.id },
      metadata: { method: "email", reason: "INVALID_EMAIL_OR_PASSWORD" },
    });
    const stored = JSON.stringify(t.db.events);
    expect(stored).not.toContain("wrong password");
    expect(stored).not.toContain(PASSWORD);
  });

  it("records a failed sign-in for an unknown email without keeping the email", async () => {
    const t = await setup();
    await expect(t.signIn("nobody@example.com")).rejects.toThrow();
    const event = await t.last("user.signed_in");
    expect(event).toMatchObject({ outcome: "failure", actor: { type: "user", id: "unknown" } });
    expect(event?.target).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain("nobody@example.com");
  });

  it("keeps the unknown email when logUnknownEmails is on", async () => {
    const t = await setup({ logUnknownEmails: true });
    await expect(t.signIn("nobody@example.com")).rejects.toThrow();
    expect((await t.last("user.signed_in"))?.metadata).toMatchObject({ email: "nobody@example.com" });
  });

  it("skips events that are turned off", async () => {
    const t = await setup({ events: { "user.signed_in": false } });
    await t.signUp("abebe@example.com", "Abebe");
    await t.signIn("abebe@example.com");
    expect(t.events("user.signed_in")).toHaveLength(0);
    expect(t.events("user.signed_up")).toHaveLength(1);
  });
});

describe("when the audit write fails", () => {
  it("lets the sign-in go through and warns", async () => {
    const logger = { warn: vi.fn() };
    const broken = memoryAdapter();
    broken.insert = async () => {
      throw new Error("database down");
    };
    const audit = opentrail({ database: broken, logger });
    const { auth } = await getTestInstance(
      { emailAndPassword: { enabled: true }, plugins: [opentrailAudit({ audit })] },
      { disableTestUser: true },
    );
    await auth.api.signUpEmail({ body: { email: "abebe@example.com", password: PASSWORD, name: "Abebe" } });
    const res = await auth.api.signInEmail({ body: { email: "abebe@example.com", password: PASSWORD } });
    expect(res.user.email).toBe("abebe@example.com");
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("account events", () => {
  it("records sign-out with the actor read before the session ends", async () => {
    const t = await setup();
    const { user, headers } = await (async () => {
      await t.signUp("abebe@example.com", "Abebe");
      return t.signIn("abebe@example.com");
    })();
    await t.auth.api.signOut({ headers });
    expect(await t.last("user.signed_out")).toMatchObject({
      actor: { type: "user", id: user.id, name: "Abebe" },
      target: { type: "user", id: user.id },
    });
  });

  it("does not record a sign-out without a session", async () => {
    const t = await setup();
    await t.auth.api.signOut({ headers: new Headers() }).catch(() => undefined);
    expect(t.events("user.signed_out")).toHaveLength(0);
  });

  it("records a password change, and nothing when the current password is wrong", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const { user, headers } = await t.signIn("abebe@example.com");
    await expect(
      t.auth.api.changePassword({ body: { currentPassword: "nope", newPassword: "another long password" }, headers }),
    ).rejects.toThrow();
    expect(t.events("user.password_changed")).toHaveLength(0);
    await t.auth.api.changePassword({
      body: { currentPassword: PASSWORD, newPassword: "another long password" },
      headers,
    });
    expect(await t.last("user.password_changed")).toMatchObject({ actor: { id: user.id }, target: { id: user.id } });
    expect(JSON.stringify(t.db.events)).not.toContain("another long password");
  });

  it("records a password reset against the account the token belongs to", async () => {
    const t = await setup();
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    await t.auth.api.requestPasswordReset({ body: { email: "abebe@example.com" } });
    expect(t.mail.resetToken).toBeTruthy();
    await expect(
      t.auth.api.resetPassword({ body: { token: "wrong-token", newPassword: "a brand new password" } }),
    ).rejects.toThrow();
    expect(t.events("user.password_reset")).toHaveLength(0);
    await t.auth.api.resetPassword({
      body: { token: t.mail.resetToken as string, newPassword: "a brand new password" },
    });
    expect(await t.last("user.password_reset")).toMatchObject({
      actor: { type: "user", id: user.id, name: "Abebe" },
      target: { type: "user", id: user.id },
    });
  });

  it("records email verification", async () => {
    const t = await setup();
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    await t.auth.api.sendVerificationEmail({ body: { email: "abebe@example.com" } });
    expect(t.mail.verifyToken).toBeTruthy();
    await t.auth.api.verifyEmail({ query: { token: t.mail.verifyToken as string } });
    expect(await t.last("user.email_verified")).toMatchObject({ actor: { id: user.id }, target: { id: user.id } });
  });

  it("records account deletion", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const { user, headers } = await t.signIn("abebe@example.com");
    await t.auth.api.deleteUser({ body: { password: PASSWORD }, headers });
    expect(await t.last("user.deleted")).toMatchObject({
      actor: { type: "user", id: user.id },
      target: { type: "user", id: user.id, name: "Abebe" },
    });
  });
});

describe("only a real sign-in is a sign-in", () => {
  it("records confirming a new email as an email change, not a sign-in", async () => {
    const t = await setup({}, { changeEmail: true });
    await t.signUp("abebe@example.com", "Abebe");
    const { user, headers } = await t.signIn("abebe@example.com");
    await t.auth.api.changeEmail({ body: { newEmail: "abebe@new.example.com" }, headers });
    await t.auth.api.verifyEmail({ query: { token: t.mail.verifyToken as string }, headers });
    expect(await t.last("user.email_changed")).toMatchObject({
      actor: { id: user.id },
      changes: { email: { before: "abebe@example.com", after: "abebe@new.example.com" } },
    });
    expect(t.events("user.signed_in")).toHaveLength(1);
  });

  it("records the sign-in a verified email starts, and none for someone already signed in", async () => {
    const t = await setup({}, { autoSignIn: true });
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    await t.auth.api.sendVerificationEmail({ body: { email: "abebe@example.com" } });
    await t.auth.api.verifyEmail({ query: { token: t.mail.verifyToken as string } });
    expect(t.events("user.signed_in")).toHaveLength(1);
    expect(await t.last("user.signed_in")).toMatchObject({
      actor: { id: user.id },
      metadata: { method: "email-verification" },
    });

    await t.signUp("selam@example.com", "Selam");
    const { headers } = await t.signIn("selam@example.com");
    await t.auth.api.sendVerificationEmail({ body: { email: "selam@example.com" } });
    await t.auth.api.verifyEmail({ query: { token: t.mail.verifyToken as string }, headers });
    expect(t.events("user.signed_in")).toHaveLength(2);
  });
});

describe("two-factor", () => {
  /** Turns two-factor on with an authenticator app, the way a person does. */
  async function enrollTotp(t: Awaited<ReturnType<typeof setup>>, headers: Headers) {
    const enabled = await t.auth.api.enableTwoFactor({ body: { password: PASSWORD }, headers });
    if (!("totpURI" in enabled)) throw new Error("Expected a secret for an authenticator app");
    const secret = base32Text(new URL(enabled.totpURI).searchParams.get("secret") as string);
    const code = async () => (await t.auth.api.generateTOTP({ body: { secret } })).code;
    const res = await t.auth.api.verifyTOTP({ body: { code: await code() }, headers, returnHeaders: true });
    return { code, headers: new Headers({ cookie: cookieFrom(res.headers) }) };
  }

  /** The password step of a sign-in with two-factor on: no session yet, a two-factor cookie. */
  async function passwordStep(t: Awaited<ReturnType<typeof setup>>, email: string) {
    const res = await t.auth.api.signInEmail({ body: { email, password: PASSWORD }, returnHeaders: true });
    expect(res.response).toMatchObject({ twoFactorRedirect: true });
    return new Headers({ cookie: cookieFrom(res.headers) });
  }

  it("records turning two-factor on with an app as that, not as a sign-in", async () => {
    const t = await setup({}, { twoFactor: "first" });
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    const { headers } = await t.signIn("abebe@example.com");
    await enrollTotp(t, headers);
    expect(await t.last("user.two_factor_enabled")).toMatchObject({ actor: { id: user.id } });
    expect(t.events("user.signed_in")).toHaveLength(1);
  });

  it("records turning two-factor on with an emailed code as that, not as a sign-in", async () => {
    const t = await setup({}, { twoFactor: "first" });
    await t.signUp("abebe@example.com", "Abebe");
    const { headers } = await t.signIn("abebe@example.com");
    await t.auth.api.sendTwoFactorOTP({ body: {}, headers });
    await t.auth.api.verifyTwoFactorOTP({ body: { code: t.mail.otp as string }, headers });
    expect(t.events("user.two_factor_enabled")).toHaveLength(1);
    expect(t.events("user.signed_in")).toHaveLength(1);
  });

  it("does not record a wrong code while turning two-factor on as a failed sign-in", async () => {
    const t = await setup({}, { twoFactor: "first" });
    await t.signUp("abebe@example.com", "Abebe");
    const { headers } = await t.signIn("abebe@example.com");
    await t.auth.api.enableTwoFactor({ body: { password: PASSWORD }, headers });
    await expect(t.auth.api.verifyTOTP({ body: { code: "000000" }, headers })).rejects.toThrow();
    expect(t.db.events.filter((e) => e.outcome === "failure")).toHaveLength(0);
  });

  it("records a sign-in once, when the second step succeeds", async () => {
    const t = await setup({}, { twoFactor: "first" });
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    const { code } = await enrollTotp(t, (await t.signIn("abebe@example.com")).headers);
    const before = t.events("user.signed_in").length;
    const pending = await passwordStep(t, "abebe@example.com");
    expect(t.events("user.signed_in")).toHaveLength(before);
    await t.auth.api.verifyTOTP({ body: { code: await code() }, headers: pending });
    expect(t.events("user.signed_in")).toHaveLength(before + 1);
    expect(await t.last("user.signed_in")).toMatchObject({
      outcome: "success",
      actor: { id: user.id },
      metadata: { method: "two-factor" },
    });
  });

  it("records a wrong second-step code against the person signing in", async () => {
    const t = await setup({}, { twoFactor: "first" });
    const { user } = await t.signUp("abebe@example.com", "Abebe");
    await enrollTotp(t, (await t.signIn("abebe@example.com")).headers);
    const pending = await passwordStep(t, "abebe@example.com");
    await expect(t.auth.api.verifyTOTP({ body: { code: "000000" }, headers: pending })).rejects.toThrow();
    await expect(
      t.auth.api.verifyBackupCode({ body: { code: "not-a-backup-code" }, headers: pending }),
    ).rejects.toThrow();
    const { events: failed } = await t.audit.query({ outcome: "failure", limit: 10 });
    expect(failed).toHaveLength(2);
    for (const event of failed) {
      expect(event).toMatchObject({
        action: "user.signed_in",
        actor: { type: "user", id: user.id, name: "Abebe" },
        target: { type: "user", id: user.id },
      });
    }
  });

  it("refuses to start when listed before twoFactor(), which would record the password step as a sign-in", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const auth = betterAuth({
      database: authMemoryAdapter({}),
      emailAndPassword: { enabled: true },
      plugins: [opentrailAudit({ audit }), twoFactor()],
    });
    await expect(auth.$context).rejects.toThrow(/List opentrailAudit\(\) after twoFactor\(\)/);
  });

  it("starts with any other plugin after it, whatever its id", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const auth = betterAuth({
      database: authMemoryAdapter({}),
      emailAndPassword: { enabled: true },
      // Names an Object has built in, which a lookup must not take for twoFactor.
      plugins: [opentrailAudit({ audit }), { id: "constructor" }, { id: "toString" }],
    });
    await expect(auth.$context).resolves.toBeDefined();
  });
});

/** RFC 4648 base32, as in a TOTP URI, to the text it encodes. */
function base32Text(encoded: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const char of encoded.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

describe("organization events", () => {
  async function withOrganization() {
    const t = await setup();
    await t.signUp("owner@example.com", "Owner");
    const owner = await t.signIn("owner@example.com");
    const org = await t.auth.api.createOrganization({ body: { name: "Acme", slug: "acme" }, headers: owner.headers });
    if (!org) throw new Error("organization not created");
    await t.signUp("sara@example.com", "Sara");
    const sara = await t.signIn("sara@example.com");
    return { t, owner, sara, org };
  }

  it("records an invitation and the member who accepts it", async () => {
    const { t, owner, sara, org } = await withOrganization();
    const invitation = await t.auth.api.createInvitation({
      body: { email: "sara@example.com", role: "member", organizationId: org.id },
      headers: owner.headers,
    });
    expect(await t.last("organization.invitation_sent")).toMatchObject({
      actor: { id: owner.user.id, name: "Owner" },
      target: { type: "invitation", id: invitation.id, name: "sara@example.com" },
      organizationId: org.id,
      metadata: { role: "member" },
    });
    await t.auth.api.acceptInvitation({ body: { invitationId: invitation.id }, headers: sara.headers });
    expect(await t.last("organization.member_added")).toMatchObject({
      actor: { id: sara.user.id },
      target: { type: "user", id: sara.user.id, name: "Sara" },
      organizationId: org.id,
      metadata: { role: "member", invitationId: invitation.id },
    });
  });

  it("records role changes with the old and new role, and removals", async () => {
    const { t, owner, sara, org } = await withOrganization();
    const member = await t.auth.api.addMember({
      body: { userId: sara.user.id, role: "member", organizationId: org.id },
    });
    if (!member) throw new Error("member not added");
    expect(await t.last("organization.member_added")).toMatchObject({
      actor: { type: "system" },
      target: { id: sara.user.id, name: "Sara" },
      organizationId: org.id,
    });

    await t.auth.api.updateMemberRole({
      body: { memberId: member.id, role: "admin", organizationId: org.id },
      headers: owner.headers,
    });
    expect(await t.last("organization.member_role_changed")).toMatchObject({
      actor: { id: owner.user.id },
      target: { id: sara.user.id },
      changes: { role: { before: "member", after: "admin" } },
      organizationId: org.id,
    });

    await t.auth.api.removeMember({
      body: { memberIdOrEmail: member.id, organizationId: org.id },
      headers: owner.headers,
    });
    expect(await t.last("organization.member_removed")).toMatchObject({
      actor: { id: owner.user.id },
      target: { id: sara.user.id, name: "Sara" },
      organizationId: org.id,
    });
  });

  it("records a member who leaves", async () => {
    const { t, sara, org } = await withOrganization();
    await t.auth.api.addMember({ body: { userId: sara.user.id, role: "member", organizationId: org.id } });
    await t.auth.api.leaveOrganization({ body: { organizationId: org.id }, headers: sara.headers });
    expect(await t.last("organization.member_removed")).toMatchObject({
      actor: { id: sara.user.id },
      target: { id: sara.user.id },
      metadata: { left: true },
    });
  });
});

describe("betterAuthContext", () => {
  it("fills the actor and active organization from the session, reading it once per request", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const { user, headers } = await t.signIn("abebe@example.com");
    const org = await t.auth.api.createOrganization({ body: { name: "Acme", slug: "acme" }, headers });
    await t.auth.api.setActiveOrganization({ body: { organizationId: org?.id }, headers });

    const getSession = vi.spyOn(t.auth.api, "getSession");
    const helpers = betterAuthContext(t.auth);
    const request = new Request("https://app.example/api/invoices", { headers });
    expect(await helpers.getActor(request)).toEqual({ type: "user", id: user.id, name: "Abebe" });
    expect(await helpers.getOrganizationId({ req: { raw: request } })).toBe(org?.id);
    expect(getSession).toHaveBeenCalledTimes(1);

    const anonymous = new Request("https://app.example/api/invoices");
    expect(await helpers.getActor(anonymous)).toBeUndefined();
    expect(await helpers.getOrganizationId(anonymous)).toBeUndefined();
  });

  it("reads the session in Express and Fastify too", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const { user, headers } = await t.signIn("abebe@example.com");
    const org = await t.auth.api.createOrganization({ body: { name: "Acme", slug: "acme" }, headers });
    await t.auth.api.setActiveOrganization({ body: { organizationId: org?.id }, headers });
    const audit = opentrail({ database: memoryAdapter() });
    const getSession = vi.spyOn(t.auth.api, "getSession");
    const cookie = headers.get("cookie") as string;
    const expected = { actor: { type: "user", id: user.id, name: "Abebe" }, organizationId: org?.id };

    const app = express();
    app.use(opentrailExpress(audit, betterAuthContext(t.auth)));
    app.get("/", async (_req, res) => void res.json(await audit.log({ action: "invoice.updated" })));
    const server = app.listen(0);
    await once(server, "listening");
    const res = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/`, { headers: { cookie } });
    expect(await res.json()).toMatchObject(expected);
    expect(getSession).toHaveBeenCalledTimes(1);
    server.close();

    const fast = Fastify();
    await fast.register(opentrailFastify(audit, betterAuthContext(t.auth)));
    fast.get("/", () => audit.log({ action: "invoice.updated" }));
    expect((await fast.inject({ url: "/", headers: { cookie } })).json()).toMatchObject(expected);
    expect(getSession).toHaveBeenCalledTimes(2);
    await fast.close();
  });

  it("works with withContext, so app events get the signed-in actor", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const { user, headers } = await t.signIn("abebe@example.com");
    const { getActor } = betterAuthContext(t.auth);
    const request = new Request("https://app.example/api/invoices", { headers });
    const audit = opentrail({ database: memoryAdapter() });
    const actor = await getActor(request);
    const event = await audit.withContext({ actor }, () => audit.log({ action: "invoice.updated" }));
    expect(event?.actor).toEqual({ type: "user", id: user.id, name: "Abebe" });
  });
});

describe("a session that can't be read", () => {
  it("is a failure, not a signed-out person", async () => {
    const down = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const auth = { api: { getSession: down, getActiveMember: down } };
    const request = new Request("https://app.example/api/audit/feed");
    for (const authorize of [ownActivity(auth), accessByRole(auth, { roles: { owner: "organization" } })]) {
      const logger = { warn: vi.fn() };
      const audit = opentrail({ database: memoryAdapter(), authorize, logger });
      expect((await audit.handler(request)).status).toBe(500);
      expect(logger.warn).toHaveBeenCalled();
    }
    // Better Auth's own refusal of a request is a signed-out person.
    const refuses = async () => Promise.reject(Object.assign(new Error("Unauthorized"), { statusCode: 401 }));
    const authorize = ownActivity({ api: { getSession: refuses } });
    expect((await opentrail({ database: memoryAdapter(), authorize }).handler(request)).status).toBe(403);
  });
});

describe("accessByRole", () => {
  it("reads by the person's role in the active organization, from a route of the app's own", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    await t.signUp("sara@example.com", "Sara");
    await t.signUp("hana@example.com", "Hana");
    const abebe = await t.signIn("abebe@example.com");
    const sara = await t.signIn("sara@example.com");
    const hana = await t.signIn("hana@example.com");
    const org = await t.auth.api.createOrganization({ body: { name: "Acme", slug: "acme" }, headers: abebe.headers });
    const orgId = org?.id as string;
    await t.auth.api.addMember({ body: { userId: sara.user.id, organizationId: orgId, role: "member" } });
    await t.auth.api.setActiveOrganization({ body: { organizationId: orgId }, headers: abebe.headers });
    await t.auth.api.setActiveOrganization({ body: { organizationId: orgId }, headers: sara.headers });

    const feed = opentrail({
      database: memoryAdapter(),
      authorize: accessByRole(t.auth, { roles: { owner: "organization", member: "own" } }),
    });
    const others = await feed.log({
      action: "user.signed_in",
      actor: { type: "user", id: "u_x" },
      organizationId: orgId,
    });
    const saras = await feed.log({
      action: "user.signed_in",
      actor: { type: "user", id: sara.user.id },
      organizationId: orgId,
    });
    await feed.log({
      action: "user.signed_in",
      actor: { type: "user", id: sara.user.id },
      organizationId: "org_other",
    });
    const ids = async (headers: Headers) => {
      const res = await feed.handler(new Request("https://app.example/api/audit/feed", { headers }));
      return res.status === 200
        ? ((await res.json()) as { events: { id: string }[] }).events.map((e) => e.id)
        : res.status;
    };
    expect(await ids(abebe.headers)).toEqual([saras?.id, others?.id]);
    expect(await ids(sara.headers)).toEqual([saras?.id]);
    // No organization, no session: nothing to read.
    expect(await ids(hana.headers)).toBe(403);
    expect(await ids(new Headers())).toBe(403);
    // A role it doesn't list reads nothing.
    const ownersOnly = opentrail({
      database: memoryAdapter(),
      authorize: accessByRole(t.auth, { roles: { owner: "organization" } }),
    });
    const res = await ownersOnly.handler(new Request("https://app.example/api/audit/feed", { headers: sara.headers }));
    expect(res.status).toBe(403);
  });

  it("needs the organization() plugin, and roles it can read", () => {
    const auth = { api: { getSession: async () => null } };
    expect(() => accessByRole(auth, { roles: { owner: "organization" } })).toThrow(/organization\(\)/);
    const withOrg = { api: { getSession: async () => null, getActiveMember: async () => null } };
    expect(() => accessByRole(withOrg, { roles: { owner: "all" as never } })).toThrow(/organization" or "own/);
  });
});

describe("ownActivity", () => {
  it("limits the feed to the signed-in user's own events and refuses signed-out requests", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    await t.signUp("sara@example.com", "Sara");
    const abebe = await t.signIn("abebe@example.com");
    await t.signIn("sara@example.com");

    const feed = opentrail({
      database: t.db,
      actions: defineActions({ ...authActions }),
      authorize: ownActivity(t.auth),
    });
    const res = await feed.handler(new Request("https://app.example/api/audit/feed", { headers: abebe.headers }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: { actor: { id: string; type: string } }[] };
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.events.every((e) => e.actor.id === abebe.user.id && e.actor.type === "user")).toBe(true);

    const asking = await feed.handler(
      new Request("https://app.example/api/audit/feed?actorId=someone-else", { headers: abebe.headers }),
    );
    // A request for someone else's events is refused, not answered with Abebe's.
    expect(asking.status).toBe(403);

    expect((await feed.handler(new Request("https://app.example/api/audit/feed"))).status).toBe(403);
  });

  it("with organization: true, also needs an active organization and stays inside it", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const { headers } = await t.signIn("abebe@example.com");
    const feed = opentrail({
      database: t.db,
      actions: defineActions({ ...authActions }),
      authorize: ownActivity(t.auth, { organization: true }),
    });
    const url = "https://app.example/api/audit/feed";
    expect((await feed.handler(new Request(url, { headers }))).status).toBe(403);

    const org = await t.auth.api.createOrganization({ body: { name: "Acme", slug: "acme" }, headers });
    await t.auth.api.setActiveOrganization({ body: { organizationId: org?.id }, headers });
    const res = await feed.handler(new Request(url, { headers }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: { organizationId?: string }[] };
    expect(body.events.every((e) => e.organizationId === org?.id)).toBe(true);

    // Someone removed from the organization has it in their session still, and reads nothing there.
    await t.signUp("sara@example.com", "Sara");
    const sara = await t.signIn("sara@example.com");
    const orgId = org?.id as string;
    await t.auth.api.addMember({ body: { userId: sara.user.id, organizationId: orgId, role: "member" } });
    await t.auth.api.setActiveOrganization({ body: { organizationId: orgId }, headers: sara.headers });
    expect((await feed.handler(new Request(url, { headers: sara.headers }))).status).toBe(200);
    await t.auth.api.removeMember({ body: { memberIdOrEmail: "sara@example.com", organizationId: orgId }, headers });
    expect((await feed.handler(new Request(url, { headers: sara.headers }))).status).toBe(403);
  });

  it("names the signed-in user as the one who downloaded", async () => {
    const t = await setup();
    await t.signUp("abebe@example.com", "Abebe");
    const abebe = await t.signIn("abebe@example.com");
    const feed = opentrail({
      database: t.db,
      actions: defineActions({ ...authActions }),
      authorize: ownActivity(t.auth),
    });
    const res = await feed.handler(new Request("https://app.example/api/audit/export", { headers: abebe.headers }));
    expect(res.status).toBe(200);
    const [record] = (await feed.query({ action: "audit_log.exported" })).events;
    expect(record?.actor).toEqual({ type: "user", id: abebe.user.id, name: "Abebe" });
  });

  it("includes what an agent or an admin impersonating the user did for them, and no one else's", async () => {
    const auth = {
      api: { getSession: async () => ({ user: { id: "u_abebe", name: "Abebe" }, session: {} }) },
    };
    const feed = opentrail({ database: memoryAdapter(), authorize: ownActivity(auth) });
    await feed.log({ action: "invoice.paid", actor: { type: "user", id: "u_abebe" } });
    await feed.log({ action: "invoice.paid", actor: { type: "agent", id: "agent_1", onBehalfOf: "u_abebe" } });
    await feed.log({ action: "invoice.paid", actor: { type: "user", id: "u_admin", onBehalfOf: "u_abebe" } });
    await feed.log({ action: "invoice.paid", actor: { type: "agent", id: "agent_1", onBehalfOf: "u_sara" } });
    const res = await feed.handler(new Request("https://app.example/api/audit/feed"));
    const body = (await res.json()) as { events: { actor: { id: string } }[] };
    expect(body.events.map((e) => e.actor.id)).toEqual(["u_admin", "agent_1", "u_abebe"]);
  });

  it("names the admin, on the user's behalf, when an admin impersonates the user", async () => {
    const auth = {
      api: {
        getSession: async () => ({
          user: { id: "u_abebe", name: "Abebe" },
          session: { impersonatedBy: "u_admin", activeOrganizationId: null },
        }),
      },
    };
    const feed = opentrail({ database: memoryAdapter(), authorize: ownActivity(auth) });
    await feed.log({ action: "invoice.paid", actor: { type: "user", id: "u_abebe" } });
    const res = await feed.handler(new Request("https://app.example/api/audit/export?format=ndjson"));
    expect(res.headers.get("opentrail-export-count")).toBe("1");
    const [record] = (await feed.query({ action: "audit_log.exported" })).events;
    expect(record?.actor).toEqual({ type: "user", id: "u_admin", onBehalfOf: "u_abebe" });
  });
});
