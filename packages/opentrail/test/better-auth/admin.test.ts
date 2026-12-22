import { admin } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { type AuthAction, authActions, opentrailAudit } from "../../src/better-auth";
import { defineActions, memoryAdapter, opentrail } from "../../src/index";

const PASSWORD = "correct horse battery staple";

async function setup() {
  // strictActions proves every event the plugin writes is one it declares.
  const audit = opentrail({
    database: memoryAdapter(),
    actions: defineActions({ ...authActions }),
    strictActions: true,
    logger: { warn: vi.fn() },
  });
  const t = await getTestInstance(
    { emailAndPassword: { enabled: true }, plugins: [admin(), opentrailAudit({ audit })] },
    { disableTestUser: true },
  );
  async function person(email: string, name: string) {
    const { user } = await t.auth.api.signUpEmail({ body: { email, password: PASSWORD, name } });
    const { headers } = await t.signInWithUser(email, PASSWORD);
    return { id: user.id, headers };
  }
  async function adminPerson() {
    const boss = await person("admin@example.com", "Admin");
    await (await t.auth.$context).internalAdapter.updateUser(boss.id, { role: "admin" });
    return boss;
  }
  const all = async (action: AuthAction) => (await audit.query({ action, limit: 100 })).events;
  const sessionOf = async (headers: Headers) => (await t.auth.api.getSession({ headers }))?.session;
  return { ...t, audit, person, adminPerson, all, sessionOf };
}

/** The cookies a browser keeps after a response: a later value wins, and `Max-Age=0` removes one. */
function cookieFrom(headers: Headers): string {
  const jar = new Map<string, string>();
  for (const line of headers.getSetCookie()) {
    const [pair = ""] = line.split(";");
    const name = pair.slice(0, pair.indexOf("="));
    if (/;\s*max-age=0/i.test(line)) jar.delete(name);
    else jar.set(name, pair);
  }
  return [...jar.values()].join("; ");
}

describe("admin events", () => {
  it("records an admin banning someone, with the reason and when the ban ends, and lifting it", async () => {
    const t = await setup();
    const boss = await t.adminPerson();
    const sara = await t.person("sara@example.com", "Sara");
    const dawit = await t.person("dawit@example.com", "Dawit");
    await t.auth.api.banUser({
      headers: boss.headers,
      body: { userId: sara.id, banReason: "Spam", banExpiresIn: 3600 },
    });
    const [banned] = await t.all("user.banned");
    expect(banned).toMatchObject({
      actor: { type: "user", id: boss.id, name: "Admin" },
      target: { type: "user", id: sara.id, name: "Sara" },
      metadata: { reason: "Spam", expiresAt: expect.any(String) },
    });
    expect(new Date(banned?.metadata?.expiresAt as string).getTime()).toBeGreaterThan(Date.now() + 3500_000);
    await t.auth.api.unbanUser({ headers: boss.headers, body: { userId: sara.id } });
    expect(await t.all("user.unbanned")).toMatchObject([{ actor: { id: boss.id }, target: { id: sara.id } }]);
    // Someone who may not ban records nothing.
    await expect(t.auth.api.banUser({ headers: dawit.headers, body: { userId: sara.id } })).rejects.toThrow();
    expect(await t.all("user.banned")).toHaveLength(1);
  });

  it("records a role change, from set-role and from an admin's user update, with before and after", async () => {
    const t = await setup();
    const boss = await t.adminPerson();
    const sara = await t.person("sara@example.com", "Sara");
    await t.auth.api.setRole({ headers: boss.headers, body: { userId: sara.id, role: "admin" } });
    await t.auth.api.adminUpdateUser({ headers: boss.headers, body: { userId: sara.id, data: { role: "user" } } });
    // An update that leaves the role as it was changes no role.
    await t.auth.api.adminUpdateUser({ headers: boss.headers, body: { userId: sara.id, data: { name: "Sara B" } } });
    const events = await t.all("user.role_changed");
    expect(events.map((e) => e.changes?.role)).toEqual([
      { before: "admin", after: "user" },
      { before: "user", after: "admin" },
    ]);
    expect(events[0]).toMatchObject({ actor: { id: boss.id }, target: { type: "user", id: sara.id } });
  });

  it("records a ban, a lifted ban and a new email made through an admin's user update", async () => {
    const t = await setup();
    const boss = await t.adminPerson();
    const sara = await t.person("sara@example.com", "Sara");
    const update = (data: Record<string, unknown>) =>
      t.auth.api.adminUpdateUser({ headers: boss.headers, body: { userId: sara.id, data } });
    await update({ banned: true, banReason: "Chargebacks" });
    await update({ banned: false });
    await update({ email: "sara.b@example.com" });
    expect(await t.all("user.banned")).toMatchObject([{ actor: { id: boss.id }, metadata: { reason: "Chargebacks" } }]);
    expect(await t.all("user.unbanned")).toMatchObject([{ actor: { id: boss.id }, target: { id: sara.id } }]);
    expect(await t.all("user.email_changed")).toMatchObject([
      {
        actor: { id: boss.id },
        target: { id: sara.id },
        changes: { email: { before: "sara@example.com", after: "sara.b@example.com" } },
      },
    ]);
  });

  it("records an admin setting a password, and a person adding one to an account without, never the password", async () => {
    const t = await setup();
    const boss = await t.adminPerson();
    const sara = await t.person("sara@example.com", "Sara");
    await t.auth.api.setUserPassword({
      headers: boss.headers,
      body: { userId: sara.id, newPassword: "a new password 123" },
    });
    // Dawit's account has no password, as one made through a social provider.
    const dawit = await t.person("dawit@example.com", "Dawit");
    const ctx = await t.auth.$context;
    const credential = await ctx.internalAdapter.findCredentialAccount(dawit.id);
    await ctx.internalAdapter.updateAccount(credential?.id as string, { password: null });
    await t.auth.api.setPassword({ headers: dawit.headers, body: { newPassword: "dawit's own password 123" } });
    const set = await t.all("user.password_set");
    expect(set).toMatchObject([
      { actor: { id: dawit.id }, target: { id: dawit.id } },
      { actor: { id: boss.id }, target: { id: sara.id, name: "Sara" } },
    ]);
    expect(JSON.stringify(set)).not.toMatch(/new password|own password/);
  });

  it("records an admin impersonating someone, and stopping", async () => {
    const t = await setup();
    const boss = await t.adminPerson();
    const sara = await t.person("sara@example.com", "Sara");
    const started = await t.auth.api.impersonateUser({
      headers: boss.headers,
      body: { userId: sara.id },
      returnHeaders: true,
    });
    // The impersonation's session cookie, and the admin's own session kept beside it.
    await t.auth.api.stopImpersonating({ headers: new Headers({ cookie: cookieFrom(started.headers) }) });
    expect(await t.all("user.impersonation_started")).toMatchObject([
      { actor: { id: boss.id }, target: { id: sara.id } },
    ]);
    expect(await t.all("user.impersonation_stopped")).toMatchObject([
      { actor: { id: boss.id }, target: { id: sara.id } },
    ]);
  });
});

describe("session events", () => {
  it("records a person ending one of their sessions, the others, or all of them, never a token", async () => {
    const t = await setup();
    const sara = await t.person("sara@example.com", "Sara");
    const second = await t.signInWithUser("sara@example.com", PASSWORD);
    const secondSession = await t.sessionOf(second.headers);
    await t.auth.api.revokeSession({ headers: sara.headers, body: { token: secondSession?.token as string } });
    // Someone else's session isn't theirs to end: nothing ends, and nothing is recorded.
    const dawit = await t.person("dawit@example.com", "Dawit");
    const dawits = await t.sessionOf(dawit.headers);
    await t.auth.api.revokeSession({ headers: sara.headers, body: { token: dawits?.token as string } });
    expect(await t.sessionOf(dawit.headers)).toBeTruthy();
    const open = (await t.auth.api.listSessions({ headers: sara.headers })).length;
    await t.auth.api.revokeOtherSessions({ headers: sara.headers });
    await t.auth.api.revokeSessions({ headers: sara.headers });
    const events = await t.all("user.session_revoked");
    expect(events).toMatchObject([
      { actor: { id: sara.id }, target: { id: sara.id }, metadata: { sessions: "all", count: 1 } },
      { actor: { id: sara.id }, target: { id: sara.id }, metadata: { sessions: "others", count: open - 1 } },
      { actor: { id: sara.id }, target: { id: sara.id }, metadata: { sessions: "one", count: 1 } },
    ]);
    expect(JSON.stringify(events)).not.toContain(secondSession?.token);
  });

  it("records an admin ending one session of someone, or all of them", async () => {
    const t = await setup();
    const boss = await t.adminPerson();
    const sara = await t.person("sara@example.com", "Sara");
    const session = await t.sessionOf(sara.headers);
    await t.auth.api.revokeUserSession({ headers: boss.headers, body: { sessionToken: session?.token as string } });
    const left = (await (await t.auth.$context).internalAdapter.listSessions(sara.id)).length;
    await t.auth.api.revokeUserSessions({ headers: boss.headers, body: { userId: sara.id } });
    const events = await t.all("user.session_revoked");
    expect(events).toMatchObject([
      { actor: { id: boss.id }, target: { id: sara.id }, metadata: { sessions: "all", count: left } },
      {
        actor: { id: boss.id },
        target: { id: sara.id, name: "Sara" },
        metadata: { sessions: "one", count: 1 },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(session?.token);
  });
});
