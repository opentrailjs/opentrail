---
"opentrail": patch
---

- When `authorize` limits a reader to one actor, `?actorType=` and `?includeOnBehalfOf=false` narrow what they get. They were ignored, in downloads too.
- A plugin route's `queryEvents` for an organization or actor outside the reader's scope finds nothing. It gave the events of the scope instead, as if they were what was asked for.
- `from` and `to` refuse a day that doesn't exist, such as `2026-02-30`, which was read as March 2.
