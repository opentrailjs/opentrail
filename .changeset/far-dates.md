---
"opentrail": patch
---

A feed request, export or `query()` with a date past the year 9999 or before the year 1 is answered. On Postgres and MySQL the database refused such a date, and the request ended in a 500.
