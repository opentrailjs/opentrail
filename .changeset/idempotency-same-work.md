---
"opentrail": patch
---

An `idempotencyKey` reused for another kind of target or actor with the same id, or for another outcome, throws as other reuse does. The second event was dropped without a word, for example the success after a failed try. `logMany()` with a reused key now stores none of the batch, so running it again doesn't store the others twice.
