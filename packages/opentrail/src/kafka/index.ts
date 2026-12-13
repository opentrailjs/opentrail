import { CONTEXT_HEADER } from "../propagation";
import { mergeContextHeader, type QueueAudit } from "../queue";

// These types describe only what Opentrail reads, so the same code works with
// KafkaJS and with Confluent's KafkaJS-compatible client, and neither is a
// dependency of Opentrail.

/** Kafka message headers as the clients hand them back: strings or bytes. */
export interface KafkaHeaders {
  [key: string]: string | Uint8Array | readonly (string | Uint8Array)[] | undefined;
}

/** The parts of a consumed message the source reads. */
export interface KafkaMessageLike {
  headers?: KafkaHeaders | undefined;
}

/** The parts of `eachMessage`'s payload the source reads. */
export interface KafkaEachMessagePayloadLike {
  topic: string;
  partition: number;
  message: KafkaMessageLike;
}

export interface KafkaSourceOptions<P extends KafkaEachMessagePayloadLike = KafkaEachMessagePayloadLike> {
  /** `context.source` for events inside. Default `"kafka:<topic>"`. */
  source?: string | ((payload: P) => string);
}

/**
 * Wraps a KafkaJS `eachMessage` handler so every event it logs gets the
 * person who started the work: it checks the message's `opentrail-context`
 * header and runs the handler with that context. A forged or expired header
 * is recorded as the system actor, and a message with no header runs with a
 * new trace id.
 *
 * Errors from the handler are passed on unchanged, so KafkaJS retries as usual.
 *
 * ```ts
 * await consumer.run({
 *   eachMessage: kafkaSource(audit, async ({ message }) => {
 *     await payInvoice(JSON.parse(String(message.value)));
 *   }),
 * });
 * ```
 */
export function kafkaSource<P extends KafkaEachMessagePayloadLike>(
  audit: QueueAudit,
  handler: (payload: P) => unknown,
  options: KafkaSourceOptions<P> = {},
): (payload: P) => Promise<void> {
  return async (payload) => {
    const source =
      typeof options.source === "function" ? options.source(payload) : (options.source ?? `kafka:${payload.topic}`);
    await audit.withHeaders(payload.message.headers, () => handler(payload), { source });
  };
}

/** The parts of an outgoing message the producer helper touches. */
export interface KafkaOutgoingMessageLike {
  headers?: KafkaHeaders | undefined;
}

/** The parts of a KafkaJS producer the helper wraps. */
export interface KafkaProducerLike {
  send(record: { topic: string; messages: KafkaOutgoingMessageLike[] }): Promise<unknown>;
  sendBatch?(batch: { topicMessages?: { topic: string; messages: KafkaOutgoingMessageLike[] }[] }): Promise<unknown>;
}

/**
 * Returns the producer with `send` and `sendBatch` changed to add the signed
 * `opentrail-context` header to every message, so a worker that reads them
 * with `kafkaSource` logs the same actor and trace. Everything else on the
 * producer works as before, and your own headers are kept.
 *
 * ```ts
 * const producer = kafkaProducer(audit, kafka.producer());
 * await producer.connect();
 * await producer.send({ topic: "invoice-jobs", messages: [{ value: JSON.stringify(job) }] });
 * ```
 */
export function kafkaProducer<T extends KafkaProducerLike>(audit: QueueAudit, producer: T): T {
  const withHeader = (messages: KafkaOutgoingMessageLike[], value: string) =>
    messages.map((m) => ({ ...m, headers: mergeContextHeader(m.headers, value) }));

  const send: KafkaProducerLike["send"] = async (record) => {
    const value = (await audit.contextHeaders())[CONTEXT_HEADER];
    return producer.send.call(producer, { ...record, messages: withHeader(record.messages, value) });
  };
  const sendBatch: NonNullable<KafkaProducerLike["sendBatch"]> = async (batch) => {
    const value = (await audit.contextHeaders())[CONTEXT_HEADER];
    const topicMessages = batch.topicMessages?.map((t) => ({ ...t, messages: withHeader(t.messages, value) }));
    return producer.sendBatch?.call(producer, { ...batch, topicMessages });
  };

  return new Proxy(producer, {
    get(target, prop, receiver) {
      if (prop === "send") return send;
      if (prop === "sendBatch" && typeof target.sendBatch === "function") return sendBatch;
      const value = Reflect.get(target, prop, receiver);
      // Class-based clients, such as Confluent's, need `this` to be the real producer.
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export { CONTEXT_HEADER };
