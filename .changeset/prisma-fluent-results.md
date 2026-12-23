---
"opentrail": patch
---

A relation read straight from a write, `db.member.update({ ... }).team()`, gives the same result under `opentrailExtension` as without it. It gave `{ team: { ... } }` instead of the team, and a create's event could name the related row instead of the new one.
