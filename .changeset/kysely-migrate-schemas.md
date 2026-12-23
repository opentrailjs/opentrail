---
"opentrail": patch
---

`opentrail migrate` looks at the tables the app's queries reach. On Postgres and SQL Server, a table of the same name in another schema counted as the app's own, so `migrate` added columns to nothing or did nothing, and the first event failed. It also works on a Kysely db with `CamelCasePlugin`, where it crashed, and says so when the db has `.withSchema()`, where it made the tables in one schema and the events went to another.
