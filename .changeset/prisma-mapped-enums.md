---
"opentrail": patch
---

`opentrailExtension` finds rows by an enum whose values have `@map` names. On Postgres, an update, upsert or delete with such an enum in its `where`, or in the model's key, failed with "invalid input value for enum": Opentrail locks the row with SQL of its own, and used the client's name for the value instead of the database's.
