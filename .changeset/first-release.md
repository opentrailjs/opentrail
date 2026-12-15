---
"opentrail": minor
---

First release. Opentrail records who did what, to what, when and from where, keeps it in your own database, and shows it back as an activity feed and a log explorer.

- Core: `opentrail()`, typed actions, `log`, `logMany`, `query` with cursor paging and filters, request context with a configurable `clientIp`, redaction that always runs, idempotency keys, traces, plugins and the memory adapter.
- Databases: Drizzle, Prisma and Kysely adapters for Postgres, MySQL, SQLite and SQL Server, with `opentrail generate` and `opentrail migrate`.
- Reading: `audit.handler` that refuses every read until `authorize` allows it, the React activity feed and the log explorer.
- Integrations: Better Auth, Hono, Next.js, Express, Fastify, NestJS, tRPC and an AI agent and MCP helper.
- Queues and delivery: signed context headers for Kafka and RabbitMQ, at-least-once delivery to webhook, Kafka, RabbitMQ, Datadog, Splunk and S3 sinks, OCSF and CloudEvents formats, and delivery health checks.
- Integrity and compliance: signed checkpoints with `verify`, an append-only guard for Postgres, MySQL, SQLite and SQL Server, retention with signed prune records, a dry run, and no removal of events a sink has not sent yet, legal holds, CSV and NDJSON export, and per-person erasure by crypto-shredding.
