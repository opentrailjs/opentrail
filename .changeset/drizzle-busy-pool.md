---
"opentrail": patch
---

Change capture on Drizzle throws when its transaction can't start, as when every connection in the pool is taken. Before, it said that the driver has no transactions, and made the change without locking its rows.
