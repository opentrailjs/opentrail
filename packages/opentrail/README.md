# Opentrail

**Audit logs for TypeScript apps, in your own database.** Who changed what, when, and from where.

[![npm](https://img.shields.io/npm/v/opentrail?color=blue)](https://www.npmjs.com/package/opentrail)
[![CI](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml/badge.svg)](https://github.com/opentrailjs/opentrail/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/opentrailjs/opentrail/blob/main/LICENSE)

[Documentation](https://opentrail.dev/docs) · [Installation](https://opentrail.dev/docs/installation) · [GitHub](https://github.com/opentrailjs/opentrail) · [Examples](https://github.com/opentrailjs/opentrail/tree/main/examples)

![Opentrail's activity feed: Abebe changed amount on INV-001 from 100 to 120](https://opentrail.dev/og.png)

Opentrail is a library, not a service. It runs inside your app and writes to the database you already have: Postgres, MySQL, SQLite or SQL Server, with Drizzle, Prisma or Kysely.

- Records inserts, updates and deletes with the values before and after, with Drizzle and Prisma
- Records sign-ins, password changes, members and roles, with Better Auth
- Keeps passwords, tokens and card numbers out of the log
- Shows your users a feed and a searchable log, with React
- Proves that nobody edited the log, removes old events, and erases one person when they ask
- Sends events to Datadog, Splunk, S3, Kafka, RabbitMQ or a webhook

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

```ts
// lib/audit.ts
import { opentrail } from "opentrail";
import { drizzleAdapter } from "opentrail/drizzle"; // or opentrail/prisma, opentrail/kysely
import { db } from "./db";

export const audit = opentrail({ database: drizzleAdapter(db) });
```

Create the table, then migrate as usual:

```sh
npx opentrail generate
```

The [installation guide](https://opentrail.dev/docs/installation) goes on from here, step by step, for each ORM, framework and auth library.

## One package

Everything is in `opentrail`. Import what you use, such as `opentrail/better-auth`, `opentrail/next` or `opentrail/react`, and the rest stays out of your bundle. The [introduction](https://opentrail.dev/docs#one-package) lists every import. The ORMs, Better Auth, React and the frameworks are optional peer dependencies: you install only the ones you use.

To report a security problem, see the [security policy](https://github.com/opentrailjs/opentrail/security/policy).

## License

MIT
