---
"opentrail": patch
---

A legal hold placed while `prune()` runs keeps the events of the batch in progress. `prune()` read the holds before calling `archive`, which can take minutes, and removed the batch without looking again. It now reads them again right before each delete, and with checkpoints on, signs that the held events stay. If your `archive` names its files after the first event alone, add the time: a batch can come again with some of its events, and must not write over the earlier file.
