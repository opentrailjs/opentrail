# opentrail

## 0.1.2

### Patch Changes

- ecb0770: `opentrail generate` works for a Prisma app before its client has the `AuditEvent` model. Loading the config stopped on `prismaAdapter`'s startup check, so the command that writes the model couldn't run, and the error pointed back at it. The adapter now checks when it is used while the CLI loads the config, and still fails at startup in the app. The CLI's next step also says to run `prisma generate`, as Prisma 7's `migrate dev` no longer regenerates the client.

## 0.1.1

### Patch Changes

- 96af41c: `withAudit` records in a Drizzle transaction it wraps. Wrapping a transaction the app opened, `withAudit(tx, audit, options)`, wrote each event on another connection: a rolled-back change kept its event, and on a database with one connection, such as PGlite or SQLite, the write waited on the transaction's lock or was lost. The events now go in that transaction and roll back with it, as they do in `auditedDb.transaction()`.
- a651c44: `withContext` keeps the context for a query the callback returns without awaiting it, such as `() => db.update(...)` with Drizzle or `() => prisma.invoice.update(...)` with Prisma. Those queries run only when awaited, which happened after `withContext` had returned, so their events were recorded without the actor or organization. They are now awaited inside the context, and `withContext` returns a promise of their result.

## 0.1.0

### Minor Changes

- f004c95: First release. Opentrail records who did what, to what, when and from where, keeps it in your own database, and shows it back as an activity feed and a log explorer.
  
  - **Core:** `opentrail()` with typed actions, `log`, `logMany`, `query` with cursor paging and filters (actor, target, action, organization, trace, outcome, text, time and `onBehalfOf`), request context, redaction that always runs, idempotency keys, traces, plugins and the memory adapter. One `secret` or `OPENTRAIL_SECRET` derives a key for every feature, with rotation.
  - **Databases:** Drizzle, Prisma and Kysely adapters for Postgres, MySQL, SQLite and SQL Server, with `opentrail generate` and `opentrail migrate`, table and column renames, and `createAdapter` with a shared test suite for your own adapter. `withAudit` for Drizzle and `opentrailExtension` for Prisma record inserts, updates and deletes with their before and after values.
  - **Reading:** `audit.handler`, which refuses every read until `authorize` allows it, with trusted origins, CORS and rate limiting; `audit.api` for server code; `opentrail/client`, a client typed from your server with client plugins; the React activity feed and the log explorer; and mount helpers for Next.js, Node and Fastify.
  - **Better Auth:** sign-ins, sign-ups, two-factor, password changes, sessions, impersonation, bans and roles, linked accounts, passkeys, API keys, organizations, members and invitations recorded with no other code. The feed can be served as Better Auth endpoints, with an auth client plugin and access by organization role.
  - **Integrations:** Hono, Next.js, Express, Fastify, NestJS and tRPC helpers, and AI agent tool calls for MCP servers and the Vercel AI SDK.
  - **Queues and delivery:** encrypted context headers for Kafka, RabbitMQ and any queue; at-least-once delivery to webhook (Standard Webhooks), Kafka, RabbitMQ, Datadog, Splunk and S3 sinks, with a delivery lease, dead letters and health checks; OCSF and CloudEvents formats.
  - **Integrity and compliance:** signed checkpoints with `verify`; an append-only guard for Postgres, MySQL, SQLite and SQL Server; retention with signed prune records and a dry run, which never removes an event a sink hasn't sent; legal holds; CSV and NDJSON export; and per-person erasure by crypto-shredding.
