---
"opentrail": minor
---

Add `audit.handler`, which serves the activity feed and refuses every request until the app passes `authorize`; `opentrail/better-auth`, a Better Auth plugin that records sign-ins, sign-ups, account changes and organization membership; and `opentrail/react`, with `createOpentrailClient`, `ActivityFeed`, `ActivityItem`, `ChangeList` and `useActivity`. Plugins can add their own endpoints to the handler. The core also exports `headersContext`.
