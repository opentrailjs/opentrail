---
"opentrail": minor
---

- `audit.log()`, `audit.query()`, `withContext()` and the framework helpers take ids that are numbers or bigints, such as a serial primary key, with no `String()` around them. They are stored as text, as before. A context with a numeric actor id is now also restored from its header in another process.
- `withOpentrail` takes a handler whose request is Next's `NextRequest`.
