# opentrail

Open-source audit logs for TypeScript apps. Runs inside your app, stores in your own database.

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
```

| Import                  | What it gives you                                                        |
| ----------------------- | ------------------------------------------------------------------------ |
| `opentrail`             | `opentrail()`, `log`, `query`, redaction, context, plugins, feed handler |
| `opentrail/drizzle`     | `drizzleAdapter` and `withAudit` for Postgres, MySQL and SQLite          |
| `opentrail/prisma`      | `prismaAdapter` and `opentrailExtension` for Prisma 7                    |
| `opentrail/better-auth` | `opentrailAudit`, `betterAuthContext` and `ownActivity`                  |
| `opentrail/next`        | `withOpentrail` for route handlers                                       |
| `opentrail/hono`        | `opentrailHono` middleware                                               |
| `opentrail/kafka`       | `kafkaSource`, `kafkaProducer` and `kafkaSink` for KafkaJS and Confluent |
| `opentrail/rabbitmq`    | `rabbitSource` and `rabbitPublisher` for amqplib                         |
| `opentrail/webhook`     | `webhookSink` and `verifyWebhook`                                        |
| `opentrail/react`       | `ActivityFeed`, `useActivity` and the client                             |
| `opentrail/test-utils`  | The shared test suite every adapter passes                               |

`drizzle-orm`, `@prisma/client`, `better-auth` and `react` are optional peer dependencies: install the ones you use. `npx opentrail generate` writes the audit table for your schema.

See [the repository](https://github.com/opentrailjs/opentrail) for the full guide.

## License

MIT
