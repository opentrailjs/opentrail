---
"opentrail": patch
---

`opentrail generate` works for a Prisma app before its client has the `AuditEvent` model. Loading the config stopped on `prismaAdapter`'s startup check, so the command that writes the model couldn't run, and the error pointed back at it. The adapter now checks when it is used while the CLI loads the config, and still fails at startup in the app. The CLI's next step also says to run `prisma generate`, as Prisma 7's `migrate dev` no longer regenerates the client.
