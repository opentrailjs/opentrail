---
"opentrail": patch
---

`withAudit` records upserts for what they did in more cases:

- An upsert by a unique column, such as an email on a table whose ids the database makes, is recorded as `created` or `updated` with its row and changes. It was a summary called `created`, also when it updated a row.
- `onConflictDoNothing()` and MySQL's `ignore()` record only the rows they added. They recorded `created` when they added none.
- An upsert that updates a row another transaction added a moment earlier is recorded as `updated`, also on Postgres. It was `created`.
