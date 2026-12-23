---
"opentrail": patch
---

`opentrailExtension` records fields the app's Prisma client leaves out of every result, with `new PrismaClient({ omit: { user: { passwordHash: true } } })`. Changes to them weren't in the events, and a write that changed nothing else had no event at all. The app's own results still leave them out, and redaction applies to them as to any field.
