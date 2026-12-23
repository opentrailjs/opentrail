---
"opentrail": patch
---

- When a server's clock was far ahead and is put right, new events get the right time at once. Until the clock caught up, or the app restarted, they were stamped with the wrong one.
- A plugin's `before` hook that returns nothing keeps the event. Every event was lost, with a warning that didn't say why.
- An adapter that is a class with `#private` fields works.
