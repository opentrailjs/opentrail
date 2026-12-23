---
"opentrail": minor
---

Security: someone removed from an organization can no longer read its audit log. Better Auth keeps the organization active in the session of a person another member removes, and three reads trusted the session: `opentrailAudit({ feed: { access: "organization" } })`, `ownActivity(auth, { organization: true })`, and the `authorize` example in the docs. The first two now look the person up among the members on each request, as `{ roles }` and `accessByRole` did already, and `access: "organization"` needs Better Auth's `organization()` plugin. If you copied the example, replace it:

```ts
authorize: async (request) => {
  const member = await auth.api.getActiveMember({ headers: request.headers }).catch(() => null);
  return member ? { organizationId: member.organizationId } : false;
},
```
