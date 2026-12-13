---
"opentrail": minor
---

First release. Opentrail records who changed what, when and from where, stores it in your own database, and shows it back as an activity feed.

- `opentrail`: `opentrail()`, typed actions with `defineActions`, `log`, `logMany`, `query` with cursor paging, `get`, request context, plugins, redaction that always runs, the memory adapter, and `audit.handler` for the feed, which refuses every read until `authorize` allows it.
- Redaction now also hides `passwd`, `pwd`, `jwt`, `privateKey`, `cvv` and `cvc`, and keys written in one piece such as `newpassword`, `accesstoken` and `apikey`. `redact.hashKey` makes hashed values keyed (HMAC-SHA-256).
- `authorize` returning `{ organizationId }` with an empty or missing id now answers 403 instead of allowing every organization.
