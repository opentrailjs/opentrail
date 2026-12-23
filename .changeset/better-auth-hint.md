---
"opentrail": patch
---

When `audit.api.feed()` answers 403 because there is no `authorize`, the warning in the server's log says what to call if Better Auth serves the feed: `auth.api.getAuditFeed()`.
