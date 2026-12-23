---
"opentrail": patch
---

Opentrail works with read replicas. With Drizzle's `withReplicas()` or `@prisma/extension-read-replicas`, it reads on the primary, so a replica that lags behind can't hide an event with a repeated `idempotencyKey` or the row a write just made. Writes on Drizzle's `db.$primary` are recorded as well.
