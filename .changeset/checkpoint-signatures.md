---
"opentrail": minor
---

`verify()` no longer accepts a checkpoint signed with the secret once you set a key pair, so a leaked secret can't be used to change the log and sign it again. If the secret signed checkpoints before you moved to a key pair, set `checkpoints.secretUntil` to the hash of the last one. An instance with only a `publicKey` no longer signs with the secret.

`verify({ expect })` and `opentrail verify --expect <hash>` check that a hash you kept outside the database is still in the chain, which finds checkpoints deleted from the end. `opentrail verify` now exits with 1 when there are no checkpoints.
