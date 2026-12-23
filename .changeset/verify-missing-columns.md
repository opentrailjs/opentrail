---
"opentrail": minor
---

`verify()` no longer reports every event as changed after you take out a plugin that added a column. New checkpoints list the plugin columns their events have values in, and `verify()` names the one this instance doesn't read. An instance without the `retention` option now says so when events look deleted.
