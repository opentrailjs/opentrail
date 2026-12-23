---
"opentrail": patch
---

On MySQL, `withAudit` and `opentrailExtension` no longer make transactions deadlock that upsert different new rows. Opentrail locked the row an upsert might find before looking whether it is there; in MySQL's default REPEATABLE READ that locks the gap around a missing key, and each transaction then waited for the other to insert. It now looks first and locks only rows that are there.

With Drizzle on MySQL, an update that changes nothing in a row another transaction changed first is no longer recorded as a change back to the old values, and an upsert that updates a row another transaction added meanwhile is recorded as an update, not as `created`.
