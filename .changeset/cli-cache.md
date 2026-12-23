---
"opentrail": patch
---

The `opentrail` command no longer leaves your config in a cache that other tools read. Better Auth's `npx auth generate` failed with "Cannot find module '@/db'" after you changed `lib/audit.ts` and ran an `opentrail` command first.
