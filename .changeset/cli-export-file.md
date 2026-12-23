---
"opentrail": patch
---

`opentrail export --force` keeps the old file until the new one is complete, so an export that fails midway no longer destroys the last good one. `-o` with the name of a folder says so instead of crashing, and `opentrail export -o - | head` ends without an error.
