---
"opentrail": minor
---

`archiveCheckpoints()` never writes over a copy it made. Each checkpoint goes to `checkpoints/<number>_<hash>.json`, written only when it isn't there yet. Before, a second run put a new version over the old one, also with Object Lock, so a log that was signed again could take the place of the honest copy. Pass a hash from the bucket to `opentrail verify --expect` to check your log against it.
