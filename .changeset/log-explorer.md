---
"opentrail": minor
---

Add the log explorer. `audit.query()`, the feed and `/export` take `search` and `outcome`. A new `GET /actions` route and `client.actions()` list the defined actions. `opentrail/explorer` ships `LogExplorer` and `useLogExplorer`, and the shadcn registry has a styled `log-explorer`. The request handler now loads on first request, which keeps the core bundle smaller.
