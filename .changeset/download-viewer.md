---
"opentrail": patch
---

Someone who downloads the log is recorded as `system` when neither `authorize` nor the request's context says who it is. Your logger now gets a warning that says what to return: `viewer: { id, name }`.
