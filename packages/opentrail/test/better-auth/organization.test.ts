import { organization } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { type AuthAction, authActions, opentrailAudit } from "../../src/better-auth";
import { defineActions, memoryAdapter, opentrail } from "../../src/index";

const PASSWORD = "correct horse battery staple";

async function setup(activeOrganizationId?: () => string | undefined) {
  // strictActions proves every event the plugin writes is one it declares.
  const audit = opentrail({
    database: memoryAdapter(),
    actions: defineActions({ ...authActions }),
    strictActions: true,
    logger: { warn: vi.fn() },
  });
  const t = await getTestInstance(
    {
      emailAndPassword: { enabled: true },
      user: { deleteUser: { enabled: true } },
      // As Better Auth's docs show, for a session that starts in an organization.
      databaseHooks: {
        session: {
          create: {
            before: async (session) => ({ data: { ...session, activeOrganizationId: activeOrganizationId?.() } }),
          },
        },
      },
      plugins: [organization(), opentrailAudit({ audit })],
    },
    { disableTestUser: true },
  );
  async function person(email: string, name: string) {
    const { user } = await t.auth.api.signUpEmail({ body: { email, password: PASSWORD, name } });
    const { headers } = await t.signInWithUser(email, PASSWORD);
    return { id: user.id, headers };
  }
  const all = async (action: AuthAction) => (await audit.query({ action, limit: 100 })).events;
  return { ...t, audit, person, all };
}

describe("organization events", () => {
  it("records an organization created, changed and deleted, with what changed", async () => {
    const t = await setup();
    const abebe = await t.person("abebe@example.com", "Abebe");
    const sara = await t.person("sara@example.com", "Sara");
    const org = await t.auth.api.createOrganization({ headers: abebe.headers, body: { name: "Acme", slug: "acme" } });
    const orgId = org?.id as string;
    await t.auth.api.updateOrganization({
      headers: abebe.headers,
      body: { organizationId: orgId, data: { name: "Acme Inc", slug: "acme-inc" } },
    });
    // Someone outside it may not delete it: nothing is deleted, and nothing recorded.
    await expect(
      t.auth.api.deleteOrganization({ headers: sara.headers, body: { organizationId: orgId } }),
    ).rejects.toThrow();
    await t.auth.api.deleteOrganization({ headers: abebe.headers, body: { organizationId: orgId } });
    const target = { type: "organization", id: orgId };
    expect(await t.all("organization.created")).toMatchObject([
      {
        actor: { id: abebe.id },
        target: { ...target, name: "Acme" },
        organizationId: orgId,
        metadata: { slug: "acme" },
      },
    ]);
    expect(await t.all("organization.updated")).toMatchObject([
      {
        actor: { id: abebe.id },
        target: { ...target, name: "Acme Inc" },
        organizationId: orgId,
        changes: { name: { before: "Acme", after: "Acme Inc" }, slug: { before: "acme", after: "acme-inc" } },
      },
    ]);
    expect(await t.all("organization.deleted")).toMatchObject([
      { actor: { id: abebe.id }, target: { ...target, name: "Acme Inc" }, organizationId: orgId },
    ]);
  });

  it("puts what people do with their account in their active organization", async () => {
    let active: string | undefined;
    const t = await setup(() => active);
    const abebe = await t.person("abebe@example.com", "Abebe");
    // A session without an active organization: the events have none.
    for (const action of ["user.signed_up", "user.signed_in"] as const) {
      expect((await t.all(action))[0]?.organizationId, action).toBeUndefined();
    }
    const org = await t.auth.api.createOrganization({ headers: abebe.headers, body: { name: "Acme", slug: "acme" } });
    active = org?.id as string;
    const { headers } = await t.signInWithUser("abebe@example.com", PASSWORD);
    const next = "another long password";
    await t.auth.api.changePassword({ headers, body: { currentPassword: PASSWORD, newPassword: next } });
    await t.auth.api.revokeOtherSessions({ headers });
    const again = await t.signInWithUser("abebe@example.com", next);
    await t.auth.api.signOut({ headers });
    await t.auth.api.deleteUser({ headers: again.headers, body: { password: next } });
    for (const action of [
      "user.signed_in",
      "user.password_changed",
      "user.session_revoked",
      "user.signed_out",
      "user.deleted",
    ] as const) {
      expect((await t.all(action))[0], action).toMatchObject({ actor: { id: abebe.id }, organizationId: active });
    }
  });

  it("records an organization made on the server for someone as the system's doing", async () => {
    const t = await setup();
    const abebe = await t.person("abebe@example.com", "Abebe");
    const org = await t.auth.api.createOrganization({ body: { name: "Acme", slug: "acme", userId: abebe.id } });
    expect(await t.all("organization.created")).toMatchObject([
      { actor: { type: "system", id: "system" }, target: { type: "organization", id: org?.id } },
    ]);
  });

  it("records an invitation the organization cancels, and one the person turns down", async () => {
    const t = await setup();
    const abebe = await t.person("abebe@example.com", "Abebe");
    const org = await t.auth.api.createOrganization({ headers: abebe.headers, body: { name: "Acme", slug: "acme" } });
    const orgId = org?.id as string;
    const first = await t.auth.api.createInvitation({
      headers: abebe.headers,
      body: { email: "sara@example.com", role: "member", organizationId: orgId },
    });
    await t.auth.api.cancelInvitation({ headers: abebe.headers, body: { invitationId: first.id } });
    const sara = await t.person("sara@example.com", "Sara");
    const second = await t.auth.api.createInvitation({
      headers: abebe.headers,
      body: { email: "sara@example.com", role: "admin", organizationId: orgId },
    });
    await t.auth.api.rejectInvitation({ headers: sara.headers, body: { invitationId: second.id } });
    expect(await t.all("organization.invitation_canceled")).toMatchObject([
      {
        actor: { id: abebe.id },
        target: { type: "invitation", id: first.id, name: "sara@example.com" },
        organizationId: orgId,
        metadata: { role: "member" },
      },
    ]);
    expect(await t.all("organization.invitation_rejected")).toMatchObject([
      {
        actor: { id: sara.id },
        target: { type: "invitation", id: second.id, name: "sara@example.com" },
        organizationId: orgId,
        metadata: { role: "admin" },
      },
    ]);
  });
});
