import { betterAuth } from "better-auth";
import { memoryAdapter as authMemoryAdapter } from "better-auth/adapters/memory";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { organization } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import { describe, expect, expectTypeOf, it } from "vitest";
import { opentrailAuditClient } from "../../src/better-auth/client";
import { authActions, type OpentrailAuditOptions, opentrailAudit } from "../../src/better-auth/index";
import { createOpentrailClient } from "../../src/client/index";
import { defineActions, memoryAdapter, OpentrailError, opentrail } from "../../src/index";

const PASSWORD = "correct horse battery staple";
const BASE = "http://localhost:3000/api/auth";

async function setup(feed: OpentrailAuditOptions["feed"]) {
  // No authorize and no route of its own: the Better Auth session decides who reads what.
  const audit = opentrail({
    database: memoryAdapter(),
    actions: defineActions({ ...authActions, "invoice.paid": { target: "invoice" } }),
  });
  const t = await getTestInstance(
    { emailAndPassword: { enabled: true }, plugins: [organization(), opentrailAudit({ audit, feed })] },
    { disableTestUser: true },
  );
  const authClient = createAuthClient({
    baseURL: BASE,
    plugins: [organizationClient(), opentrailAuditClient()],
    fetchOptions: { customFetchImpl: t.customFetchImpl },
  });
  async function person(email: string, name: string) {
    const { user } = await t.auth.api.signUpEmail({ body: { email, password: PASSWORD, name } });
    const { headers } = await t.signInWithUser(email, PASSWORD);
    return { id: user.id, headers };
  }
  /** The feed's client from opentrail/client, on the plugin's endpoints. */
  const feedClient = (headers?: Headers) =>
    createOpentrailClient({
      baseURL: `${BASE}/audit`,
      fetch: t.customFetchImpl as typeof fetch,
      ...(headers ? { headers: () => headers } : {}),
    });
  return { ...t, audit, authClient, person, feedClient };
}

describe("the feed as Better Auth endpoints", () => {
  it("serves each person their own activity at /audit/feed, to the auth client and to auth.api", async () => {
    const t = await setup(true);
    const abebe = await t.person("abebe@example.com", "Abebe");
    const sara = await t.person("sara@example.com", "Sara");
    const { data, error } = await t.authClient.audit.feed({ fetchOptions: { headers: abebe.headers } });
    expect(error).toBeNull();
    expect(data?.events.length).toBeGreaterThan(0);
    expect(new Set(data?.events.map((e) => e.actor.id))).toEqual(new Set([abebe.id]));
    expect(data?.events.map((e) => e.action)).toContain("user.signed_in");
    // On the server, through auth.api, with the session from the headers.
    const page = await t.auth.api.getAuditFeed({ headers: sara.headers, query: { limit: 1 } });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.actor.id).toBe(sara.id);
    expect(page.nextCursor).toBeTypeOf("string");
    expectTypeOf(page.events[0]?.action).toEqualTypeOf<string | undefined>();
  });

  it("gives the auth client an export as text, in both formats", async () => {
    const t = await setup(true);
    const abebe = await t.person("abebe@example.com", "Abebe");
    const fetchOptions = { headers: abebe.headers };
    const csv = await t.authClient.audit.export({ fetchOptions });
    expectTypeOf(csv.data).toEqualTypeOf<string | null>();
    expect(csv.data?.split("\n")[0]).toContain("action");
    expect(csv.data).toContain("user.signed_in");
    const lines = await t.authClient.audit.export({
      query: { format: "ndjson", action: "user.signed_in", limit: 1 },
      fetchOptions,
    });
    expect(lines.error).toBeNull();
    expect(JSON.parse(lines.data as string)).toMatchObject({ action: "user.signed_in", actor: { id: abebe.id } });
    // Signed out, it answers with an error as the other calls do.
    const refused = await t.authClient.audit.export();
    expect(refused.data).toBeNull();
    expect(refused.error?.status).toBe(401);
    // With throw, the auth client gives the answer itself.
    const thrown: unknown = await t.authClient.audit.export({
      query: { format: "ndjson", limit: 1 },
      fetchOptions: { ...fetchOptions, throw: true },
    });
    expect(thrown).toBeTypeOf("string");
  });

  it("tells shared caches not to keep what it sends", async () => {
    const t = await setup(true);
    const abebe = await t.person("abebe@example.com", "Abebe");
    for (const path of ["/audit/feed", "/audit/actions", "/audit/export"]) {
      const response = await t.auth.handler(new Request(`${BASE}${path}`, { headers: abebe.headers }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it('shows each person what an agent or an admin did for them, with access "own"', async () => {
    const t = await setup(true);
    const abebe = await t.person("abebe@example.com", "Abebe");
    const agent = await t.audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: abebe.id },
      target: { type: "invoice", id: "inv_1" },
    });
    await t.audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "someone_else" },
      target: { type: "invoice", id: "inv_2" },
    });
    const { data } = await t.authClient.audit.feed({ fetchOptions: { headers: abebe.headers } });
    expect(data?.events[0]?.id).toBe(agent?.id);
    expect(data?.events.every((e) => e.actor.id === abebe.id || e.actor.onBehalfOf === abebe.id)).toBe(true);
    expect((await t.feedClient(abebe.headers).event(agent?.id as string)).event.id).toBe(agent?.id);
  });

  it("answers 401 to a request without a session", async () => {
    const t = await setup(true);
    await t.person("abebe@example.com", "Abebe");
    const { data, error } = await t.authClient.audit.feed();
    expect(data).toBeNull();
    expect(error?.status).toBe(401);
  });

  it("sits at the handler's paths, so createOpentrailClient reads it: feed, one event, actions and a file", async () => {
    const t = await setup(true);
    const abebe = await t.person("abebe@example.com", "Abebe");
    const sara = await t.person("sara@example.com", "Sara");
    const client = t.feedClient(abebe.headers);
    const page = await client.feed({ action: "user.signed_in" });
    expect(page.events.map((e) => e.actor.id)).toEqual([abebe.id]);
    expect(page.events[0]?.occurredAt).toBeInstanceOf(Date);
    const id = page.events[0]?.id as string;
    expect((await client.event(id)).event.id).toBe(id);
    expect(Object.keys(await client.actions())).toContain("invoice.paid");
    const file = await client.download({}, { format: "ndjson" });
    expect(file.count).toBeGreaterThan(0);
    // Sara's events are outside Abebe's scope, one by one too.
    const hers = (await t.feedClient(sara.headers).feed()).events[0]?.id as string;
    await expect(client.event(hers)).rejects.toMatchObject({ status: 404 });
    // The download is recorded with Abebe as the one who read it.
    const { events } = await t.audit.query({ action: "audit_log.exported" });
    expect(events[0]?.actor.id).toBe(abebe.id);
    // The auth client reads one event too.
    const one = await t.authClient.audit.event(id, { headers: abebe.headers });
    expect(one.data?.event.id).toBe(id);
  });

  it("passes the feed's errors on with their status and code", async () => {
    const t = await setup(true);
    const abebe = await t.person("abebe@example.com", "Abebe");
    const { error } = await t.authClient.audit.feed({
      query: { targetType: "invoice" },
      fetchOptions: { headers: abebe.headers },
    });
    expect(error?.status).toBe(400);
    expect(error?.message).toContain("targetType and targetId go together");
    await expect(t.feedClient(abebe.headers).feed({ actor: { id: "someone_else" } })).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
  });

  it('serves the whole active organization with access: "organization", and refuses without one', async () => {
    const t = await setup({ access: "organization" });
    const abebe = await t.person("abebe@example.com", "Abebe");
    const team = await t.auth.api.createOrganization({
      body: { name: "Team", slug: "team" },
      headers: abebe.headers,
    });
    const sara = await t.person("sara@example.com", "Sara");
    // Without an active organization there is nothing to read.
    expect((await t.authClient.audit.feed({ fetchOptions: { headers: sara.headers } })).error?.status).toBe(403);
    await t.audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "someone_else" },
      organizationId: team?.id as string,
      target: { type: "invoice", id: "inv_1" },
    });
    await t.audit.log({
      action: "invoice.paid",
      organizationId: "org_other",
      target: { type: "invoice", id: "inv_2" },
    });
    await t.auth.api.setActiveOrganization({ body: { organizationId: team?.id as string }, headers: abebe.headers });
    const { data } = await t.authClient.audit.feed({ fetchOptions: { headers: abebe.headers } });
    // The invoice, and the organization being created: nothing from another organization.
    expect(data?.events.map((e) => e.target?.id)).toEqual(["inv_1", team?.id]);
  });

  it.each([
    ['"organization"', "organization"],
    ["{ roles }", { roles: { owner: "organization", member: "organization" } }],
  ] as const)(
    "refuses a person removed from the organization, whose session still names it, with access: %s",
    async (_name, access) => {
      const t = await setup({ access });
      const abebe = await t.person("abebe@example.com", "Abebe");
      const team = await t.auth.api.createOrganization({
        body: { name: "Team", slug: "team" },
        headers: abebe.headers,
      });
      const teamId = team?.id as string;
      const sara = await t.person("sara@example.com", "Sara");
      await t.auth.api.addMember({ body: { userId: sara.id, organizationId: teamId, role: "member" } });
      await t.auth.api.setActiveOrganization({ body: { organizationId: teamId }, headers: sara.headers });
      expect(
        (await t.authClient.audit.feed({ fetchOptions: { headers: sara.headers } })).data?.events.length,
      ).toBeGreaterThan(0);

      await t.auth.api.removeMember({
        body: { memberIdOrEmail: "sara@example.com", organizationId: teamId },
        headers: abebe.headers,
      });
      const later = await t.audit.log({
        action: "invoice.paid",
        organizationId: teamId,
        target: { type: "invoice", id: "inv_1" },
      });
      // Better Auth leaves the organization active in the sessions of someone else who removed them.
      const session = await t.auth.api.getSession({ headers: sara.headers });
      expect(session?.session).toMatchObject({ activeOrganizationId: teamId });
      expect((await t.authClient.audit.feed({ fetchOptions: { headers: sara.headers } })).error?.status).toBe(403);
      const client = t.feedClient(sara.headers);
      await expect(client.event(later?.id as string)).rejects.toMatchObject({ status: 403 });
      await expect(client.download({}, { format: "ndjson" })).rejects.toMatchObject({ status: 403 });
    },
  );

  it("decides by the person's role in the active organization, with access: { roles }", async () => {
    const t = await setup({ access: { roles: { owner: "organization", admin: "organization", member: "own" } } });
    const abebe = await t.person("abebe@example.com", "Abebe");
    const team = await t.auth.api.createOrganization({ body: { name: "Team", slug: "team" }, headers: abebe.headers });
    const teamId = team?.id as string;
    const sara = await t.person("sara@example.com", "Sara");
    const dawit = await t.person("dawit@example.com", "Dawit");
    const hana = await t.person("hana@example.com", "Hana");
    await t.auth.api.addMember({ body: { userId: sara.id, organizationId: teamId, role: "member" } });
    // Several roles: the widest one decides.
    await t.auth.api.addMember({ body: { userId: dawit.id, organizationId: teamId, role: ["member", "admin"] } });
    for (const who of [abebe, sara, dawit]) {
      await t.auth.api.setActiveOrganization({ body: { organizationId: teamId }, headers: who.headers });
    }
    const someone = await t.audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "someone_else" },
      organizationId: teamId,
      target: { type: "invoice", id: "inv_1" },
    });
    const saras = await t.audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: sara.id },
      organizationId: teamId,
      target: { type: "invoice", id: "inv_2" },
    });
    const forSara = await t.audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: sara.id },
      organizationId: teamId,
      target: { type: "invoice", id: "inv_3" },
    });
    // Sara's, in another organization: outside the active one.
    await t.audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: sara.id },
      organizationId: "org_other",
      target: { type: "invoice", id: "inv_4" },
    });
    const ids = async (headers: Headers) =>
      (await t.authClient.audit.feed({ fetchOptions: { headers } })).data?.events.map((e) => e.id);
    for (const reader of [abebe, dawit]) {
      // Everything in the organization, the plugin's member events too, and nothing outside it.
      const { data } = await t.authClient.audit.feed({ fetchOptions: { headers: reader.headers } });
      expect(data?.events.map((e) => e.id)).toEqual(expect.arrayContaining([forSara?.id, saras?.id, someone?.id]));
      expect(data?.events.map((e) => e.action)).toContain("organization.member_added");
      expect(data?.events.every((e) => e.organizationId === teamId)).toBe(true);
    }
    expect(await ids(sara.headers)).toEqual([forSara?.id, saras?.id]);
    expect(
      (
        await t
          .feedClient(sara.headers)
          .event(someone?.id as string)
          .catch((e) => e)
      ).status,
    ).toBe(404);
    // Hana belongs to no organization; Sara with no active one reads nothing either.
    expect((await t.authClient.audit.feed({ fetchOptions: { headers: hana.headers } })).error?.status).toBe(403);
    await t.auth.api.setActiveOrganization({ body: { organizationId: null }, headers: sara.headers });
    expect((await t.authClient.audit.feed({ fetchOptions: { headers: sara.headers } })).error?.status).toBe(403);
  });

  it("refuses a role it doesn't list, unless otherRoles says what it reads", async () => {
    for (const [otherRoles, status] of [
      [undefined, 403],
      ["own", 200],
    ] as const) {
      const t = await setup({ access: { roles: { owner: "organization" }, ...(otherRoles ? { otherRoles } : {}) } });
      const abebe = await t.person("abebe@example.com", "Abebe");
      const team = await t.auth.api.createOrganization({
        body: { name: "Team", slug: "team" },
        headers: abebe.headers,
      });
      const sara = await t.person("sara@example.com", "Sara");
      await t.auth.api.addMember({ body: { userId: sara.id, organizationId: team?.id as string, role: "member" } });
      await t.auth.api.setActiveOrganization({ body: { organizationId: team?.id as string }, headers: sara.headers });
      const response = await t.auth.handler(new Request(`${BASE}/audit/feed`, { headers: sara.headers }));
      expect(response.status).toBe(status);
    }
  });

  it("refuses roles it can't read: a bad level, or no organization() plugin", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    for (const access of [
      { roles: { owner: "everything" } },
      { roles: { owner: "organization" }, otherRoles: "all" },
      { roles: "owner" },
    ]) {
      expect(() => opentrailAudit({ audit, feed: { access: access as never } })).toThrow(OpentrailError);
    }
    for (const access of ["organization", { roles: { owner: "organization" } }] as const) {
      const auth = betterAuth({
        database: authMemoryAdapter({}),
        emailAndPassword: { enabled: true },
        plugins: [opentrailAudit({ audit, feed: { access } })],
      });
      await expect(auth.$context).rejects.toThrow(/organization\(\)/);
    }
  });

  it("asks an access function, with the session and the query", async () => {
    const seen: unknown[] = [];
    const t = await setup({
      access: (session, query) => {
        seen.push({ email: session.user.email, endpoint: query.endpoint });
        return session.user.email === "admin@example.com" ? { all: true } : false;
      },
    });
    const admin = await t.person("admin@example.com", "Admin");
    const sara = await t.person("sara@example.com", "Sara");
    const { data } = await t.authClient.audit.feed({ fetchOptions: { headers: admin.headers } });
    expect(new Set(data?.events.map((e) => e.actor.id))).toEqual(new Set([admin.id, sara.id]));
    expect((await t.authClient.audit.feed({ fetchOptions: { headers: sara.headers } })).error?.status).toBe(403);
    expect(seen).toEqual([
      { email: "admin@example.com", endpoint: "feed" },
      { email: "sara@example.com", endpoint: "feed" },
    ]);
  });

  it("adds no endpoints without feed", async () => {
    const t = await setup(undefined);
    expect("getAuditFeed" in t.auth.api).toBe(false);
    const response = await t.auth.handler(new Request(`${BASE}/audit/feed`));
    expect(response.status).toBe(404);
  });

  it("needs an Opentrail instance, with its api, to serve the feed", () => {
    expect(() => opentrailAudit({ audit: { log: async () => undefined }, feed: true })).toThrow(OpentrailError);
  });
});
