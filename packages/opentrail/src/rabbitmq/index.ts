import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import { CONTEXT_HEADER } from "../propagation";
import { inCallOrder, mergeContextHeader, type QueueAudit, warn } from "../queue";
import { within } from "../timeout";
import type { AuditEvent } from "../types";

// These types describe only what Opentrail reads, so it works with amqplib
// without depending on it.

/** The parts of a consumed message the source reads, as amqplib hands it over. */
export interface RabbitMessageLike {
  fields: { exchange: string; routingKey: string; redelivered?: boolean };
  properties: { headers?: { [key: string]: unknown } | undefined };
}

/** The channel methods used to settle a message when `channel` is passed. */
export interface RabbitAckChannel<M> {
  ack(message: M): void;
  nack(message: M, allUpTo?: boolean, requeue?: boolean): void;
}

export interface RabbitSourceOptions<M extends RabbitMessageLike = RabbitMessageLike> {
  /**
   * `context.source` for events inside. Default `"rabbitmq:<queue>"` for a
   * message sent straight to a queue, and `"rabbitmq:<exchange>:<routing key>"`
   * otherwise.
   */
  source?: string | ((message: M) => string);
  /**
   * The channel the consumer is on. When given, a message is acked once the
   * handler finishes and nacked if it throws. Without it, settling the
   * message is up to you. Either way a handler's error is logged, not left as
   * an unhandled rejection (amqplib doesn't wait for the callback).
   */
  channel?: RabbitAckChannel<M>;
  /**
   * With `channel`: whether a failed message goes back on the queue. Default
   * `false`, so a message that always fails doesn't loop forever; set up a
   * dead-letter exchange to keep it. A function can decide per message, e.g.
   * `(msg) => !msg.fields.redelivered` to try once more.
   */
  requeue?: boolean | ((message: M, error: unknown) => boolean);
  /** Called when the broker cancels the consumer, which amqplib reports as a `null` message. */
  onCancel?: () => void;
}

function defaultSource(message: RabbitMessageLike): string {
  const { exchange, routingKey } = message.fields;
  return exchange ? `rabbitmq:${exchange}:${routingKey}` : `rabbitmq:${routingKey}`;
}

/**
 * Wraps an amqplib `channel.consume` callback so every event it logs gets the
 * person who started the work: it checks the message's `opentrail-context`
 * header and runs the handler with that context. A forged or expired header
 * is recorded as the system actor, and a message with no header runs with a
 * new trace id.
 *
 * ```ts
 * await channel.consume(
 *   "invoice-jobs",
 *   rabbitSource(audit, async (msg) => payInvoice(JSON.parse(msg.content.toString())), { channel }),
 * );
 * ```
 */
export function rabbitSource<M extends RabbitMessageLike>(
  audit: QueueAudit,
  handler: (message: M) => unknown,
  options: RabbitSourceOptions<M> = {},
): (message: M | null) => Promise<void> {
  return async (message) => {
    if (message === null) {
      options.onCancel?.();
      return;
    }
    const source =
      typeof options.source === "function" ? options.source(message) : (options.source ?? defaultSource(message));
    const { channel } = options;
    if (!channel) {
      try {
        await audit.withHeaders(message.properties.headers, () => handler(message), { source });
      } catch (error) {
        warn(audit, `[opentrail] A RabbitMQ message failed in ${source}.`, error);
      }
      return;
    }
    let failure: { error: unknown } | undefined;
    try {
      await audit.withHeaders(message.properties.headers, () => handler(message), { source });
    } catch (error) {
      failure = { error };
    }
    try {
      if (!failure) {
        channel.ack(message);
        return;
      }
      const requeue =
        typeof options.requeue === "function" ? options.requeue(message, failure.error) : !!options.requeue;
      channel.nack(message, false, requeue);
      warn(
        audit,
        `[opentrail] A RabbitMQ message failed in ${source}${requeue ? " and was requeued" : ""}.`,
        failure.error,
      );
    } catch (error) {
      // The channel closed under us: the broker redelivers the message, so there is nothing to settle.
      warn(audit, `[opentrail] Could not settle a RabbitMQ message from ${source}.`, error);
    }
  };
}

/** Publish options as amqplib takes them; only `headers` is touched. */
export interface RabbitPublishOptions {
  headers?: { [key: string]: unknown } | undefined;
  [key: string]: unknown;
}

/** The parts of an amqplib channel the publisher wraps. A confirm channel works too. */
export interface RabbitPublishChannel<C extends Uint8Array = Uint8Array> {
  publish(exchange: string, routingKey: string, content: C, options?: RabbitPublishOptions, ...rest: never[]): boolean;
  sendToQueue(queue: string, content: C, options?: RabbitPublishOptions, ...rest: never[]): boolean;
}

export interface RabbitPublisher<C extends Uint8Array = Uint8Array> {
  /** `channel.publish` with the encrypted context header added. Resolves to what amqplib returns. */
  publish(
    exchange: string,
    routingKey: string,
    content: C,
    options?: RabbitPublishOptions,
    callback?: (err: unknown, ok: unknown) => void,
  ): Promise<boolean>;
  /** `channel.sendToQueue` with the encrypted context header added. Resolves to what amqplib returns. */
  sendToQueue(
    queue: string,
    content: C,
    options?: RabbitPublishOptions,
    callback?: (err: unknown, ok: unknown) => void,
  ): Promise<boolean>;
}

export interface RabbitPublisherOptions {
  /**
   * The `contextAudience` of the workers that read these messages, such as
   * `"billing-worker"`. The header then works only there.
   */
  audience?: string;
}

/**
 * Returns `publish` and `sendToQueue` for the channel that add the encrypted
 * `opentrail-context` header to every message, so a worker that reads them
 * with `rabbitSource` logs the same actor and trace. Your own headers are kept.
 * They resolve to the `boolean` amqplib returns, which says whether to wait
 * for `drain`. On a confirm channel, pass the callback as usual. Calls you
 * don't await reach the channel in the order you made them.
 *
 * ```ts
 * const publisher = rabbitPublisher(audit, channel);
 * await publisher.sendToQueue("invoice-jobs", Buffer.from(JSON.stringify(job)), { persistent: true });
 * ```
 */
export function rabbitPublisher<C extends Uint8Array>(
  audit: QueueAudit,
  channel: RabbitPublishChannel<C>,
  { audience }: RabbitPublisherOptions = {},
): RabbitPublisher<C> {
  const withHeader = async (options: RabbitPublishOptions | undefined): Promise<RabbitPublishOptions> => {
    const value = (await audit.contextHeaders({ audience }))[CONTEXT_HEADER];
    return { ...options, headers: mergeContextHeader(options?.headers, value) };
  };
  type Call = (...args: unknown[]) => boolean;
  // amqplib publishes in call order; signing the header must not change that.
  const inOrder = inCallOrder();
  return {
    publish(exchange, routingKey, content, options, callback) {
      return inOrder(withHeader(options), (withContext) => {
        const args: unknown[] = [exchange, routingKey, content, withContext];
        if (callback) args.push(callback);
        return (channel.publish as Call).apply(channel, args);
      });
    },
    sendToQueue(queue, content, options, callback) {
      return inOrder(withHeader(options), (withContext) => {
        const args: unknown[] = [queue, content, withContext];
        if (callback) args.push(callback);
        return (channel.sendToQueue as Call).apply(channel, args);
      });
    },
  };
}

/** The header on each sink message that holds the event id, for consumers that skip repeats. */
export const EVENT_ID_HEADER = "opentrail-event-id";

/** A message the broker sent back because no queue took it, as amqplib emits it. */
export interface RabbitReturnedMessageLike {
  fields: { routingKey: string; replyText?: string };
  properties: { messageId?: unknown };
}

/** The parts of an amqplib confirm channel the sink uses. */
export interface RabbitConfirmChannelLike {
  publish(exchange: string, routingKey: string, content: Uint8Array, options?: RabbitPublishOptions): boolean;
  /** Resolves once the broker has taken every message published so far, and rejects if it refused one. */
  waitForConfirms(): Promise<unknown>;
  /** amqplib emits `return` for a `mandatory` message that no queue took. Needed with `mandatory`. */
  on?(event: "return", listener: (message: RabbitReturnedMessageLike) => void): unknown;
  /** amqplib emits `close` when the channel closes, as it does when the connection drops. */
  on?(event: "close", listener: () => void): unknown;
  off?(event: "return", listener: (message: RabbitReturnedMessageLike) => void): unknown;
}

export interface RabbitSinkOptions {
  /**
   * A confirm channel, from `connection.createConfirmChannel()`, so a batch
   * counts as sent only once the broker has taken it. Opentrail doesn't open
   * or close it. Pass a function to get the channel for each batch, so a new
   * one can take over after the connection drops: a channel object that has
   * closed stays closed, and every batch fails until the app restarts.
   */
  channel: RabbitConfirmChannelLike | (() => RabbitConfirmChannelLike | Promise<RabbitConfirmChannelLike>);
  /** The exchange to publish to. `""` is the default exchange, where the routing key is the queue name. */
  exchange: string;
  /** The routing key. Default the action, such as `invoice.updated`, which suits a topic exchange. */
  routingKey?: string | ((event: AuditEvent) => string);
  /**
   * Publishes each message as `mandatory`, so a message no queue takes comes
   * back and the batch is sent again later instead of being dropped. Default
   * `true` on the default exchange (`""`), where it means the queue is
   * missing, and `false` on other exchanges, where queues bind only the
   * routing keys they want.
   */
  mandatory?: boolean;
  /** The sink's id, which names its delivery mark. Default `"rabbitmq"`. Give each RabbitMQ sink its own id. */
  id?: string;
  /**
   * Writes each message in another shape, such as `ocsf()` or `cloudEvents()`
   * from `opentrail/formats`. Default Opentrail's own JSON.
   */
  format?: EventFormat;
  /** Events per batch. Default 100. */
  batchSize?: number;
  /** Where to start the first time: every stored event, or only new ones. Default `"beginning"`. */
  startFrom?: "beginning" | "now";
  /** Gives up waiting for the broker to confirm a batch after this long and sends it again later. Default `"30s"`. */
  timeout?: Duration;
  /** Waits between tries after a failure. Default 1s, doubling up to 5m. */
  retry?: { base?: Duration; max?: Duration };
  /**
   * What to do with an event the receiver refuses for good. `"stop"`, the
   * default, keeps trying it and holds the events after it; `"skip"` keeps a
   * dead letter (see `audit.deadLetters()`) and goes on.
   */
  onRejected?: "stop" | "skip";
}

const encoder = new TextEncoder();

/** amqplib wants a Buffer where there is one; elsewhere, plain bytes. */
function bytes(text: string): Uint8Array {
  return typeof Buffer === "undefined" ? encoder.encode(text) : Buffer.from(text);
}

/**
 * Sends events to a RabbitMQ exchange after they commit, one persistent
 * message per event, with the event as JSON in the body and its id as the
 * message id and in the `opentrail-event-id` header. A batch counts as sent
 * once the broker confirms it, and, with `mandatory`, only if a queue took
 * every message. Messages can arrive more than once, so consumers should
 * skip ids they have seen.
 *
 * ```ts
 * const channel = await connection.createConfirmChannel();
 * await channel.assertExchange("audit", "topic", { durable: true });
 * const audit = opentrail({ database, plugins: [rabbitSink({ channel, exchange: "audit" })] });
 * audit.startDelivery();
 * ```
 */
export function rabbitSink(options: RabbitSinkOptions): OpentrailPlugin {
  const { format } = options;
  if (typeof options.exchange !== "string") throw new OpentrailError("CONFIG", "rabbitSink() needs an exchange.");
  const mandatory = options.mandatory ?? options.exchange === "";
  const timeout = parseDuration(options.timeout ?? "30s", "timeout");
  const routingKey = options.routingKey ?? ((event: AuditEvent) => event.action);
  const contentType = format?.contentType ?? "application/json";

  function check(channel: RabbitConfirmChannelLike | undefined): RabbitConfirmChannelLike {
    if (!channel || typeof channel.publish !== "function") {
      throw new OpentrailError("CONFIG", "rabbitSink() needs a channel with a publish() method.");
    }
    if (typeof channel.waitForConfirms !== "function") {
      throw new OpentrailError(
        "CONFIG",
        "rabbitSink() needs a confirm channel, so it knows the broker took each batch: connection.createConfirmChannel().",
      );
    }
    if (mandatory && (typeof channel.on !== "function" || typeof channel.off !== "function")) {
      throw new OpentrailError("CONFIG", "rabbitSink() with `mandatory` needs a channel that emits `return`.");
    }
    return channel;
  }
  const given = options.channel;
  // A channel object can't be replaced, so once it closes every batch fails: say how to fix that.
  let closed = false;
  if (typeof given !== "function") {
    check(given);
    given.on?.("close", () => {
      closed = true;
    });
  }

  /** Waits for the broker's confirms, for at most `timeout`. */
  async function confirmed(channel: RabbitConfirmChannelLike): Promise<void> {
    await within(
      channel.waitForConfirms(),
      timeout,
      `RabbitMQ didn't confirm the batch within ${timeout}ms. It will be sent again.`,
    );
  }

  return {
    id: options.id ?? "rabbitmq",
    sink: {
      batchSize: options.batchSize ?? 100,
      // Every request has its own limit, `timeout`.
      timeout: 0,
      startFrom: options.startFrom,
      retry: options.retry,
      onRejected: options.onRejected,
      async send(events) {
        if (closed) {
          throw new Error(
            "The RabbitMQ channel rabbitSink was given has closed, so it can't send. Pass `channel: () => ...` that returns an open confirm channel, so a new one can take over after the connection drops.",
          );
        }
        const channel = typeof given === "function" ? check(await given()) : given;
        // Messages of this batch that no queue took, by routing key.
        const ids = new Set(events.map((event) => event.id));
        const unroutable: string[] = [];
        const onReturn = (message: RabbitReturnedMessageLike) => {
          if (ids.has(message.properties.messageId as string)) unroutable.push(message.fields.routingKey);
        };
        if (mandatory) channel.on?.("return", onReturn);
        try {
          for (const event of events) {
            const key = typeof routingKey === "function" ? routingKey(event) : routingKey;
            // A false return only asks to slow down; the confirms below say whether the broker took it.
            channel.publish(options.exchange, key, bytes(JSON.stringify(format ? format.format(event) : event)), {
              persistent: true,
              mandatory,
              messageId: event.id,
              contentType,
              timestamp: Math.floor(event.occurredAt.getTime() / 1000),
              type: event.action,
              headers: { [EVENT_ID_HEADER]: event.id },
            });
          }
          // The broker sends a message back before it confirms it, so every return has arrived by now.
          await confirmed(channel);
        } finally {
          if (mandatory) channel.off?.("return", onReturn);
        }
        if (unroutable.length > 0) {
          const keys = [...new Set(unroutable)].join(", ");
          throw new Error(
            `RabbitMQ had no queue for ${unroutable.length} message(s) (routing key ${keys} on exchange "${options.exchange}"). Bind a queue; the batch will be sent again.`,
          );
        }
      },
    },
  };
}

export { CONTEXT_HEADER };
