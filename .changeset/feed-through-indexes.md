---
"opentrail": minor
---

The feed stays fast on a big event table. Without a filter, or with only a time range, an outcome or a search, it reads the newest events through the primary key instead of sorting every event. With the Drizzle adapter on Postgres, a page of one organization, person or record uses its index: before, Postgres couldn't, because Drizzle makes it with `NULLS LAST` and the query asked for the other order. No migration is needed.
