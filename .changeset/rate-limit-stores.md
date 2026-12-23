---
"opentrail": patch
---

- The rate limit with `storage: "database"` stops after 20 tries when it can't read back a count it wrote, as when reads go to a replica that lags, and says what to do. It wrote and read without end, up to 150,000 times for one request.
- The rate limit in memory no longer looks through every count for each new client once it holds 100,000 of them.
