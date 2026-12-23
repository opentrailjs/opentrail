---
"opentrail": patch
---

An event is stored whatever its text holds. Postgres refuses a NUL character, and half an emoji inside JSON, so an event with one in a title, a name or metadata wasn't logged, and a person could keep what they did out of the log. Both are now stored as `�` (U+FFFD), in filters and in a sink's error too.
