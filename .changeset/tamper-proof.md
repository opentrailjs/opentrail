---
"opentrail": minor
---

Prove nobody edited the audit log. New option `checkpoints: { secret }` adds `audit.checkpoint()`, which hashes the events written since the last checkpoint together with that checkpoint's hash and signs the result (HMAC-SHA256), and `audit.verify()`, which checks every checkpoint and names the first event that was changed, added or deleted. The checkpoint code loads on first use. New CLI commands: `opentrail checkpoint`, `opentrail verify`, and `opentrail guard`, which writes SQL triggers that refuse `UPDATE` and `DELETE` on the audit tables for Postgres, MySQL and SQLite. Adapters gain optional `readRows` and `insertRow`, which the memory, Drizzle and Prisma adapters implement. Adds `checkpointTable`, `DEFAULT_CHECKPOINT_TABLE` and the checkpoint types.
