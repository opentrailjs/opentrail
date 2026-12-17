# Opentrail

**Open-source audit logs for TypeScript apps. Runs inside your app, stores in your own database.**

Opentrail answers one question well: _who changed what, when, and from where._ Add it in an afternoon and get a typed audit log, a "recent activity" feed and record history, with passwords and tokens hidden by default.

> **Status:** the first release, 0.1.0, is coming soon. It is not on npm yet.

## Quick start

About five minutes. You need Node 22 or later.

**1. Install.**

```sh
npm i opentrail
```

**2. Log and query, in memory.** Save this as `audit-demo.mjs` and run `node audit-demo.mjs`:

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

**3. Add the table to your database.** With Drizzle and Postgres:

```sh
npx opentrail generate --adapter drizzle --provider pg
```

It writes the table to `./audit-schema.ts`. Add it to your Drizzle schema and create a migration as usual. Use `--provider mysql` or `sqlite` for those databases, `--adapter prisma` for a Prisma model, or `--adapter kysely` for plain SQL.

**4. Swap in the real adapter.** Everything else stays the same:

```ts
import { drizzleAdapter } from "opentrail/drizzle";

export const audit = opentrail({
  database: drizzleAdapter(db), // was memoryAdapter()
  actions,
});
```

With Prisma use `prismaAdapter(prisma)` from `opentrail/prisma`, and with Kysely `kyselyAdapter(db)` from `opentrail/kysely`.

## Features

- **In your database.** Postgres, MySQL and SQLite through Drizzle, Prisma or Kysely, and SQL Server through Kysely. No separate service, no per-event bill, nothing sent anywhere unless you add a sink.
- **Typed.** Declared actions autocomplete, and an action logged with the wrong target fails to compile.
- **Safe by default.** Keys like `password`, `token`, `secret`, `apiKey`, `privateKey`, `authorization`, `cookie`, `otp` and `cardNumber` become `"[REDACTED]"` at any depth, in any spelling. Redaction always runs, after every plugin.
- **Request context for free.** Set the actor, IP and request id once per request; every `log()` inside picks them up.
- **Append-only.** Events are never updated. They are only deleted by `prune()` under your retention policy, which logs what it removed, never removes an event a sink hasn't sent yet and, with checkpoints on, leaves a signed record. `opentrail guard` writes database triggers that refuse every other edit, on Postgres, MySQL, SQLite and SQL Server.
- **Pluggable.** Plugins can change, enrich or drop events before they are written, and react after. `definePlugin` types them.
- **Follows the work.** An encrypted header carries the actor and trace id through Kafka, RabbitMQ or any queue, so a worker's events show who started the work.
- **For security teams.** Sinks for Datadog, Splunk, S3, webhooks, Kafka and RabbitMQ, in OCSF or CloudEvents; signed checkpoints and `opentrail verify`; retention, export and legal holds; per-person erasure; and a log explorer your customers can search.

### One package

Everything ships in `opentrail`. Import what you use; the ORMs, Better Auth, React and the framework libraries are optional peer dependencies, and the queue helpers work with the Kafka or RabbitMQ client you already have.

| Import                         | What it gives you                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opentrail`                    | `opentrail()`, `defineActions`, `log`, `logMany`, `query` with cursor paging, `get`, redaction, context, plugins, the memory adapter, `createAdapter`, the feed handler, delivery, checkpoints, retention, export and erasure                           |
| `opentrail/drizzle`            | `drizzleAdapter(db)` for Postgres, MySQL and SQLite, and `withAudit(db, audit, { tables })`, which records inserts, updates and deletes with their before and after values                                                                              |
| `opentrail/prisma`             | `prismaAdapter(prisma)` for Prisma 7 on Postgres, MySQL and SQLite, and `opentrailExtension(audit, { models })`, a client extension that records the same changes                                                                                       |
| `opentrail/kysely`             | `kyselyAdapter(db)` for Kysely on Postgres, MySQL, SQLite and SQL Server, with no ORM, and `opentrail migrate` to create the tables                                                                                                                     |
| `opentrail/better-auth`        | `opentrailAudit({ audit })` for sign-ins, password changes and team changes, and with `feed` the feed at `/api/auth/audit`; `betterAuthContext(auth)`, `ownActivity(auth)` for a personal feed and `accessByRole(auth, { roles })` by organization role |
| `opentrail/better-auth/client` | `opentrailAuditClient()`, so `authClient.audit.feed()` reads the feed Better Auth serves                                                                                                                                                                |
| `opentrail/next`               | `withOpentrail` for route handlers                                                                                                                                                                                                                      |
| `opentrail/hono`               | `opentrailHono` middleware                                                                                                                                                                                                                              |
| `opentrail/express`            | `opentrailExpress` middleware                                                                                                                                                                                                                           |
| `opentrail/fastify`            | the `opentrailFastify` plugin                                                                                                                                                                                                                           |
| `opentrail/nestjs`             | `OpentrailInterceptor`, which runs after guards                                                                                                                                                                                                         |
| `opentrail/trpc`               | `opentrailTrpc` middleware for procedures                                                                                                                                                                                                               |
| `opentrail/kafka`              | `kafkaSource` and `kafkaProducer`, which carry the actor and trace through Kafka with KafkaJS or Confluent's client, and `kafkaSink`                                                                                                                    |
| `opentrail/rabbitmq`           | `rabbitSource` and `rabbitPublisher`, which do the same for RabbitMQ with amqplib, ack or nack each message, and `rabbitSink`                                                                                                                           |
| `opentrail/webhook`            | `webhookSink`, which sends every event to a URL after it commits, signed the Standard Webhooks way, with retries, and `verifyWebhook` for the receiver                                                                                                  |
| `opentrail/formats`            | `ocsf()` and `cloudEvents()`, which write events in OCSF 1.6.0 or CloudEvents 1.0 for any sink                                                                                                                                                          |
| `opentrail/datadog`            | `datadogSink`, which sends events to Datadog's log intake                                                                                                                                                                                               |
| `opentrail/splunk`             | `splunkSink`, which sends events to Splunk's HTTP Event Collector with CIM field names and optional indexer acknowledgment                                                                                                                              |
| `opentrail/s3`                 | `s3Sink`, which archives events to S3, R2 or MinIO with optional Object Lock, and `archiveCheckpoints`                                                                                                                                                  |
| `opentrail/metrics`            | `deliveryMetrics`, which exports each sink's lag, waiting events and failed tries as OpenTelemetry metrics from your own meter                                                                                                                          |
| `opentrail/agent`              | `opentrailMcp`, `opentrailTools` and `auditTool`, which log each tool call an AI agent makes, as the agent acting for the user                                                                                                                          |
| `opentrail/client`             | `createOpentrailClient`, a client for the feed endpoint typed from your server, with client plugins and their error codes, as Better Auth's. No React                                                                                                   |
| `opentrail/react`              | `ActivityFeed`, `ActivityItem`, `ChangeList` and the headless `useActivity` hook, plus a shadcn/ui version to copy into your app, and the client                                                                                                        |
| `opentrail/explorer`           | `LogExplorer` and the headless `useLogExplorer` hook: search, filter, open and download events, plus a shadcn/ui version                                                                                                                                |
| `opentrail/test-utils`         | `runAdapterTests()`, the shared suite every adapter must pass                                                                                                                                                                                           |

The package also ships the `opentrail` CLI: `npx opentrail generate` writes the audit table for your schema, and with Kysely `npx opentrail migrate` creates it. `guard`, `checkpoint`, `verify`, `prune`, `export`, `health` and `erase` cover the append-only guard, signed checkpoints, retention, export, delivery health and erasure; see [the CLI page](https://opentrailjs.github.io/opentrail/docs/cli).

### Drizzle

```ts
import { drizzleAdapter, withAudit } from "opentrail/drizzle";

export const audit = opentrail({ database: drizzleAdapter(db), actions });
export const auditedDb = withAudit(db, audit, { tables: { invoices: { ignore: ["updatedAt"] } } });

await auditedDb.update(invoices).set({ amount: 120 }).where(eq(invoices.id, "inv_1"));
// → invoice.updated with changes { amount: { before: 100, after: 120 } }
```

`npx opentrail generate --adapter drizzle --provider pg` adds the table. See [the Drizzle page](https://opentrailjs.github.io/opentrail/docs/drizzle) for transactions, what is and isn't recorded, and driver notes.

### Prisma

```ts
import { opentrailExtension, prismaAdapter } from "opentrail/prisma";

export const audit = opentrail({ database: prismaAdapter(prisma), actions });
export const db = prisma.$extends(opentrailExtension(audit, { models: { Invoice: { ignore: ["updatedAt"] } } }));

await db.invoice.update({ where: { id: "inv_1" }, data: { amount: 120 } });
// → invoice.updated with changes { amount: { before: 100, after: 120 } }
```

`npx opentrail generate --adapter prisma --provider pg` writes the model. See [the Prisma page](https://opentrailjs.github.io/opentrail/docs/prisma) for transactions and what is and isn't recorded.

### Better Auth

```ts
import { authActions, opentrailAudit } from "opentrail/better-auth";

export const audit = opentrail({
  database: drizzleAdapter(db),
  actions: defineActions({ ...authActions, ...appActions }),
});
export const auth = betterAuth({ plugins: [organization(), opentrailAudit({ audit })] });
```

Passwords and tokens are never recorded, and a failed sign-in keeps the email only when it belongs to an account (`logUnknownEmails: true` keeps the rest). See [the Better Auth page](https://opentrailjs.github.io/opentrail/docs/better-auth).

### The activity feed

Mount the handler once. It refuses every request until you say who may read what:

```ts
// app/api/audit/[...path]/route.ts
export const { GET, POST, PATCH, PUT, DELETE, OPTIONS } = toNextJsHandler(audit); // opentrail/next

// lib/audit.ts
opentrail({
  // ...
  authorize: async (request) => {
    const session = await auth.api.getSession({ headers: request.headers });
    const organizationId = session?.session.activeOrganizationId;
    return organizationId ? { organizationId } : false; // forces every read into that organization
  },
});
```

Return `{ actorId: session.user.id }` instead to show each person only their own activity, with `includeOnBehalfOf: true` to add what an agent or an admin impersonating them did for them, or use `ownActivity(auth)` from `opentrail/better-auth`, which does both. See [the feed page](https://opentrailjs.github.io/opentrail/docs/feed).

With Better Auth, it can serve the feed for you instead, at `/api/auth/audit`, with the session it has: `opentrailAudit({ audit, feed: { access: "organization" } })`, and no route or `authorize` of your own. See [Better Auth](https://opentrailjs.github.io/opentrail/docs/better-auth#the-feed-served-by-better-auth).

Then render it:

```tsx
const opentrailClient = createOpentrailClient<typeof audit>({ baseURL: "/api/audit" });

<ActivityFeed client={opentrailClient} target={{ type: "invoice", id }} /> // "Abebe changed price from 100 to 120"
<ActivityFeed client={opentrailClient} organizationId={org.id} limit={20} />
```

See [the React page](https://opentrailjs.github.io/opentrail/docs/react) for the hook, custom wording and the shadcn/ui component.

### Request context

```ts
// Hono
import { opentrailHono } from "opentrail/hono";
app.use(opentrailHono(audit, { getActor: (c) => ({ type: "user", id: c.get("userId") }) }));

// Express (also opentrail/fastify, opentrail/nestjs and opentrail/trpc)
import { opentrailExpress } from "opentrail/express";
app.use(opentrailExpress(audit, { getActor: (req) => req.user && { type: "user", id: req.user.id } }));

// Next.js route handler
import { withOpentrail } from "opentrail/next";
export const POST = withOpentrail(
  audit,
  async (req) => {
    /* audit.log(...) */
  },
  { getActor },
);

// Anywhere else: jobs, server actions, scripts
await audit.withContext({ actor: { type: "system", id: "billing-job" } }, () => runJob());

// AI agents: every MCP tool call runs as the agent, for the signed-in user, and is logged
import { opentrailMcp } from "opentrail/agent";
opentrailMcp(audit, mcpServer, { agent: { id: "billing-mcp", name: "Billing assistant" } });

// Through a queue: the worker's events keep the person who started the work
const producer = kafkaProducer(audit, kafka.producer()); // adds a header encrypted with OPENTRAIL_SECRET
await consumer.run({ eachMessage: kafkaSource(audit, ({ message }) => payInvoice(message)) });
```

Context uses AsyncLocalStorage, which works in Node, Bun, Deno, Next.js and Cloudflare Workers (with the `nodejs_als` or `nodejs_compat` flag).

### Errors

A failed write logs a warning and the request goes on. Pass `onError: "throw"`, or write inside your transaction with `audit.log(event, { tx })`, and a failed write fails the operation instead. Teams that need a complete log for compliance should use `tx`. An invalid event or a missing option always throws, because it is a bug to fix.

### Writing an adapter

An adapter only stores and reads events. `createAdapter` handles table names, JSON and dates for databases without those types, and cursor paging, so an adapter is about three functions. Prove it with the shared suite:

```ts
import { runAdapterTests } from "opentrail/test-utils";
runAdapterTests(() => myAdapter(db), {
  reset: () => db.exec("delete from audit_event"),
  plugin: () => myAdapter(db, { tableName: "at_event" }),
  transaction: (fn) => db.transaction(fn),
});
```

It covers same-millisecond ids, concurrent writes, transactions and plugin tables too. See [Adapters](apps/docs/content/docs/adapters.mdx).

## Docs

The docs live in [apps/docs](apps/docs/content/docs) and will be published at [opentrailjs.github.io/opentrail](https://opentrailjs.github.io/opentrail/docs). Good places to start:

- [Introduction](https://opentrailjs.github.io/opentrail/docs) and [Installation](https://opentrailjs.github.io/opentrail/docs/installation)
- [Concepts](https://opentrailjs.github.io/opentrail/docs/concepts): the event, actions, context, redaction and querying
- [Drizzle](https://opentrailjs.github.io/opentrail/docs/drizzle), [Prisma](https://opentrailjs.github.io/opentrail/docs/prisma), [Kysely](https://opentrailjs.github.io/opentrail/docs/kysely) and [Better Auth](https://opentrailjs.github.io/opentrail/docs/better-auth)
- [Frameworks](https://opentrailjs.github.io/opentrail/docs/frameworks), [Queues](https://opentrailjs.github.io/opentrail/docs/queues) and [Sinks and delivery](https://opentrailjs.github.io/opentrail/docs/delivery)
- [Tamper-evident log](https://opentrailjs.github.io/opentrail/docs/tamper-evident), [Retention](https://opentrailjs.github.io/opentrail/docs/retention) and [Personal data](https://opentrailjs.github.io/opentrail/docs/personal-data)
- [Security](https://opentrailjs.github.io/opentrail/docs/security) and [Compliance](https://opentrailjs.github.io/opentrail/docs/compliance)
- [Roadmap](https://opentrailjs.github.io/opentrail/docs/roadmap)

A full Next.js app is in [examples/next-drizzle-better-auth](examples/next-drizzle-better-auth).

## Development

```sh
pnpm install
pnpm build        # tsdown, ESM + CJS with types
pnpm test         # Vitest
pnpm typecheck
pnpm lint         # Biome
pnpm example      # log and query in memory
pnpm --filter @opentrail/example-drizzle-invoices example   # Drizzle with SQLite
pnpm --filter @opentrail/example-better-auth-feed example   # Better Auth and the feed
pnpm --filter @opentrail/example-hono-prisma example        # Hono with Prisma
pnpm --filter @opentrail/docs dev                           # the docs site on localhost:3000
```

The Next.js example has its own [README](examples/next-drizzle-better-auth/README.md), with browser tests run by Playwright.

The Drizzle, Prisma and Kysely tests run on SQLite and PGlite with no setup. For Postgres, MySQL and SQL Server too:

```sh
docker compose up -d
export OPENTRAIL_PG_URL=postgres://postgres:opentrail@localhost:5432/opentrail
export OPENTRAIL_MYSQL_URL=mysql://root:opentrail@localhost:3306/opentrail
export OPENTRAIL_MSSQL_URL=mssql://sa:Opentrail-Test-1@localhost:1433/opentrail
pnpm test
```

The repo is a pnpm + Turborepo monorepo. Releases use Changesets: the Release workflow runs only when started by hand, opens a "Version packages" pull request, and publishes to npm when run again after that is merged. Only the `opentrail` package is published; the docs and examples are private workspace packages.

Security issues: see [SECURITY.md](SECURITY.md).

## License

MIT
