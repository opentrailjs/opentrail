---
"opentrail": patch
---

`withContext` keeps the context for a query the callback returns without awaiting it, such as `() => db.update(...)` with Drizzle or `() => prisma.invoice.update(...)` with Prisma. Those queries run only when awaited, which happened after `withContext` had returned, so their events were recorded without the actor or organization. They are now awaited inside the context, and `withContext` returns a promise of their result.
