// The person who starts some work stays on it through a queue.
// An API call queues a job with a signed context header; the worker restores it,
// so its events get the same actor, organization and trace id. A job with a
// forged header is recorded as the system actor instead.
// Run with `pnpm --filter @opentrail/example-queue-memory start` (Node 22.18+ runs TypeScript directly).
import { defineActions, memoryAdapter, opentrail, requestContext } from "opentrail";

const audit = opentrail({
  database: memoryAdapter(),
  actions: defineActions({
    "invoice.payment_requested": { target: "invoice" },
    "invoice.paid": { target: "invoice" },
  }),
  // In a real app, leave this out and set OPENTRAIL_SECRET, the same in the API and the worker.
  secret: "example-secret-0123456789abcdef0123456789",
  logger: { warn: () => {} },
});

// A tiny in-memory queue. Kafka and RabbitMQ messages have headers in the same way.
interface Job {
  headers: Record<string, string>;
  body: { invoiceId: string };
}
const queue: Job[] = [];

// The API: someone asks to pay an invoice.
const request = new Request("https://app.example/api/invoices/inv_1/pay", {
  method: "POST",
  headers: { "x-forwarded-for": "203.0.113.7", traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
});
await audit.withContext(
  {
    ...requestContext(request),
    actor: { type: "user", id: "user_1", name: "Abebe" },
    organizationId: "org_1",
    source: "api",
  },
  async () => {
    const invoice = { type: "invoice", id: "inv_1", name: "INV-001" };
    await audit.log({ action: "invoice.payment_requested", target: invoice });
    queue.push({ headers: await audit.contextHeaders(), body: { invoiceId: invoice.id } });
  },
);

// Someone who can write to the queue tries to pass a job off as an admin's.
const real = queue[0]?.headers["opentrail-context"] ?? "";
const [version, , signature] = real.split(".");
const claim = btoa(JSON.stringify({ iat: Math.floor(Date.now() / 1000), a: { type: "user", id: "admin" } }));
queue.push({ headers: { "opentrail-context": `${version}.${claim}.${signature}` }, body: { invoiceId: "inv_2" } });

// The worker: each job runs with the context its header carries.
for (const job of queue) {
  await audit.withHeaders(
    job.headers,
    () => audit.log({ action: "invoice.paid", target: { type: "invoice", id: job.body.invoiceId } }),
    { source: "queue:payments" },
  );
}

const { events } = await audit.query();
for (const e of [...events].reverse()) {
  console.log(
    `${e.action.padEnd(26)} actor=${(e.actor.name ?? e.actor.id).padEnd(7)} trace=${e.context?.traceId?.slice(0, 8)} source=${e.context?.source} header=${e.context?.contextHeader ?? "-"}`,
  );
}

const [forged, paid, requested] = events;
const ok =
  events.length === 3 &&
  requested?.context?.traceId === "4bf92f3577b34da6a3ce929d0e0e4736" &&
  paid?.actor.id === "user_1" &&
  paid.organizationId === "org_1" &&
  paid.context?.traceId === requested.context.traceId &&
  paid.context?.contextHeader === "verified" &&
  forged?.actor.id === "system" &&
  forged.context?.contextHeader === "invalid";
if (!ok) throw new Error("Example check failed.");
console.log("OK: the worker's event has Abebe and the API call's trace; the forged job was not trusted.");
