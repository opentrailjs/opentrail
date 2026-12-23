---
"opentrail": patch
---

`withAudit` and `opentrailExtension` no longer lock rows more than your own statement does. They read rows with `FOR UPDATE` on Postgres, which also holds back inserts of rows that point at them, so two transactions that each add an order and then update its customer deadlocked, though they don't without Opentrail. The lock is now `FOR NO KEY UPDATE` unless the row is deleted or one of its keys changes. With Drizzle, an insert with `onConflictDoNothing()` locks nothing.
