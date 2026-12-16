import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrail } from "../../src/opentrail";
import { CONTEXT_HEADER } from "../../src/propagation";
import {
  EVENT_ID_HEADER,
  type RabbitPublishOptions,
  rabbitPublisher,
  rabbitSink,
  rabbitSource,
} from "../../src/rabbitmq";

const SECRET = "test-secret-that-is-at-least-32-characters";
const abebe = { type: "user" as const, id: "user_1", name: "Abebe" };
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

function setup() {
  const logger = { warn: vi.fn() };
  const audit = opentrail({ database: memoryAdapter(), contextSecret: SECRET, logger });
  return { audit, logger };
}

interface FakeMessage {
  content: Buffer;
  fields: { exchange: string; routingKey: string; redelivered: boolean };
  properties: { headers?: Record<string, unknown> };
}

/** A channel that keeps what it was given and turns it into delivered messages. */
function fakeChannel() {
  const published: FakeMessage[] = [];
  const calls: unknown[][] = [];
  const store = (exchange: string, routingKey: string, content: Buffer, options?: RabbitPublishOptions) => {
    published.push({ content, fields: { exchange, routingKey, redelivered: false }, properties: { ...options } });
  };
  return {
    published,
    calls,
    publish(...args: [string, string, Buffer, RabbitPublishOptions?, unknown?]) {
      calls.push(args);
      store(args[0], args[1], args[2], args[3]);
      return true;
    },
    sendToQueue(queue: string, content: Buffer, options?: RabbitPublishOptions) {
      store("", queue, content, options);
      return false;
    },
    ack: vi.fn(),
    nack: vi.fn(),
  };
}

const inApi = <T>(audit: ReturnType<typeof setup>["audit"], fn: () => T) =>
  audit.withContext({ actor: abebe, organizationId: "org_1", requestId: "req_1", traceId: TRACE, source: "api" }, fn);

const bare = (headers?: Record<string, unknown>): FakeMessage => ({
  content: Buffer.from("{}"),
  fields: { exchange: "", routingKey: "jobs", redelivered: false },
  properties: headers ? { headers } : {},
});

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

describe("rabbitPublisher and rabbitSource", () => {
  it("publishes calls that aren't awaited in the order they were made", async () => {
    const channel = fakeChannel();
    const publisher = rabbitPublisher(slowFirstAudit(), channel);
    await Promise.all([
      publisher.sendToQueue("jobs", Buffer.from("first")),
      publisher.publish("billing", "k", Buffer.from("second")),
      publisher.sendToQueue("jobs", Buffer.from("third")),
    ]);
    expect(channel.published.map((m) => String(m.content))).toEqual(["first", "second", "third"]);
    expect(channel.published.map((m) => m.properties.headers?.[CONTEXT_HEADER])).toEqual(["h0", "h1", "h2"]);
  });

  it("goes on with the next calls when one fails before it publishes", async () => {
    const channel = fakeChannel();
    const publisher = rabbitPublisher(slowFirstAudit(true), channel);
    const first = publisher.sendToQueue("jobs", Buffer.from("first"));
    const second = publisher.sendToQueue("jobs", Buffer.from("second"));
    await expect(first).rejects.toThrow("no signer");
    await second;
    expect(channel.published.map((m) => String(m.content))).toEqual(["second"]);
  });

  it("carries the actor, organization and trace from the API to the worker", async () => {
    const { audit } = setup();
    const channel = fakeChannel();
    const publisher = rabbitPublisher(audit, channel);
    const ok = await inApi(audit, () =>
      publisher.sendToQueue("invoice-jobs", Buffer.from("{}"), { persistent: true, headers: { "x-tenant": "t1" } }),
    );
    expect(ok).toBe(false); // amqplib's own return value, passed through
    const [msg] = channel.published;
    expect(msg?.properties).toMatchObject({ persistent: true, headers: { "x-tenant": "t1" } });

    const onMessage = rabbitSource(audit, () =>
      audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1" } }),
    );
    await onMessage(msg as FakeMessage);
    const [event] = (await audit.query()).events;
    expect(event?.actor).toEqual(abebe);
    expect(event?.organizationId).toBe("org_1");
    expect(event?.context).toMatchObject({
      traceId: TRACE,
      source: "rabbitmq:invoice-jobs",
      contextHeader: "verified",
    });
  });

  it("names the exchange and routing key in the source for a published message", async () => {
    const { audit } = setup();
    const channel = fakeChannel();
    const callback = () => {};
    await inApi(audit, () =>
      rabbitPublisher(audit, channel).publish("billing", "invoice.pay", Buffer.from("{}"), {}, callback),
    );
    expect(channel.calls[0]?.[4]).toBe(callback);
    await rabbitSource(audit, () => audit.log({ action: "invoice.paid" }))(channel.published[0] as FakeMessage);
    expect((await audit.query()).events[0]?.context?.source).toBe("rabbitmq:billing:invoice.pay");
  });

  it("does not pass an undefined callback to amqplib", async () => {
    const { audit } = setup();
    const channel = fakeChannel();
    await inApi(audit, () => rabbitPublisher(audit, channel).publish("billing", "k", Buffer.from("{}")));
    expect(channel.calls[0]).toHaveLength(4);
  });

  it("makes the header for the audience it is given", async () => {
    const { audit } = setup();
    const channel = fakeChannel();
    const publisher = rabbitPublisher(audit, channel, { audience: "billing-worker" });
    await inApi(audit, () => publisher.sendToQueue("invoice-jobs", Buffer.from("{}")));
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
      await rabbitSource(worker, () => worker.log({ action: "invoice.paid" }))(channel.published[0] as FakeMessage);
      expect((await worker.query()).events[0]?.context?.contextHeader).toBe(status);
    }
  });

  it("records a forged header as the system actor", async () => {
    const { audit } = setup();
    const claim = btoa(JSON.stringify({ iat: Math.floor(Date.now() / 1000), a: { type: "user", id: "admin" } }));
    await rabbitSource(audit, () => audit.log({ action: "invoice.paid" }))(
      bare({ [CONTEXT_HEADER]: `v1.${claim}.${"A".repeat(43)}` }),
    );
    const [event] = (await audit.query()).events;
    expect(event?.actor).toEqual({ type: "system", id: "system" });
    expect(event?.context?.contextHeader).toBe("invalid");
  });

  it("acks after the handler when a channel is given", async () => {
    const { audit } = setup();
    const channel = fakeChannel();
    const msg = bare();
    await rabbitSource(audit, () => {}, { channel })(msg);
    expect(channel.ack).toHaveBeenCalledWith(msg);
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it("nacks without requeue, logs, and doesn't throw when the handler fails", async () => {
    const { audit, logger } = setup();
    const channel = fakeChannel();
    const msg = bare();
    const boom = new Error("boom");
    await rabbitSource(
      audit,
      () => {
        throw boom;
      },
      { channel },
    )(msg);
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("rabbitmq:jobs"), boom);
  });

  it("lets requeue decide per message", async () => {
    const { audit } = setup();
    const channel = fakeChannel();
    const fail = () => {
      throw new Error("boom");
    };
    const onMessage = rabbitSource(audit, fail, { channel, requeue: (m) => !m.fields.redelivered });
    const first = bare();
    const again = { ...bare(), fields: { exchange: "", routingKey: "jobs", redelivered: true } };
    await onMessage(first);
    await onMessage(again);
    expect(channel.nack.mock.calls).toEqual([
      [first, false, true],
      [again, false, false],
    ]);
  });

  it("logs instead of throwing when the channel closed before the ack", async () => {
    const { audit, logger } = setup();
    const channel = fakeChannel();
    channel.ack.mockImplementation(() => {
      throw new Error("Channel closed");
    });
    await expect(rabbitSource(audit, () => {}, { channel })(bare())).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Could not settle"), expect.any(Error));
  });

  it("logs the handler's error instead of an unhandled rejection when no channel is given", async () => {
    const { audit, logger } = setup();
    const boom = new Error("boom");
    const onMessage = rabbitSource(audit, async () => {
      throw boom;
    });
    await expect(onMessage(bare())).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("failed in rabbitmq:jobs"), boom);
  });

  it("calls onCancel for the null message amqplib sends when the broker cancels the consumer", async () => {
    const { audit } = setup();
    const onCancel = vi.fn();
    const handler = vi.fn();
    await rabbitSource(audit, handler, { onCancel })(null);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
  });
});

/**
 * A confirm channel that keeps what it was given. `refuseNext` makes the next
 * confirm fail, `noQueueFor` sends back mandatory messages with that routing
 * key before confirming (as the broker does), `hang` never confirms, and
 * `close` closes it as a dropped connection does: amqplib then refuses to publish.
 */
function fakeConfirmChannel() {
  type Published = { exchange: string; routingKey: string; content: Uint8Array; options?: RabbitPublishOptions };
  const published: Published[] = [];
  const events = new EventEmitter();
  const noQueue = new Set<string>();
  let unconfirmed: Published[] = [];
  let refuse = false;
  let hang = false;
  let closed = false;
  return {
    published,
    events,
    close() {
      closed = true;
      events.emit("close");
    },
    refuseNext() {
      refuse = true;
    },
    noQueueFor(key: string | null) {
      if (key === null) noQueue.clear();
      else noQueue.add(key);
    },
    hang() {
      hang = true;
    },
    on: events.on.bind(events),
    off: events.off.bind(events),
    publish(exchange: string, routingKey: string, content: Uint8Array, options?: RabbitPublishOptions) {
      if (closed) throw new Error("Channel closed");
      const message = { exchange, routingKey, content, options };
      published.push(message);
      unconfirmed.push(message);
      return true;
    },
    async waitForConfirms() {
      if (hang) return new Promise(() => {});
      for (const m of unconfirmed) {
        if (m.options?.mandatory && noQueue.has(m.routingKey)) {
          events.emit("return", {
            fields: { routingKey: m.routingKey, replyText: "NO_ROUTE" },
            properties: { messageId: m.options.messageId },
          });
        }
      }
      unconfirmed = [];
      if (refuse) {
        refuse = false;
        throw new Error("nacked by the broker");
      }
    },
  };
}

describe("rabbitSink", () => {
  it("publishes each committed event as a persistent message, routed by action", async () => {
    const channel = fakeConfirmChannel();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange: "audit" })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    await audit.log({ action: "user.signed_in" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ id: "rabbitmq", sent: 2, caughtUp: true });
    expect(channel.published.map((m) => [m.exchange, m.routingKey])).toEqual([
      ["audit", "invoice.created"],
      ["audit", "user.signed_in"],
    ]);
    const body = JSON.parse(Buffer.from(channel.published[0]?.content ?? []).toString());
    expect(body.action).toBe("invoice.created");
    expect(channel.published[0]?.options).toMatchObject({
      persistent: true,
      messageId: body.id,
      contentType: "application/json",
      type: "invoice.created",
      headers: { [EVENT_ID_HEADER]: body.id },
    });
  });

  it("sends the batch again when the broker refuses it", async () => {
    const channel = fakeConfirmChannel();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange: "", routingKey: "audit-events", retry: { base: 0 } })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    channel.refuseNext();
    expect((await audit.deliver()).sinks[0]?.error).toBeInstanceOf(Error);
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
    expect(channel.published.map((m) => m.routingKey)).toEqual(["audit-events", "audit-events"]);
  });

  it("fails the batch when the default exchange has no queue for a message, and stops listening after", async () => {
    const channel = fakeConfirmChannel();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange: "", routingKey: "audit-events", retry: { base: 0 } })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    channel.noQueueFor("audit-events");
    const failed = (await audit.deliver()).sinks[0];
    expect(String(failed?.error)).toContain("no queue");
    expect(channel.published[0]?.options?.mandatory).toBe(true);
    expect(channel.events.listenerCount("return")).toBe(0);

    channel.noQueueFor(null);
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
  });

  it("doesn't publish as mandatory on a named exchange unless asked", async () => {
    const plain = fakeConfirmChannel();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel: plain, exchange: "audit" })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    plain.noQueueFor("invoice.created");
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    expect(plain.published[0]?.options?.mandatory).toBe(false);
  });

  it("gives up waiting for confirms after the timeout", async () => {
    const channel = fakeConfirmChannel();
    channel.hang();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange: "audit", timeout: 50 })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    expect(String((await audit.deliver()).sinks[0]?.error)).toContain("didn't confirm");
  });

  it("gets the channel from a function for each batch, so a new one can take over", async () => {
    const first = fakeConfirmChannel();
    const second = fakeConfirmChannel();
    let current = first;
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel: async () => current, exchange: "audit", batchSize: 1 })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    await audit.deliver();
    current = second;
    await audit.log({ action: "invoice.paid" });
    await audit.deliver();
    expect(first.published.map((m) => m.routingKey)).toEqual(["invoice.created"]);
    expect(second.published.map((m) => m.routingKey)).toEqual(["invoice.paid"]);
  });

  it("says to pass a function when the channel it was given has closed", async () => {
    const channel = fakeConfirmChannel();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [rabbitSink({ channel, exchange: "audit" })],
      logger: { warn: () => {} },
    });
    channel.close();
    await audit.log({ action: "invoice.created" });
    const error = (await audit.deliver()).sinks[0]?.error;
    expect(String(error)).toMatch(/channel rabbitSink was given has closed/);
    expect(String(error)).toContain("channel: () =>");
  });

  it("needs a confirm channel", () => {
    const { waitForConfirms: _, ...plain } = fakeConfirmChannel();
    expect(() => rabbitSink({ channel: plain as never, exchange: "audit" })).toThrow(/confirm channel/);
  });
});
