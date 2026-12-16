import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { OpentrailError } from "../../src/errors";
import { EVENT_ID_HEADER, type KafkaHeaders, kafkaProducer, kafkaSink, kafkaSource } from "../../src/kafka";
import { opentrail } from "../../src/opentrail";
import { CONTEXT_HEADER } from "../../src/propagation";

const SECRET = "test-secret-that-is-at-least-32-characters";
const abebe = { type: "user" as const, id: "user_1", name: "Abebe" };
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

function setup() {
  const logger = { warn: vi.fn() };
  const audit = opentrail({ database: memoryAdapter(), contextSecret: SECRET, logger });
  return { audit, logger };
}

type Sent = { topic: string; messages: { value: string; headers?: KafkaHeaders }[] };

/** A producer that keeps what it was given, like KafkaJS's plain object. */
function fakeProducer() {
  const sent: Sent[] = [];
  return {
    sent,
    async send(record: Sent) {
      sent.push(record);
      return [];
    },
    async sendBatch(batch: { topicMessages?: Sent[] }) {
      for (const t of batch.topicMessages ?? []) sent.push(t);
      return [];
    },
    connect: vi.fn(async () => {}),
  };
}

/** What a consumer would get back for a sent message: header values as bytes, like KafkaJS. */
function delivered(record: Sent, i = 0) {
  const m = record.messages[i];
  const headers: KafkaHeaders = {};
  for (const [k, v] of Object.entries(m?.headers ?? {})) headers[k] = typeof v === "string" ? Buffer.from(v) : v;
  return { topic: record.topic, partition: 0, message: { value: Buffer.from(m?.value ?? ""), headers } };
}

const inApi = <T>(audit: ReturnType<typeof setup>["audit"], fn: () => T) =>
  audit.withContext({ actor: abebe, organizationId: "org_1", requestId: "req_1", traceId: TRACE, source: "api" }, fn);

/** An audit whose first context header comes after the next ones, as signing can; `fail` makes the first one fail. */
function slowFirstAudit(fail = false) {
  let n = 0;
  return {
    async contextHeaders() {
      const i = n++;
      await new Promise((resolve) => setTimeout(resolve, i === 0 ? 30 : 0));
      if (i === 0 && fail) throw new Error("no signer");
      return { [CONTEXT_HEADER]: `h${i}` };
    },
  } as never;
}

describe("kafkaProducer and kafkaSource", () => {
  it("hands sends that aren't awaited to the producer in the order they were made, without waiting for each", async () => {
    const order: string[] = [];
    const producer = {
      send(record: Sent) {
        const value = record.messages[0]?.value ?? "";
        order.push(value);
        // The first send never finishes: the next ones mustn't wait for it.
        return value === "first" ? new Promise<never>(() => {}) : Promise.resolve([]);
      },
      async sendBatch(batch: { topicMessages?: Sent[] }) {
        order.push(batch.topicMessages?.[0]?.messages[0]?.value ?? "");
        return [];
      },
    };
    const wrapped = kafkaProducer(slowFirstAudit(), producer);
    void wrapped.send({ topic: "t", messages: [{ value: "first" }] });
    const second = wrapped.sendBatch({ topicMessages: [{ topic: "t", messages: [{ value: "second" }] }] });
    await wrapped.send({ topic: "t", messages: [{ value: "third" }] });
    await second;
    expect(order).toEqual(["first", "second", "third"]);
  });

  it("goes on with the next sends when one fails before it is sent", async () => {
    const producer = fakeProducer();
    const wrapped = kafkaProducer(slowFirstAudit(true), producer);
    const first = wrapped.send({ topic: "t", messages: [{ value: "first" }] });
    const second = wrapped.send({ topic: "t", messages: [{ value: "second" }] });
    await expect(first).rejects.toThrow("no signer");
    await second;
    expect(producer.sent.map((s) => s.messages[0]?.value)).toEqual(["second"]);
  });

  it("carries the actor, organization and trace from the API to the worker", async () => {
    const { audit } = setup();
    const raw = fakeProducer();
    const producer = kafkaProducer(audit, raw);
    await inApi(audit, () => producer.send({ topic: "invoice-jobs", messages: [{ value: "{}" }] }));

    const [record] = raw.sent;
    expect(record?.messages[0]?.headers?.[CONTEXT_HEADER]).toMatch(/^v2\./);

    const eachMessage = kafkaSource(audit, async () => {
      await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1" } });
    });
    await eachMessage(delivered(record as Sent));

    const [event] = (await audit.query()).events;
    expect(event?.actor).toEqual(abebe);
    expect(event?.organizationId).toBe("org_1");
    expect(event?.context).toMatchObject({
      traceId: TRACE,
      requestId: "req_1",
      source: "kafka:invoice-jobs",
      contextHeader: "verified",
    });
  });

  it("records a forged header as the system actor", async () => {
    const { audit, logger } = setup();
    const handler = kafkaSource(audit, () => audit.log({ action: "invoice.paid" }));
    const claim = btoa(JSON.stringify({ iat: Math.floor(Date.now() / 1000), a: { type: "user", id: "admin" } }));
    await handler({
      topic: "jobs",
      partition: 0,
      message: { headers: { [CONTEXT_HEADER]: Buffer.from(`v1.${claim}.${"A".repeat(43)}`) } },
    });
    const [event] = (await audit.query()).events;
    expect(event?.actor).toEqual({ type: "system", id: "system" });
    expect(event?.context?.contextHeader).toBe("invalid");
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it("starts a new trace for a message with no header", async () => {
    const { audit } = setup();
    const handler = kafkaSource(audit, () => audit.log({ action: "invoice.paid" }));
    await handler({ topic: "jobs", partition: 0, message: {} });
    await handler({ topic: "jobs", partition: 0, message: { headers: { other: "x" } } });
    const [second, first] = (await audit.query()).events;
    expect(first?.actor.id).toBe("system");
    expect(first?.context?.contextHeader).toBeUndefined();
    expect(first?.context?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(second?.context?.traceId).not.toBe(first?.context?.traceId);
  });

  it("takes a source as a string or a function of the payload", async () => {
    const { audit } = setup();
    const log = () => audit.log({ action: "invoice.paid" });
    await kafkaSource(audit, log, { source: "billing-worker" })({ topic: "jobs", partition: 3, message: {} });
    await kafkaSource(audit, log, { source: (p) => `kafka:${p.topic}/${p.partition}` })({
      topic: "jobs",
      partition: 3,
      message: {},
    });
    const [second, first] = (await audit.query()).events;
    expect(first?.context?.source).toBe("billing-worker");
    expect(second?.context?.source).toBe("kafka:jobs/3");
  });

  it("passes the handler's error on, so the client retries", async () => {
    const { audit } = setup();
    const boom = new Error("boom");
    const handler = kafkaSource(audit, async () => {
      throw boom;
    });
    await expect(handler({ topic: "jobs", partition: 0, message: {} })).rejects.toBe(boom);
  });

  it("keeps the app's own headers and replaces an old context header in any case", async () => {
    const { audit } = setup();
    const raw = fakeProducer();
    const producer = kafkaProducer(audit, raw);
    const original = { value: "{}", headers: { "x-tenant": "t1", "OpenTrail-Context": "v1.old.sig" } };
    await inApi(audit, () => producer.send({ topic: "jobs", messages: [original] }));
    const headers = raw.sent[0]?.messages[0]?.headers ?? {};
    expect(Object.keys(headers).sort()).toEqual([CONTEXT_HEADER, "x-tenant"]);
    expect(headers[CONTEXT_HEADER]).not.toBe("v1.old.sig");
    // The caller's message is not changed.
    expect(original.headers).toEqual({ "x-tenant": "t1", "OpenTrail-Context": "v1.old.sig" });
  });

  it("adds the header in sendBatch too", async () => {
    const { audit } = setup();
    const raw = fakeProducer();
    const producer = kafkaProducer(audit, raw);
    await inApi(audit, () =>
      producer.sendBatch({
        topicMessages: [
          { topic: "a", messages: [{ value: "1" }, { value: "2" }] },
          { topic: "b", messages: [{ value: "3" }] },
        ],
      }),
    );
    const values = raw.sent.flatMap((t) => t.messages.map((m) => m.headers?.[CONTEXT_HEADER]));
    expect(values).toHaveLength(3);
    for (const v of values) expect(v).toMatch(/^v2\./);

    const handler = kafkaSource(audit, () => audit.log({ action: "invoice.paid" }));
    await handler(delivered(raw.sent[1] as Sent));
    expect((await audit.query()).events[0]?.actor).toEqual(abebe);
  });

  it("leaves the rest of the producer working, with `this` bound for class-based clients", async () => {
    const { audit } = setup();
    class ClassProducer {
      connected = false;
      sent: Sent[] = [];
      async connect() {
        this.connected = true;
      }
      async send(record: Sent) {
        if (!this.connected) throw new Error("not connected");
        this.sent.push(record);
      }
    }
    const raw = new ClassProducer();
    const producer = kafkaProducer(audit, raw);
    expect("sendBatch" in raw).toBe(false);
    await producer.connect();
    await producer.send({ topic: "jobs", messages: [{ value: "{}" }] });
    expect(raw.connected).toBe(true);
    expect(raw.sent[0]?.messages[0]?.headers?.[CONTEXT_HEADER]).toMatch(/^v2\./);
    expect(producer.connected).toBe(true);
  });

  it("makes the header for the audience it is given", async () => {
    const { audit } = setup();
    const raw = fakeProducer();
    const producer = kafkaProducer(audit, raw, { audience: "billing-worker" });
    await inApi(audit, () => producer.send({ topic: "invoice-jobs", messages: [{ value: "{}" }] }));
    for (const [contextAudience, status] of [
      ["billing-worker", "verified"],
      [undefined, "wrong_audience"],
      ["mail-worker", "wrong_audience"],
    ] as const) {
      const worker = opentrail({
        database: memoryAdapter(),
        contextSecret: SECRET,
        logger: { warn: () => {} },
        ...(contextAudience ? { contextAudience } : {}),
      });
      await kafkaSource(worker, () => worker.log({ action: "invoice.paid" }))(delivered(raw.sent[0] as Sent));
      expect((await worker.query()).events[0]?.context?.contextHeader).toBe(status);
    }
  });

  it("needs contextSecret", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const producer = kafkaProducer(audit, fakeProducer());
    await expect(producer.send({ topic: "jobs", messages: [] })).rejects.toBeInstanceOf(OpentrailError);
    await expect(kafkaSource(audit, () => {})({ topic: "jobs", partition: 0, message: {} })).rejects.toMatchObject({
      code: "CONFIG",
    });
  });
});

describe("kafkaSink", () => {
  it("sends each event as one message, keyed by organization, after it commits", async () => {
    const producer = fakeProducer();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [kafkaSink({ producer, topic: "audit-events", batchSize: 2 })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created", organizationId: "org_1" });
    await audit.log({ action: "invoice.paid" });
    await audit.log({ action: "invoice.sent", organizationId: "org_1" });

    expect((await audit.deliver()).sinks[0]).toMatchObject({ id: "kafka", sent: 3, caughtUp: true });
    expect(producer.sent).toHaveLength(2);
    expect(producer.sent.every((s) => s.topic === "audit-events")).toBe(true);
    const messages = producer.sent.flatMap((s) => s.messages) as {
      key: string | null;
      value: string;
      headers: Record<string, string>;
    }[];
    const events = messages.map((m) => JSON.parse(m.value));
    expect(events.map((e) => e.action)).toEqual(["invoice.created", "invoice.paid", "invoice.sent"]);
    expect(messages.map((m) => m.key)).toEqual(["org_1", events[1].id, "org_1"]);
    expect(messages.map((m) => m.headers[EVENT_ID_HEADER])).toEqual(events.map((e) => e.id));
  });

  it("retries a failed send and takes a key function", async () => {
    const producer = fakeProducer();
    let fail = true;
    const flaky = {
      async send(record: Sent) {
        if (fail) throw new Error("broker down");
        return producer.send(record);
      },
    };
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [kafkaSink({ producer: flaky, topic: "t", key: (e) => e.action, retry: { base: 0 } })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]?.error).toBeInstanceOf(Error);
    fail = false;
    expect((await audit.deliver()).sinks[0]?.sent).toBe(1);
    expect(producer.sent[0]?.messages[0]).toMatchObject({ key: "invoice.created" });
  });

  it("gives up on a send that doesn't finish within the timeout, and sends the batch again later", async () => {
    const producer = fakeProducer();
    let hang = true;
    const slow = {
      async send(record: Sent) {
        if (hang) return new Promise<never>(() => {});
        return producer.send(record);
      },
    };
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [kafkaSink({ producer: slow, topic: "t", timeout: 50, retry: { base: 0 } })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    expect(String((await audit.deliver()).sinks[0]?.error)).toContain("within 50ms");
    hang = false;
    expect((await audit.deliver()).sinks[0]?.sent).toBe(1);
    expect(producer.sent).toHaveLength(1);
  });

  it("checks its options", () => {
    expect(() => kafkaSink({ producer: {} as never, topic: "t" })).toThrow(OpentrailError);
    expect(() => kafkaSink({ producer: fakeProducer(), topic: "t", timeout: "soon" as never })).toThrow(OpentrailError);
    expect(() => kafkaSink({ producer: fakeProducer(), topic: "" })).toThrow("needs a topic");
  });
});
