<div align="center">

# Opentrail

**Audit logs for TypeScript apps, in your own database.**<br>
Who changed what, when, and from where.

[![npm](https://img.shields.io/npm/v/opentrail?color=blue)](https://www.npmjs.com/package/opentrail)
[![CI](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml/badge.svg)](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Documentation](https://opentrail.dev/docs) · [Installation](https://opentrail.dev/docs/installation) · [Examples](#examples) · [Roadmap](https://opentrail.dev/docs/roadmap)

<img src="apps/docs/public/og.png" alt="Opentrail's activity feed: Abebe changed amount on INV-001 from 100 to 120" width="800">

</div>

Sooner or later someone asks "who changed this?": a customer, your support team, or an auditor. Most teams answer with an `audit_log` table they build themselves, and then have to add everything around it: values before and after, no passwords in the log, a page customers can read, proof that nobody edited it.

Opentrail is that work, done. It is a library, not a service: it runs inside your app and writes to the database you already have.

## Try it

You need Node 22 or later, and no database:

```sh
npm i opentrail
```

Save this as `audit-demo.mjs` and run `node audit-demo.mjs`:

```js
import { memoryAdapter, opentrail } from "opentrail";

const audit = opentrail({ database: memoryAdapter() });

await audit.log({
  action: "invoice.updated",
  actor: { type: "user", id: "user_1", name: "Abebe" },
  target: { type: "invoice", id: "inv_1", name: "INV-001" },
  changes: {
    amount: { before: 100, after: 120 },
    password: { before: "old", after: "new" },
  },
});

const { events } = await audit.query({ target: { type: "invoice", id: "inv_1" } });
console.log(events[0].actor.name, events[0].action, events[0].changes);
// Abebe invoice.updated {
//   amount: { before: 100, after: 120 },
//   password: { before: '[REDACTED]', after: '[REDACTED]' }
// }
```

## Add it to your app

**1. Connect your database.** This is Drizzle. There are adapters for [Prisma](https://opentrail.dev/docs/prisma) and [Kysely](https://opentrail.dev/docs/kysely) too.

```ts
// lib/audit.ts
import { opentrail } from "opentrail";
import { drizzleAdapter, withAudit } from "opentrail/drizzle";
import { db } from "./db";
import * as schema from "./schema";

export const audit = opentrail({ database: drizzleAdapter(db) });

// Every insert, update and delete on these tables is recorded
export const auditedDb = withAudit(db, audit, { schema, tables: { invoices: true } });
```

**2. Create the table.** This writes `audit-schema.ts`. Add it to your Drizzle schema, then migrate as usual:

```sh
npx opentrail generate
```

**3. Change something.** The event has the values before and after, and commits together with the change:

```ts
await auditedDb.update(invoices).set({ amount: 120 }).where(eq(invoices.id, "inv_1"));
// invoice.updated  { amount: { before: 100, after: 120 } }
```

**4. Show it to your users**, once you've said [who can read what](https://opentrail.dev/docs/feed):

```tsx
<ActivityFeed client={opentrailClient} target={{ type: "invoice", id: "inv_1" }} />;
// Abebe changed amount from 100 to 120 · 2 minutes ago
```

The [installation guide](https://opentrail.dev/docs/installation) does this step by step, for each ORM, framework and auth library.

## What you get

- **[Your own database](https://opentrail.dev/docs/adapters).** Postgres, MySQL, SQLite or SQL Server, with Drizzle, Prisma or Kysely. Nothing is sent anywhere unless you ask for it.
- **[Changes recorded for you](https://opentrail.dev/docs/drizzle)**, with Drizzle and Prisma.
- **[Sign-ins and teams](https://opentrail.dev/docs/better-auth).** One Better Auth plugin records sign-ins, password changes, members, roles and more.
- **[Who did it](https://opentrail.dev/docs/frameworks)**, set once for each request, in Next.js, Hono, Express, Fastify, NestJS and tRPC. It follows the work into [queues](https://opentrail.dev/docs/queues) and [AI agents](https://opentrail.dev/docs/agents).
- **[A feed](https://opentrail.dev/docs/react) and a [searchable log](https://opentrail.dev/docs/explorer)** for React. Each person sees only what you allow.
- **[No secrets in the log](https://opentrail.dev/docs/concepts#redaction).** Passwords, tokens and card numbers are replaced before an event is stored.
- **[Proof that nobody edited it](https://opentrail.dev/docs/tamper-evident)**, with signed checkpoints and database triggers.
- **[Retention, legal holds](https://opentrail.dev/docs/retention) and [erasing one person](https://opentrail.dev/docs/personal-data).**
- **[Sinks](https://opentrail.dev/docs/delivery)** to Datadog, Splunk, S3, Kafka, RabbitMQ or a webhook, with retries.

Not sure it fits? The [comparison](https://opentrail.dev/docs/comparison) says when something else is a better choice.

## Examples

| Example                                                       | What it shows                                                          |
| ------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [give-yourself-a-raise](examples/give-yourself-a-raise)       | Change a salary, delete the evidence, and get caught                   |
| [next-drizzle-better-auth](examples/next-drizzle-better-auth) | A Next.js app with Drizzle, Better Auth, the feed and the log explorer |
| [drizzle-invoices](examples/drizzle-invoices)                 | Changes recorded with Drizzle on SQLite, Postgres and MySQL            |
| [hono-prisma](examples/hono-prisma)                           | A Hono API with Prisma                                                 |
| [express-kysely](examples/express-kysely)                     | An Express API with Kysely                                             |
| [better-auth-feed](examples/better-auth-feed)                 | Better Auth events and an organization's feed                          |
| [delivery-webhook](examples/delivery-webhook)                 | Events sent to a webhook                                               |
| [queue-memory](examples/queue-memory)                         | The actor carried through a queue                                      |
| [queue-brokers](examples/queue-brokers)                       | The same through Kafka and RabbitMQ                                    |
| [memory-script](examples/memory-script)                       | Logging and querying in memory                                         |

## Status

Opentrail is new, and its version is below 1.0, so a minor release can change the API. The [changelog](packages/opentrail/CHANGELOG.md) says what changed and what to do. Every pull request runs the tests on Postgres, MySQL, SQLite and SQL Server.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up the repository and run the tests. Questions and ideas go in [issues](https://github.com/opentrailjs/opentrail/issues).

To report a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
