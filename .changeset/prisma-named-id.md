---
"opentrail": patch
---

Change capture on Prisma finds the key of a model with `@@id(name: "...", fields: [...])`. Before, it only read the fields when they came first, so it named rows by a unique field, or not at all.
