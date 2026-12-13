---
"opentrail": minor
---

Add the trace view and a duplicate guard. The trace id now has its own indexed `trace_id` column, `audit.query({ traceId })` and the feed's `?traceId=` read one trace, and `ActivityFeed` shows the events of one trace as one item with its steps (`groupTraces`, `traceLabel`, and `groupByTrace` for your own markup). `log()` and `logMany()` take an `idempotencyKey`: the first event with a key is stored, and later ones with the same key return it, so a queue message delivered twice is logged once. The key has a unique index; run `opentrail generate` again to add the two columns and indexes.
