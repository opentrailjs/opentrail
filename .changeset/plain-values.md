---
"opentrail": patch
---

`log()` stores the values of `changes` and `metadata` as they write themselves:

- A Prisma `Decimal` or a `URL` was stored as its internals or as `{}`, and a `bigint` made the call throw. A `Map`, a `Set` and an error are now stored with what they hold.
- What an object's own `toJSON` returned was not redacted. It is now.
- An object changed after a `log()` that wasn't awaited could be stored as changed. Now what is stored is what was there at the call.
- `changes: { status: "paid" }` was stored as an empty change. It now throws, since each field needs `before` and `after`.
