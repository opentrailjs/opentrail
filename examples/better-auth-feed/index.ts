// Better Auth records sign-ups, sign-ins and organization changes through the
// Opentrail plugin, and audit.handler serves them to the activity feed, scoped to
// the signed-in user's organization.
//
// Run with: pnpm --filter @opentrail/example-better-auth-feed example
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { defineActions, memoryAdapter, opentrail } from "opentrail";
import { authActions, betterAuthContext, opentrailAudit } from "opentrail/better-auth";
import { createOpentrailClient, OpentrailClientError } from "opentrail/client";
import { withOpentrail } from "opentrail/next";
import { formatEvent } from "opentrail/react";

const BASE = "http://localhost:3000";

const actions = defineActions({
  ...authActions,
  "invoice.updated": { target: "invoice" },
});

// The audit log. Without `authorize` the feed would answer 403 to everyone.
const audit = opentrail({
  database: memoryAdapter(),
  actions,
  authorize: async (request) => {
    // Their row among the members of their active organization, or an error when they aren't one.
    const member = await auth.api.getActiveMember({ headers: request.headers }).catch(() => null);
    // Members read their own organization's log and nothing else.
    if (!member) return false;
    return { organizationId: member.organizationId, viewer: { id: member.userId, name: member.user.name } };
  },
});

const options = {
  baseURL: BASE,
  secret: "example-secret-that-is-at-least-32-characters",
  database: new DatabaseSync(":memory:"),
  emailAndPassword: { enabled: true },
  plugins: [organization(), opentrailAudit({ audit })],
} satisfies BetterAuthOptions;
await (await getMigrations(options)).runMigrations();
const auth = betterAuth(options);

/** The session cookie from a Better Auth response, ready to send back. */
function cookieOf(headers: Headers): Headers {
  const cookie = headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return new Headers({ cookie, "user-agent": "opentrail-example", "x-forwarded-for": "196.188.0.10" });
}

// 1. Abebe signs up and starts an organization. Sara signs up too.
const abebe = cookieOf(
  (
    await auth.api.signUpEmail({
      body: { email: "abebe@example.com", password: "a-long-password", name: "Abebe" },
      headers: new Headers({ "x-forwarded-for": "196.188.0.10" }),
      returnHeaders: true,
    })
  ).headers,
);
const org = await auth.api.createOrganization({ body: { name: "Orbit", slug: "orbit" }, headers: abebe });
assert(org);
await auth.api.setActiveOrganization({ body: { organizationId: org.id }, headers: abebe });

const sara = cookieOf(
  (
    await auth.api.signUpEmail({
      body: { email: "sara@example.com", password: "another-long-password", name: "Sara" },
      returnHeaders: true,
    })
  ).headers,
);

// 2. Abebe invites Sara and she accepts. A wrong password is recorded too.
const invitation = await auth.api.createInvitation({
  body: { email: "sara@example.com", role: "admin", organizationId: org.id },
  headers: abebe,
});
await auth.api.acceptInvitation({ body: { invitationId: invitation.id }, headers: sara });
await auth.api
  .signInEmail({ body: { email: "sara@example.com", password: "wrong-password" }, headers: new Headers() })
  .catch(() => {});

// 3. A route handler logs the app's own events. withOpentrail fills in the actor
//    and organization from the Better Auth session, plus IP and user agent.
const updateInvoice = withOpentrail(
  audit,
  async () => {
    await audit.log({
      action: "invoice.updated",
      target: { type: "invoice", id: "inv_1", name: "INV-1" },
      changes: { price: { before: 100, after: 120 } },
    });
    return Response.json({ ok: true });
  },
  betterAuthContext(auth),
);
await updateInvoice(new Request(`${BASE}/api/invoices/inv_1`, { method: "PATCH", headers: abebe }));

// 4. The feed, read the way the React components read it.
const client = createOpentrailClient<typeof audit>({
  baseURL: `${BASE}/api/audit`,
  fetch: ((url: string, init?: RequestInit) => audit.handler(new Request(url, init))) as typeof fetch,
  headers: abebe,
});
const page = await client.feed();
console.log("Orbit's activity, as Abebe sees it:");
for (const event of page.events) console.log(`  ${formatEvent(event, { actions: page.actions })}`);

assert.ok(page.events.every((e) => e.organizationId === org.id));
assert.deepEqual(
  page.events.map((e) => e.action),
  ["invoice.updated", "organization.member_added", "organization.invitation_sent", "organization.created"],
);

// Without a session, or with no active organization, the feed refuses.
const anonymous = createOpentrailClient({
  baseURL: `${BASE}/api/audit`,
  fetch: ((url: string) => audit.handler(new Request(url))) as typeof fetch,
});
const refused = await anonymous.feed().catch((e: unknown) => e);
assert(refused instanceof OpentrailClientError);
console.log(`\nWithout a session the feed answers ${refused.status}.`);
assert.equal(refused.status, 403);

// The whole log, outside the feed, has the sign-ins too.
const all = await audit.query({ limit: 100 });
console.log("\nEverything Better Auth recorded:");
for (const e of all.events.toReversed()) console.log(`  ${formatEvent(e)} (${e.context?.ip ?? "no IP"})`);
assert.ok(all.events.some((e) => e.action === "user.signed_in" && e.outcome === "failure"));
assert.ok(!JSON.stringify(all.events).includes("wrong-password"));
