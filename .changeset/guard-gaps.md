---
"opentrail": patch
---

Closes three ways around the append-only guard. On Postgres, a role allowed to delete old events could delete new ones by putting its own `clock_timestamp()` in front of Postgres's. On MySQL, an update that changed only the case or the accents of a name went through. On SQLite, `INSERT OR REPLACE` with a stored row's rowid swapped that row for another. Run `opentrail guard` again and add the new file as a migration to get them.
