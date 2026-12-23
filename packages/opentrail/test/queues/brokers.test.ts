// Round trips through real brokers. Start them with `docker compose up -d kafka rabbitmq`, then:
//   OPENTRAIL_KAFKA_BROKERS=localhost:9092 OPENTRAIL_AMQP_URL=amqp://localhost pnpm test
// Without the variables these tests are skipped; CI runs them in the queue job.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { cloudEvents } from "../../src/formats";
import { EVENT_ID_HEADER, kafkaProducer, kafkaSink, kafkaSource } from "../../src/kafka";
import { opentrail } from "../../src/opentrail";
import { CONTEXT_HEADER } from "../../src/propagation";
import { rabbitPublisher, rabbitSink, rabbitSource } from "../../src/rabbitmq";

const KAFKA_BROKERS = process.env.OPENTRAIL_KAFKA_BROKERS?.split(",").filter(Boolean);
const AMQP_URL = process.env.OPENTRAIL_AMQP_URL;

const SECRET = "test-secret-that-is-at-least-32-characters";
const abebe = { type: "user" as const, id: "user_1", name: "Abebe" };
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

function setup() {
  return opentrail({
    database: memoryAdapter(),
    secret: SECRET,
    logger: { warn: () => {} },
  });
}
type Audit = ReturnType<typeof setup>;

const inApi = <T>(audit: Audit, fn: () => T) =>
  audit.withContext({ actor: abebe, organizationId: "org_1", requestId: "req_1", traceId: TRACE, source: "api" }, fn);

/** A context header whose payload was changed after signing. */
function forged(real: string): string {
  const [version, , signature] = real.split(".");
  const claim = btoa(JSON.stringify({ iat: Math.floor(Date.now() / 1000), a: { type: "user", id: "admin" } }));
  return `${version}.${claim}.${signature}`;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** Checks the three events a scenario writes: a verified job, a forged one and one with no header. */
async function expectEvents(audit: Audit, source: string) {
  await waitFor(async () => (await audit.query()).events.length === 3, "three events");
  const byInvoice = new Map((await audit.query()).events.map((e) => [e.target?.id, e]));
  const verified = byInvoice.get("inv_1");
  expect(verified?.actor).toEqual(abebe);
  expect(verified?.organizationId).toBe("org_1");
  expect(verified?.context).toMatchObject({ traceId: TRACE, requestId: "req_1", source, contextHeader: "verified" });
  const fake = byInvoice.get("inv_2");
  expect(fake?.actor).toEqual({ type: "system", id: "system" });
  expect(fake?.context?.contextHeader).toBe("invalid");
  const none = byInvoice.get("inv_3");
  expect(none?.actor.id).toBe("system");
  expect(none?.context?.contextHeader).toBeUndefined();
  expect(none?.context?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(none?.context?.traceId).not.toBe(TRACE);
}

const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

describe.skipIf(!KAFKA_BROKERS)("Kafka", () => {
  const brokers = KAFKA_BROKERS ?? [];

  it("KafkaJS: the worker logs the API's actor and trace", async () => {
    const { Kafka, logLevel } = await import("kafkajs");
    const kafka = new Kafka({ clientId: "opentrail-test", brokers, logLevel: logLevel.NOTHING });
    const topic = `opentrail-kafkajs-${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    cleanups.push(() => admin.disconnect());
    await admin.createTopics({ topics: [{ topic, numPartitions: 1 }], waitForLeaders: true });

    const audit = setup();
    const raw = kafka.producer();
    await raw.connect();
    cleanups.push(() => raw.disconnect());
    const producer = kafkaProducer(audit, raw);

    let real = "";
    await inApi(audit, async () => {
      await producer.send({ topic, messages: [{ value: JSON.stringify({ invoiceId: "inv_1" }) }] });
      real = (await audit.contextHeaders())[CONTEXT_HEADER];
    });
    await raw.send({
      topic,
      messages: [
        { value: JSON.stringify({ invoiceId: "inv_2" }), headers: { [CONTEXT_HEADER]: forged(real) } },
        { value: JSON.stringify({ invoiceId: "inv_3" }) },
      ],
    });

    const consumer = kafka.consumer({ groupId: `opentrail-${randomUUID()}` });
    await consumer.connect();
    cleanups.push(() => consumer.disconnect());
    await consumer.subscribe({ topic, fromBeginning: true });
    await consumer.run({
      // The payload type comes from KafkaJS: no annotation needed.
      eachMessage: kafkaSource(audit, async ({ message }) => {
        const { invoiceId } = JSON.parse(String(message.value)) as { invoiceId: string };
        await audit.log({ action: "invoice.paid", target: { type: "invoice", id: invoiceId } });
      }),
    });

    await expectEvents(audit, `kafka:${topic}`);
  });

  it("Confluent's client: the worker logs the API's actor and trace", async () => {
    const { KafkaJS } = await import("@confluentinc/kafka-javascript");
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers, logLevel: KafkaJS.logLevel.NOTHING } });
    const topic = `opentrail-confluent-${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    cleanups.push(() => admin.disconnect());
    await admin.createTopics({ topics: [{ topic, numPartitions: 1 }] });

    const audit = setup();
    const raw = kafka.producer();
    await raw.connect();
    cleanups.push(() => raw.disconnect());
    const producer = kafkaProducer(audit, raw);

    let real = "";
    await inApi(audit, async () => {
      await producer.send({ topic, messages: [{ value: JSON.stringify({ invoiceId: "inv_1" }) }] });
      real = (await audit.contextHeaders())[CONTEXT_HEADER];
    });
    await raw.send({
      topic,
      messages: [
        { value: JSON.stringify({ invoiceId: "inv_2" }), headers: { [CONTEXT_HEADER]: forged(real) } },
        { value: JSON.stringify({ invoiceId: "inv_3" }) },
      ],
    });

    const consumer = kafka.consumer({ kafkaJS: { groupId: `opentrail-${randomUUID()}`, fromBeginning: true } });
    await consumer.connect();
    cleanups.push(() => consumer.disconnect());
    await consumer.subscribe({ topic });
    await consumer.run({
      eachMessage: kafkaSource(audit, async ({ message }) => {
        const { invoiceId } = JSON.parse(String(message.value)) as { invoiceId: string };
        await audit.log({ action: "invoice.paid", target: { type: "invoice", id: invoiceId } });
      }),
    });

    await expectEvents(audit, `kafka:${topic}`);
  });

  /** Logs three events, delivers them with kafkaSink, and reads them back from the topic. */
  async function sinkRoundTrip(
    producer: Parameters<typeof kafkaSink>[0]["producer"],
    topic: string,
    consume: (onMessage: (value: string, id: string | undefined) => void) => Promise<void>,
  ) {
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [kafkaSink({ producer, topic, batchSize: 2 })],
      logger: { warn: () => {} },
    });
    for (const id of ["inv_1", "inv_2", "inv_3"]) {
      await audit.log({ action: "invoice.paid", organizationId: "org_1", target: { type: "invoice", id } });
    }
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 3, caughtUp: true });
    // A second run sends nothing more.
    expect((await audit.deliver()).sinks[0]?.sent).toBe(0);
    const seen: { value: string; id: string | undefined }[] = [];
    await consume((value, id) => seen.push({ value, id }));
    await waitFor(async () => seen.length >= 3, "three sink messages");
    const events = seen.map((m) => JSON.parse(m.value) as { id: string; target: { id: string } });
    expect(events.map((e) => e.target.id)).toEqual(["inv_1", "inv_2", "inv_3"]);
    expect(seen.map((m) => m.id)).toEqual(events.map((e) => e.id));
  }

  it("KafkaJS: kafkaSink delivers committed events to a topic", async () => {
    const { Kafka, logLevel } = await import("kafkajs");
    const kafka = new Kafka({ clientId: "opentrail-test", brokers, logLevel: logLevel.NOTHING });
    const topic = `opentrail-sink-kafkajs-${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    cleanups.push(() => admin.disconnect());
    await admin.createTopics({ topics: [{ topic, numPartitions: 1 }], waitForLeaders: true });
    const producer = kafka.producer();
    await producer.connect();
    cleanups.push(() => producer.disconnect());
    await sinkRoundTrip(producer, topic, async (onMessage) => {
      const consumer = kafka.consumer({ groupId: `opentrail-${randomUUID()}` });
      await consumer.connect();
      cleanups.push(() => consumer.disconnect());
      await consumer.subscribe({ topic, fromBeginning: true });
      await consumer.run({
        eachMessage: async ({ message }) => {
          onMessage(String(message.value), message.headers?.[EVENT_ID_HEADER]?.toString());
        },
      });
    });
  });

  it("Confluent's client: kafkaSink delivers committed events to a topic", async () => {
    const { KafkaJS } = await import("@confluentinc/kafka-javascript");
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers, logLevel: KafkaJS.logLevel.NOTHING } });
    const topic = `opentrail-sink-confluent-${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    cleanups.push(() => admin.disconnect());
    await admin.createTopics({ topics: [{ topic, numPartitions: 1 }] });
    const producer = kafka.producer();
    await producer.connect();
    cleanups.push(() => producer.disconnect());
    await sinkRoundTrip(producer, topic, async (onMessage) => {
      const consumer = kafka.consumer({ kafkaJS: { groupId: `opentrail-${randomUUID()}`, fromBeginning: true } });
      await consumer.connect();
      cleanups.push(() => consumer.disconnect());
      await consumer.subscribe({ topic });
      await consumer.run({
        eachMessage: async ({ message }) => {
          onMessage(String(message.value), message.headers?.[EVENT_ID_HEADER]?.toString());
        },
      });
    });
  });
});

describe.skipIf(!KAFKA_BROKERS)("Kafka refusals", () => {
  const brokers = KAFKA_BROKERS ?? [];

  /** One stored event bigger than the topic takes. */
  async function bigEvent() {
    const audit = setup();
    await audit.log({ action: "report.created", metadata: { body: "x".repeat(5000) } });
    return (await audit.query()).events;
  }

  it("KafkaJS: a message too large for the topic is refused for good", async () => {
    const { Kafka, logLevel } = await import("kafkajs");
    const kafka = new Kafka({ clientId: "opentrail-test", brokers, logLevel: logLevel.NOTHING });
    const topic = `opentrail-too-large-kafkajs-${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    cleanups.push(() => admin.disconnect());
    await admin.createTopics({
      topics: [{ topic, numPartitions: 1, configEntries: [{ name: "max.message.bytes", value: "1024" }] }],
      waitForLeaders: true,
    });
    const producer = kafka.producer();
    await producer.connect();
    cleanups.push(() => producer.disconnect());
    const send = kafkaSink({ producer, topic }).sink?.send(await bigEvent(), {
      attempt: 1,
      signal: new AbortController().signal,
    });
    await expect(send).rejects.toMatchObject({
      permanent: true,
      message: expect.stringContaining("MESSAGE_TOO_LARGE"),
    });
  });

  it("Confluent's client: a message too large for the topic is refused for good", async () => {
    const { KafkaJS } = await import("@confluentinc/kafka-javascript");
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers, logLevel: KafkaJS.logLevel.NOTHING } });
    const topic = `opentrail-too-large-confluent-${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    cleanups.push(() => admin.disconnect());
    await admin.createTopics({
      topics: [{ topic, numPartitions: 1, configEntries: [{ name: "max.message.bytes", value: "1024" }] }],
    });
    const producer = kafka.producer();
    await producer.connect();
    cleanups.push(() => producer.disconnect());
    const send = kafkaSink({ producer, topic }).sink?.send(await bigEvent(), {
      attempt: 1,
      signal: new AbortController().signal,
    });
    await expect(send).rejects.toMatchObject({ permanent: true });
  });
});

describe.skipIf(!AMQP_URL)("RabbitMQ", () => {
  it("amqplib: the worker logs the API's actor and trace, and failed jobs are nacked", async () => {
    const amqp = await import("amqplib");
    const connection = await amqp.connect(AMQP_URL as string);
    cleanups.push(() => connection.close());
    const channel = await connection.createChannel();
    const queue = `opentrail-${randomUUID()}`;
    const deadLetters = `${queue}-dead`;
    await channel.assertQueue(deadLetters, { autoDelete: true });
    await channel.assertQueue(queue, {
      autoDelete: true,
      arguments: { "x-dead-letter-exchange": "", "x-dead-letter-routing-key": deadLetters },
    });

    const audit = setup();
    const publisher = rabbitPublisher(audit, channel);
    let real = "";
    await inApi(audit, async () => {
      await publisher.sendToQueue(queue, Buffer.from(JSON.stringify({ invoiceId: "inv_1" })), { persistent: true });
      real = (await audit.contextHeaders())[CONTEXT_HEADER];
    });
    channel.sendToQueue(queue, Buffer.from(JSON.stringify({ invoiceId: "inv_2" })), {
      headers: { [CONTEXT_HEADER]: forged(real) },
    });
    channel.sendToQueue(queue, Buffer.from(JSON.stringify({ invoiceId: "inv_3" })));
    channel.sendToQueue(queue, Buffer.from(JSON.stringify({ invoiceId: "fail" })));

    await channel.consume(
      queue,
      // The message type comes from amqplib: no annotation needed.
      rabbitSource(
        audit,
        async (msg) => {
          const { invoiceId } = JSON.parse(msg.content.toString()) as { invoiceId: string };
          if (invoiceId === "fail") throw new Error("payment provider down");
          await audit.log({ action: "invoice.paid", target: { type: "invoice", id: invoiceId } });
        },
        { channel },
      ),
    );

    await expectEvents(audit, `rabbitmq:${queue}`);
    // The failed job was nacked without requeue, so the broker moved it to the dead-letter queue.
    const dead: Buffer[] = [];
    await waitFor(async () => {
      const got = await channel.get(deadLetters, { noAck: true });
      if (got) dead.push(got.content);
      return dead.length > 0;
    }, "the failed job in the dead-letter queue");
    expect(JSON.parse(String(dead[0]))).toEqual({ invoiceId: "fail" });
    // Everything else was acked.
    await waitFor(async () => (await channel.checkQueue(queue)).messageCount === 0, "an empty queue");
  });

  it("amqplib confirm channel: the publisher passes the confirm callback through", async () => {
    const amqp = await import("amqplib");
    const connection = await amqp.connect(AMQP_URL as string);
    cleanups.push(() => connection.close());
    const channel = await connection.createConfirmChannel();
    const queue = `opentrail-${randomUUID()}`;
    await channel.assertQueue(queue, { autoDelete: true });
    const audit = setup();
    const confirmed = new Promise<unknown>((resolve) => {
      void inApi(audit, () =>
        rabbitPublisher(audit, channel).sendToQueue(queue, Buffer.from("{}"), {}, (err) => resolve(err)),
      );
    });
    expect(await confirmed).toBeFalsy();
    const got = await channel.get(queue, { noAck: true });
    expect(got && typeof got.properties.headers?.[CONTEXT_HEADER]).toBe("string");
  });

  it("amqplib: rabbitSink fails the batch when the default exchange has no such queue", async () => {
    const amqp = await import("amqplib");
    const connection = await amqp.connect(AMQP_URL as string);
    cleanups.push(() => connection.close());
    const channel = await connection.createConfirmChannel();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange: "", routingKey: `opentrail-missing-${randomUUID()}` })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    const report = (await audit.deliver()).sinks[0];
    expect(String(report?.error)).toContain("no queue");
    expect(report?.sent).toBe(0);
  });

  it("amqplib: rabbitSink delivers committed events through a topic exchange, confirmed by the broker", async () => {
    const amqp = await import("amqplib");
    const connection = await amqp.connect(AMQP_URL as string);
    cleanups.push(() => connection.close());
    const channel = await connection.createConfirmChannel();
    const exchange = `opentrail-audit-${randomUUID()}`;
    await channel.assertExchange(exchange, "topic", { durable: false, autoDelete: true });
    const invoices = (await channel.assertQueue("", { exclusive: true })).queue;
    await channel.bindQueue(invoices, exchange, "invoice.*");

    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange, batchSize: 2, format: cloudEvents() })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created", organizationId: "org_1", target: { type: "invoice", id: "inv_1" } });
    await audit.log({ action: "user.signed_in" });
    await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1" } });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ id: "rabbitmq", sent: 3, caughtUp: true });

    const got: { body: Record<string, unknown>; properties: { headers?: unknown } }[] = [];
    await waitFor(async () => {
      const msg = await channel.get(invoices, { noAck: true });
      if (msg) got.push({ body: JSON.parse(msg.content.toString()), properties: msg.properties });
      return got.length === 2;
    }, "two invoice events");
    // user.signed_in didn't match the binding, so only the invoice events arrived, in order.
    expect(got.map((m) => m.body.type)).toEqual(["opentrail.invoice.created", "opentrail.invoice.paid"]);
    expect(got[0]?.body).toMatchObject({ specversion: "1.0", subject: "invoice/inv_1", organizationid: "org_1" });
    expect(got[0]?.properties).toMatchObject({
      messageId: got[0]?.body.id,
      contentType: "application/cloudevents+json",
      deliveryMode: 2,
      type: "invoice.created",
    });
    expect(got[0]?.properties.headers).toMatchObject({ "opentrail-event-id": got[0]?.body.id });
  });
});
