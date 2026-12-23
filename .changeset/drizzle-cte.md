---
"opentrail": minor
---

On Drizzle, a write to a captured table inside another query, such as `db.$with("x").as(db.update(...))`, throws, as `db.batch()` does. Before, it ran and nothing was recorded.
