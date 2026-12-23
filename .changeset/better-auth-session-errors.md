---
"opentrail": patch
---

`ownActivity` and `accessByRole` answer 500 when the session can't be read, such as when the database is down. Before, they answered 403, so an outage looked like a signed-out person.
