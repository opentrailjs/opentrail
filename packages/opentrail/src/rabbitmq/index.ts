import { CONTEXT_HEADER } from "../propagation";
import { mergeContextHeader, type QueueAudit, warn } from "../queue";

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
   * handler finishes and nacked if it throws, and the error is logged rather
   * than left as an unhandled rejection. Without it, settling the message is
   * up to you and errors are passed on.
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
      await audit.withHeaders(message.properties.headers, () => handler(message), { source });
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
  /** `channel.publish` with the signed context header added. Resolves to what amqplib returns. */
  publish(
    exchange: string,
    routingKey: string,
    content: C,
    options?: RabbitPublishOptions,
    callback?: (err: unknown, ok: unknown) => void,
  ): Promise<boolean>;
  /** `channel.sendToQueue` with the signed context header added. Resolves to what amqplib returns. */
  sendToQueue(
    queue: string,
    content: C,
    options?: RabbitPublishOptions,
    callback?: (err: unknown, ok: unknown) => void,
  ): Promise<boolean>;
}

/**
 * Returns `publish` and `sendToQueue` for the channel that add the signed
 * `opentrail-context` header to every message, so a worker that reads them
 * with `rabbitSource` logs the same actor and trace. Your own headers are kept.
 * They resolve to the `boolean` amqplib returns, which says whether to wait
 * for `drain`. On a confirm channel, pass the callback as usual.
 *
 * ```ts
 * const publisher = rabbitPublisher(audit, channel);
 * await publisher.sendToQueue("invoice-jobs", Buffer.from(JSON.stringify(job)), { persistent: true });
 * ```
 */
export function rabbitPublisher<C extends Uint8Array>(
  audit: QueueAudit,
  channel: RabbitPublishChannel<C>,
): RabbitPublisher<C> {
  const withHeader = async (options: RabbitPublishOptions | undefined): Promise<RabbitPublishOptions> => {
    const value = (await audit.contextHeaders())[CONTEXT_HEADER];
    return { ...options, headers: mergeContextHeader(options?.headers, value) };
  };
  type Call = (...args: unknown[]) => boolean;
  return {
    async publish(exchange, routingKey, content, options, callback) {
      const args: unknown[] = [exchange, routingKey, content, await withHeader(options)];
      if (callback) args.push(callback);
      return (channel.publish as Call).apply(channel, args);
    },
    async sendToQueue(queue, content, options, callback) {
      const args: unknown[] = [queue, content, await withHeader(options)];
      if (callback) args.push(callback);
      return (channel.sendToQueue as Call).apply(channel, args);
    },
  };
}

export { CONTEXT_HEADER };
