// The person who starts some work stays on it through real Kafka and RabbitMQ.
// An API call queues a payment job on each broker; the workers log who asked for it,
// with the API call's trace id.
//   docker compose up -d kafka rabbitmq
//   pnpm --filter @opentrail/example-queue-brokers start
// KAFKA_BROKERS and AMQP_URL default to the brokers in docker-compose.yml.
import { randomUUID } from "node:crypto";
import amqp from "amqplib";
import { Kafka, logLevel } from "kafkajs";
import { defineActions, memoryAdapter, opentrail, requestContext } from "opentrail";
import { kafkaProducer, kafkaSource } from "opentrail/kafka";
import { rabbitPublisher, rabbitSource } from "opentrail/rabbitmq";

const audit = opentrail({
  database: memoryAdapter(),
  actions: defineActions({
    "invoice.payment_requested": { target: "invoice" },
    "invoice.paid": { target: "invoice" },
  }),
  // In a real app, leave this out and set OPENTRAIL_SECRET, the same in the API and the workers.
  secret: "example-secret-0123456789abcdef0123456789",
});

const run = randomUUID().slice(0, 8);
const topic = `invoice-jobs-${run}`;
const queue = `invoice-jobs-${run}`;

// Kafka
const kafka = new Kafka({
  clientId: "opentrail-example",
  brokers: (process.env.KAFKA_BROKERS ?? "localhost:9092").split(","),
  logLevel: logLevel.NOTHING,
});
const admin = kafka.admin();
await admin.connect();
await admin.createTopics({ topics: [{ topic, numPartitions: 1 }], waitForLeaders: true });
const producer = kafkaProducer(audit, kafka.producer());
await producer.connect();
const consumer = kafka.consumer({ groupId: `billing-${run}` });
await consumer.connect();
await consumer.subscribe({ topic, fromBeginning: true });

// RabbitMQ
const connection = await amqp.connect(process.env.AMQP_URL ?? "amqp://localhost");
const channel = await connection.createChannel();
await channel.assertQueue(queue, { autoDelete: true });
const publisher = rabbitPublisher(audit, channel);

// The workers: each logs the payment with the context its message carries.
const pay = (invoiceId: string) => audit.log({ action: "invoice.paid", target: { type: "invoice", id: invoiceId } });
await consumer.run({ eachMessage: kafkaSource(audit, ({ message }) => pay(String(message.value))) });
await channel.consume(
  queue,
  rabbitSource(audit, (msg) => pay(msg.content.toString()), { channel }),
);

// The API: Abebe asks to pay two invoices, one through each broker.
const request = new Request("https://app.example/api/invoices/pay", {
  method: "POST",
  headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
});
await audit.withContext(
  { ...requestContext(request), actor: { type: "user", id: "user_1", name: "Abebe" }, organizationId: "org_1" },
  async () => {
    for (const id of ["inv_kafka", "inv_rabbit"]) {
      await audit.log({ action: "invoice.payment_requested", target: { type: "invoice", id } });
    }
    await producer.send({ topic, messages: [{ value: "inv_kafka" }] });
    await publisher.sendToQueue(queue, Buffer.from("inv_rabbit"));
  },
);

const deadline = Date.now() + 30_000;
let paid = 0;
while (paid < 2 && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 100));
  paid = (await audit.query({ action: "invoice.paid" })).events.length;
}

const { events } = await audit.query();
for (const e of [...events].reverse()) {
  console.log(
    `${e.action.padEnd(26)} ${e.target?.id.padEnd(11)} actor=${e.actor.name ?? e.actor.id} trace=${e.context?.traceId?.slice(0, 8)} source=${e.context?.source ?? "api"} header=${e.context?.contextHeader ?? "-"}`,
  );
}

await consumer.disconnect();
await producer.disconnect();
await admin.deleteTopics({ topics: [topic] }).catch(() => {});
await admin.disconnect();
await connection.close();

const done = events.filter((e) => e.action === "invoice.paid");
const ok =
  done.length === 2 &&
  done.every(
    (e) =>
      e.actor.id === "user_1" &&
      e.organizationId === "org_1" &&
      e.context?.traceId === "4bf92f3577b34da6a3ce929d0e0e4736" &&
      e.context?.contextHeader === "verified",
  ) &&
  done.some((e) => e.context?.source === `kafka:${topic}`) &&
  done.some((e) => e.context?.source === `rabbitmq:${queue}`);
if (!ok) throw new Error("Example check failed.");
console.log("OK: both workers logged Abebe with the API call's trace.");
