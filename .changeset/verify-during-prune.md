---
"opentrail": patch
---

`verify()` passes while `prune()` runs on another server. It read the retention records first and the events after, so events removed in between looked deleted by someone, and a scheduled check could raise a false alarm. When a range doesn't match, it now looks for a newer signed record before it reports a problem. Two `prune()` runs at once no longer stop each other the same way.
