---
"opentrail": patch
---

`withAudit` records in a Drizzle transaction it wraps. Wrapping a transaction the app opened, `withAudit(tx, audit, options)`, wrote each event on another connection: a rolled-back change kept its event, and on a database with one connection, such as PGlite or SQLite, the write waited on the transaction's lock or was lost. The events now go in that transaction and roll back with it, as they do in `auditedDb.transaction()`.
