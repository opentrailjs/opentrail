<div align="center">

# Opentrail

**Open-source audit logs for TypeScript apps.**<br>
Runs inside your app. Stores in your own database.

[![npm](https://img.shields.io/npm/v/opentrail?color=blue)](https://www.npmjs.com/package/opentrail)
[![CI](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml/badge.svg)](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Documentation](https://opentrail.dev/docs) · [Quick start](#quick-start) · [Examples](#examples) · [Contributing](CONTRIBUTING.md)

</div>

Opentrail answers one question well: _who changed what, when, and from where._ It gives your app a typed audit log, a "recent activity" feed and record history, with passwords and tokens hidden by default.

## Features

- **In your database.** Postgres, MySQL and SQLite through Drizzle, Prisma or Kysely, and SQL Server through Kysely. No separate service, no per-event bill, nothing sent anywhere unless you add a sink.
- **Typed.** Declared actions autocomplete, and an action logged with the wrong target fails to compile.
- **Safe by default.** Keys like `password`, `token`, `secret`, `apiKey`, `authorization`, `cookie` and `cardNumber` become `"[REDACTED]"` at any depth, in any spelling. Redaction always runs, after every plugin.
- **Changes recorded for you.** `withAudit` for Drizzle and `opentrailExtension` for Prisma record inserts, updates and deletes with their before and after values.
- **Request context.** Set the actor, IP and request id once per request; every `log()` inside picks them up, through queues too.
- **Append-only and tamper-evident.** Signed checkpoints with `opentrail verify`, database triggers that refuse edits, and retention that keeps a signed record of what it removed.
- **For security teams.** Sinks for Datadog, Splunk, S3, webhooks, Kafka and RabbitMQ, in OCSF or CloudEvents, plus export, legal holds and per-person erasure.
- **For your users.** An activity feed and a searchable log explorer for React, behind access rules you control.
- **Better Auth.** Sign-ins, two-factor, sessions, passkeys, API keys and organization changes recorded with no other code, and the feed served by Better Auth itself.

## Quick start

You need Node 22 or later.

```sh
npm i opentrail
```

Log and query, in memory:

```ts
import { defineActions, memoryAdapter, opentrail } from "opentrail";

const audit = opentrail({
  database: memoryAdapter(),
  actions: defineActions({
    "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
  }),
});

await audit.log({
  action: "invoice.updated", // autocompletes
  actor: { type: "user", id: "user_1", name: "Abebe" },
  target: { type: "invoice", id: "inv_1", name: "INV-001" },
  changes: { amount: { before: 100, after: 120 }, password: { before: "old", after: "new" } },
});

const { events } = await audit.query({ target: { type: "invoice", id: "inv_1" } });
console.log(events[0].changes);
// { amount: { before: 100, after: 120 }, password: { before: "[REDACTED]", after: "[REDACTED]" } }
```

Then add the table to your database. With Drizzle and Postgres:

```sh
npx opentrail generate --adapter drizzle --provider pg
```

It writes the table to `./audit-schema.ts`; add it to your schema and migrate as usual. Use `--provider mysql` or `sqlite` for those databases, `--adapter prisma` for a Prisma model, or `--adapter kysely` for plain SQL. Then swap in the real adapter:

```ts
import { drizzleAdapter } from "opentrail/drizzle";

export const audit = opentrail({ database: drizzleAdapter(db), actions });
```

With Prisma use `prismaAdapter(prisma)` from `opentrail/prisma`, and with Kysely `kyselyAdapter(db)` from `opentrail/kysely`. The [installation guide](https://opentrail.dev/docs/installation) sets it up in your app step by step, with tabs for each ORM and framework.

## Usage

### Record changes automatically

```ts
// Drizzle
import { drizzleAdapter, withAudit } from "opentrail/drizzle";

export const audit = opentrail({ database: drizzleAdapter(db), actions });
export const auditedDb = withAudit(db, audit, { tables: { invoices: { ignore: ["updatedAt"] } }, schema });

await auditedDb.update(invoices).set({ amount: 120 }).where(eq(invoices.id, "inv_1"));
// → invoice.updated with changes { amount: { before: 100, after: 120 } }
```

```ts
// Prisma
import { opentrailExtension, prismaAdapter } from "opentrail/prisma";

export const audit = opentrail({ database: prismaAdapter(prisma), actions });
export const db = prisma.$extends(opentrailExtension(audit, { models: { Invoice: { ignore: ["updatedAt"] } } }));
```

See [Drizzle](https://opentrail.dev/docs/drizzle) and [Prisma](https://opentrail.dev/docs/prisma) for transactions and what is recorded.

### Better Auth

```ts
import { authActions, opentrailAudit } from "opentrail/better-auth";

export const audit = opentrail({
  database: drizzleAdapter(db),
  actions: defineActions({ ...authActions, ...appActions }),
});

export const auth = betterAuth({
  plugins: [organization(), opentrailAudit({ audit, feed: { access: "organization" } })],
});
```

Passwords, tokens and keys are never recorded. With `feed`, Better Auth serves the activity feed at `/api/auth/audit` with the session it already has, and `authClient.audit.feed()` reads it. See [Better Auth](https://opentrail.dev/docs/better-auth).

### The activity feed

Mount the handler once. It refuses every request until you say who may read what:

```ts
// app/api/audit/[...path]/route.ts
export const { GET, POST, PATCH, PUT, DELETE, OPTIONS } = toNextJsHandler(audit); // opentrail/next

// lib/audit.ts
opentrail({
  // ...
  authorize: async (request) => {
    const member = await auth.api.getActiveMember({ headers: request.headers }).catch(() => null);
    return member ? { organizationId: member.organizationId } : false; // every read stays in that organization
  },
});
```

Then render it:

```tsx
const opentrailClient = createOpentrailClient<typeof audit>({ baseURL: "/api/audit" });

<ActivityFeed client={opentrailClient} target={{ type: "invoice", id }} /> // "Abebe changed price from 100 to 120"
<LogExplorer client={opentrailClient} />
```

See [the feed](https://opentrail.dev/docs/feed), [React](https://opentrail.dev/docs/react) and [the log explorer](https://opentrail.dev/docs/explorer).

### Request context

```ts
// Hono, Express, Fastify, NestJS, tRPC and Next.js each have a helper
app.use(opentrailHono(audit, { getActor: (c) => ({ type: "user", id: c.get("userId") }) }));

// Jobs, server actions and scripts
await audit.withContext({ actor: { type: "system", id: "billing-job" } }, () => runJob());

// AI agents: every MCP tool call runs as the agent, for the signed-in user, and is logged
opentrailMcp(audit, mcpServer, { agent: { id: "billing-mcp", name: "Billing assistant" } });

// Queues: the worker's events keep the person who started the work
const producer = kafkaProducer(audit, kafka.producer());
await consumer.run({ eachMessage: kafkaSource(audit, ({ message }) => payInvoice(message)) });
```

A failed write logs a warning and the request goes on. Write inside your transaction with `audit.log(event, { tx })`, or pass `onError: "throw"`, and a failed write fails the operation instead. The changes `withAudit` and `opentrailExtension` record always commit together with their events.

## Entry points

Everything ships in one package, `opentrail`. Import what you use: the ORMs, Better Auth, React and the framework libraries are optional peer dependencies.

| Import                         | What it gives you                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `opentrail`                    | `opentrail()`, `log`, `query`, redaction, context, plugins, the feed handler, delivery, checkpoints, retention, export and erasure |
| `opentrail/drizzle`            | `drizzleAdapter` and `withAudit`, for Postgres, MySQL and SQLite                                                                   |
| `opentrail/prisma`             | `prismaAdapter` and `opentrailExtension`, for Prisma 7                                                                             |
| `opentrail/kysely`             | `kyselyAdapter`, for Postgres, MySQL, SQLite and SQL Server                                                                        |
| `opentrail/better-auth`        | `opentrailAudit`, `betterAuthContext`, `ownActivity` and `accessByRole`                                                            |
| `opentrail/better-auth/client` | `opentrailAuditClient`, for `authClient.audit.feed()`                                                                              |
| `opentrail/next`               | `withOpentrail` and `toNextJsHandler`                                                                                              |
| `opentrail/node`               | `toNodeHandler`, for `node:http`, Express and NestJS                                                                               |
| `opentrail/hono`               | `opentrailHono` middleware                                                                                                         |
| `opentrail/express`            | `opentrailExpress` middleware                                                                                                      |
| `opentrail/fastify`            | the `opentrailFastify` plugin and `toFastifyHandler`                                                                               |
| `opentrail/nestjs`             | `OpentrailInterceptor`                                                                                                             |
| `opentrail/trpc`               | `opentrailTrpc` middleware                                                                                                         |
| `opentrail/kafka`              | `kafkaSource`, `kafkaProducer` and `kafkaSink`, for KafkaJS and Confluent's client                                                 |
| `opentrail/rabbitmq`           | `rabbitSource`, `rabbitPublisher` and `rabbitSink`, for amqplib                                                                    |
| `opentrail/webhook`            | `webhookSink` and `verifyWebhook`, signed the Standard Webhooks way                                                                |
| `opentrail/formats`            | `ocsf()` and `cloudEvents()`, for any sink                                                                                         |
| `opentrail/datadog`            | `datadogSink`                                                                                                                      |
| `opentrail/splunk`             | `splunkSink`, for Splunk's HTTP Event Collector                                                                                    |
| `opentrail/s3`                 | `s3Sink` with Object Lock, and `archiveCheckpoints`                                                                                |
| `opentrail/metrics`            | `deliveryMetrics`, for OpenTelemetry                                                                                               |
| `opentrail/agent`              | `opentrailMcp`, `opentrailTools` and `auditTool`, for AI agent tool calls                                                          |
| `opentrail/client`             | `createOpentrailClient`, a client typed from your server                                                                           |
| `opentrail/react`              | `ActivityFeed`, `ActivityItem`, `ChangeList` and `useActivity`                                                                     |
| `opentrail/explorer`           | `LogExplorer` and `useLogExplorer`                                                                                                 |
| `opentrail/test-utils`         | `runAdapterTests()`, the shared suite every adapter passes                                                                         |

The `opentrail` CLI writes the audit table (`generate`), runs Kysely migrations (`migrate`), and covers the append-only guard, checkpoints, retention, export, delivery health and erasure. See [the CLI](https://opentrail.dev/docs/cli).

## Documentation

The full documentation is at **[opentrail.dev](https://opentrail.dev/docs)**:

- [Installation](https://opentrail.dev/docs/installation), [Basic usage](https://opentrail.dev/docs/basic-usage) and [Concepts](https://opentrail.dev/docs/concepts)
- [Drizzle](https://opentrail.dev/docs/drizzle), [Prisma](https://opentrail.dev/docs/prisma), [Kysely](https://opentrail.dev/docs/kysely) and [Better Auth](https://opentrail.dev/docs/better-auth)
- [Frameworks](https://opentrail.dev/docs/frameworks), [Queues](https://opentrail.dev/docs/queues) and [Sinks and delivery](https://opentrail.dev/docs/delivery)
- [Tamper-evident log](https://opentrail.dev/docs/tamper-evident), [Retention](https://opentrail.dev/docs/retention) and [Personal data](https://opentrail.dev/docs/personal-data)
- [Security](https://opentrail.dev/docs/security) and [Compliance](https://opentrail.dev/docs/compliance)

## Examples

| Example                                                       | What it shows                                                               |
| ------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [next-drizzle-better-auth](examples/next-drizzle-better-auth) | A Next.js app with Drizzle, Better Auth, the activity feed and the explorer |
| [drizzle-invoices](examples/drizzle-invoices)                 | Changes recorded with Drizzle on SQLite, Postgres and MySQL                 |
| [hono-prisma](examples/hono-prisma)                           | A Hono API with Prisma                                                      |
| [express-kysely](examples/express-kysely)                     | An Express API with Kysely                                                  |
| [better-auth-feed](examples/better-auth-feed)                 | Better Auth events and an organization's feed                               |
| [delivery-webhook](examples/delivery-webhook)                 | Events sent to a webhook after they commit                                  |
| [queue-memory](examples/queue-memory)                         | Context carried through a queue                                             |
| [queue-brokers](examples/queue-brokers)                       | Context carried through Kafka and RabbitMQ                                  |
| [memory-script](examples/memory-script)                       | Logging and querying in memory                                              |

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up the repository, run the tests against every database, and open a pull request.

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
