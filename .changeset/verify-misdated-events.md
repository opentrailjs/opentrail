---
"opentrail": patch
---

Security: `verify()` finds an event that was added with a made-up date. Reads for checkpoints, delivery and retention also compared the event's time, so a row with a new id and an old `occurred_at`, which a role with only `INSERT` can write, was never checked, while the feed showed it at the date it claimed. Those reads now go by id alone, `verify()` reports such a row as the new `misdated` problem, and `checkpoint()` never signs one. Adapters of your own: compare only the id in `readAfter`. The shared test suite checks it.
