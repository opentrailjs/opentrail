---
"opentrail": minor
---

**Breaking:** `redact` with `mode: "hash"` needs `OPENTRAIL_SECRET`, as every other feature that uses a key. Without one it stored a plain SHA-256, which gives a salary or a phone number to anyone who tries them all, and an audit log can't be put right afterwards. If you hash without a secret today, print one with `npx opentrail secret`. Hashes of the same value before and after the change don't match.
