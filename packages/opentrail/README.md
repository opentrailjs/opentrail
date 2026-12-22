# Opentrail

Open-source audit logs for TypeScript apps. Runs inside your app, stores in your own database.

[![npm](https://img.shields.io/npm/v/opentrail?color=blue)](https://www.npmjs.com/package/opentrail)
[![CI](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml/badge.svg)](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/opentrailjs/opentrail/blob/main/LICENSE)

[Documentation](https://opentrail.dev/docs) · [GitHub](https://github.com/opentrailjs/opentrail) · [Examples](https://github.com/opentrailjs/opentrail/tree/main/examples)

```sh
npm i opentrail
```

```ts
import { defineActions, opentrail } from "opentrail";
import { drizzleAdapter } from "opentrail/drizzle";

export const audit = opentrail({
  database: drizzleAdapter(db),
  actions: defineActions({
    "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
  }),
});

await audit.log({
  action: "invoice.updated",
  actor: { type: "user", id: user.id, name: user.name },
  target: { type: "invoice", id: invoice.id },
  changes: { amount: { before: 100, after: 120 } },
});

const { events, nextCursor } = await audit.query({ target: { type: "invoice", id: invoice.id } });
```

Create the table for your schema with the CLI, then migrate as usual:

```sh
npx opentrail generate --adapter drizzle --provider pg   # or --adapter prisma, or --adapter kysely for SQL
```

For a first try without a database, use `memoryAdapter()` from `opentrail`.

| Import                         | What it gives you                                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opentrail`                    | `opentrail()`, `log`, `query`, redaction, context, plugins, checkpoints, retention, export, per-person erasure, delivery health and the feed handler |
| `opentrail/drizzle`            | `drizzleAdapter`, `withAudit` and the audit table schemas for Postgres, MySQL and SQLite                                                             |
| `opentrail/prisma`             | `prismaAdapter` and `opentrailExtension` for Prisma 7                                                                                                |
| `opentrail/kysely`             | `kyselyAdapter` for Postgres, MySQL, SQLite and SQL Server                                                                                           |
| `opentrail/better-auth`        | `opentrailAudit`, `betterAuthContext`, `ownActivity` and `accessByRole`                                                                              |
| `opentrail/better-auth/client` | `opentrailAuditClient`, the auth client's plugin for the feed Better Auth serves                                                                     |
| `opentrail/next`               | `withOpentrail` and `toNextJsHandler`                                                                                                                |
| `opentrail/node`               | `toNodeHandler`, for `node:http`, Express and NestJS                                                                                                 |
| `opentrail/hono`               | `opentrailHono` middleware                                                                                                                           |
| `opentrail/express`            | `opentrailExpress` middleware                                                                                                                        |
| `opentrail/fastify`            | the `opentrailFastify` plugin and `toFastifyHandler`                                                                                                 |
| `opentrail/nestjs`             | `OpentrailInterceptor`                                                                                                                               |
| `opentrail/trpc`               | `opentrailTrpc` middleware                                                                                                                           |
| `opentrail/kafka`              | `kafkaSource`, `kafkaProducer` and `kafkaSink` for KafkaJS and Confluent                                                                             |
| `opentrail/rabbitmq`           | `rabbitSource`, `rabbitPublisher` and `rabbitSink` for amqplib                                                                                       |
| `opentrail/webhook`            | `webhookSink`, `verifyWebhook` and `generateWebhookSecret`                                                                                           |
| `opentrail/formats`            | `ocsf()` and `cloudEvents()` for any sink                                                                                                            |
| `opentrail/datadog`            | `datadogSink`                                                                                                                                        |
| `opentrail/splunk`             | `splunkSink` for Splunk's HTTP Event Collector                                                                                                       |
| `opentrail/s3`                 | `s3Sink` and `archiveCheckpoints` for S3, R2 and MinIO                                                                                               |
| `opentrail/metrics`            | `deliveryMetrics` for OpenTelemetry                                                                                                                  |
| `opentrail/agent`              | `opentrailMcp`, `opentrailTools` and `auditTool` for AI agent tool calls                                                                             |
| `opentrail/client`             | `createOpentrailClient`, typed from your server, with client plugins                                                                                 |
| `opentrail/react`              | `ActivityFeed` and `useActivity`, and the client                                                                                                     |
| `opentrail/explorer`           | `LogExplorer` and `useLogExplorer`                                                                                                                   |
| `opentrail/test-utils`         | The shared test suite every adapter passes                                                                                                           |

`drizzle-orm`, `@prisma/client`, `kysely`, `better-auth`, `react`, `fastify` and the other framework libraries are optional peer dependencies: install the ones you use. The Kafka and RabbitMQ helpers work with the client you already have. The `opentrail` CLI writes the audit table (`npx opentrail generate`), runs Kysely migrations, and checks, prunes and exports the log, and `opentrail health` reports each sink's lag.

The full documentation is at [opentrail.dev](https://opentrail.dev/docs). To report a vulnerability, see the [security policy](https://github.com/opentrailjs/opentrail/security/policy).

## License

MIT
