---
"opentrail": patch
---

`withAudit` tells apart tables with the same name in different database schemas. It looked tables up by name alone, so with `users` listed and a `crm.users` in the app too, a write to one was read from the other: the write failed, or its event had the wrong row. List a table in a schema as `"crm.users"`; the short name still works when no other table has it. The `table` and `cascadeFrom` metadata of its events have the full name.

Updates through a Drizzle `alias()` are recorded too. They weren't, without a warning.
