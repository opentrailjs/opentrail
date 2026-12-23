---
"opentrail": minor
---

A legal hold can no longer be ended quietly in the database. `prune()` and `erase()` compare the hold table with the `legal_hold.placed` and `legal_hold.released` events, and stop when a hold was deleted, changed or ended without a release in the log. Those events now also say what the hold covers. `opentrail guard` covers the hold table: a hold can be released, and nothing else. Run it again and add the new file as a migration.
