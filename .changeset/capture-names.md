---
"opentrail": minor
---

`withAudit` refuses a table your Drizzle schema doesn't have, when your app starts, and says which name to use: tables go by their name in the database, so `lineItems` is `line_items`. Before, a wrong name recorded nothing and said nothing. A misspelled field in `ignore` is refused too, in `withAudit` and in `opentrailExtension`. Without the schema, a write to a table with a name like the one you listed logs a warning. `ignore` and `id` take a `readonly` list.
