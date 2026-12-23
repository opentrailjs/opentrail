---
"opentrail": patch
---

`opentrailExtension` never leaves out a row it can't read back, such as one behind row-level security or on a replica that lags: a create, update or upsert of a single row then has an event with the row's id and a `reason`, and a warning. There was no event.

On Postgres, an upsert that updates a row another transaction added a moment earlier is recorded as `updated`. It was `created`.
