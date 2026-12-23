import { rejected } from "../delivery-errors";
import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import { CONTEXT_HEADER } from "../propagation";
import { inCallOrder, mergeContextHeader, type QueueAudit } from "../queue";
import { within } from "../timeout";
import type { AuditEvent } from "../types";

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

export interface KafkaProducerOptions {
  /**
   * The `contextAudience` of the workers that read these messages, such as
   * `"billing-worker"`. The header then works only there.
   */
  audience?: string;
}

/**
 * Returns the producer with `send` and `sendBatch` changed to add the encrypted
 * `opentrail-context` header to every message, so a worker that reads them
 * with `kafkaSource` logs the same actor and trace. Everything else on the
 * producer works as before, and your own headers are kept. Sends you don't
 * await reach the producer in the order you made them.
 *
 * ```ts
 * const producer = kafkaProducer(audit, kafka.producer());
 * await producer.connect();
 * await producer.send({ topic: "invoice-jobs", messages: [{ value: JSON.stringify(job) }] });
 * ```
 */
export function kafkaProducer<T extends KafkaProducerLike>(
  audit: QueueAudit,
  producer: T,
  { audience }: KafkaProducerOptions = {},
): T {
  const withHeader = (messages: KafkaOutgoingMessageLike[], value: string) =>
    messages.map((m) => ({ ...m, headers: mergeContextHeader(m.headers, value) }));

  const header = async () => (await audit.contextHeaders({ audience }))[CONTEXT_HEADER];
  // Signing the header must not change the order sends reach the producer in.
  const inOrder = inCallOrder();

  const send: KafkaProducerLike["send"] = (record) =>
    inOrder(header(), (value) =>
      producer.send.call(producer, { ...record, messages: withHeader(record.messages, value) }),
    );
  const sendBatch: NonNullable<KafkaProducerLike["sendBatch"]> = (batch) =>
    inOrder(header(), (value) => {
      const topicMessages = batch.topicMessages?.map((t) => ({ ...t, messages: withHeader(t.messages, value) }));
      return producer.sendBatch?.call(producer, { ...batch, topicMessages });
    });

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

/** The header on each sink message that holds the event id, for consumers that skip repeats. */
export const EVENT_ID_HEADER = "opentrail-event-id";

/** The parts of a producer the sink uses: KafkaJS and Confluent's client both fit. */
export interface KafkaSinkProducerLike {
  send(record: {
    topic: string;
    messages: { key?: string | null; value: string; headers?: Record<string, string> }[];
  }): Promise<unknown>;
}

export interface KafkaSinkOptions {
  /** A connected producer. Opentrail doesn't connect or disconnect it. */
  producer: KafkaSinkProducerLike;
  /** The topic to send events to. */
  topic: string;
  /** The sink's id, which names its delivery mark. Default `"kafka"`. Give each Kafka sink its own id. */
  id?: string;
  /**
   * The message key, which picks the partition: events with the same key stay
   * in order. Default the organization id, or the event id when there is none.
   */
  key?: (event: AuditEvent) => string | null | undefined;
  /** Events per `send`. Default 100. */
  batchSize?: number;
  /** Where to start the first time: every stored event, or only new ones. Default `"beginning"`. */
  startFrom?: "beginning" | "now";
  /**
   * Gives up waiting for the producer to take a batch after this long, and
   * sends it again later. Default `"30s"`.
   */
  timeout?: Duration;
  /** Waits between tries after a failure. Default 1s, doubling up to 5m. */
  retry?: { base?: Duration; max?: Duration };
  /**
   * What to do with an event the receiver refuses for good. `"stop"`, the
   * default, keeps trying it and holds the events after it; `"skip"` keeps a
   * dead letter (see `audit.deadLetters()`) and goes on.
   */
  onRejected?: "stop" | "skip";
  /**
   * Writes each message's value in another shape, such as `ocsf()` or
   * `cloudEvents()` from `opentrail/formats`, and sets the `content-type`
   * header. Default Opentrail's own JSON.
   */
  format?: EventFormat;
}

/** Broker errors that refuse the messages themselves. Confluent's client names them with an `ERR_` prefix. */
const REFUSALS = new Set(["MESSAGE_TOO_LARGE", "MSG_SIZE_TOO_LARGE", "RECORD_LIST_TOO_LARGE", "INVALID_RECORD"]);

/** The refusal behind a producer error, looking through wrappers: KafkaJS puts the broker's error in `cause`. */
function refusal(error: unknown): string | undefined {
  let e = error;
  for (let depth = 0; depth < 5 && typeof e === "object" && e !== null; depth++) {
    const type = String((e as { type?: unknown }).type ?? "").replace(/^ERR_/, "");
    if (REFUSALS.has(type)) return type;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Sends events to a Kafka topic after they commit, one message per event,
 * with the event as JSON in the value and its id in the `opentrail-event-id`
 * header. Bring your own producer: KafkaJS or Confluent's client.
 * Messages can arrive more than once, so consumers should skip ids they have seen.
 * A message too large or invalid for the broker is refused for good; any
 * other error, or a send that takes longer than `timeout`, sends the batch
 * again later.
 *
 * ```ts
 * const producer = kafka.producer({ idempotent: true });
 * await producer.connect();
 * const audit = opentrail({ database, plugins: [kafkaSink({ producer, topic: "audit-events" })] });
 * audit.startDelivery();
 * ```
 */
export function kafkaSink(options: KafkaSinkOptions): OpentrailPlugin {
  if (!options.producer || typeof options.producer.send !== "function") {
    throw new OpentrailError("CONFIG", "kafkaSink() needs a producer with a send() method.");
  }
  if (typeof options.topic !== "string" || options.topic.length === 0) {
    throw new OpentrailError("CONFIG", "kafkaSink() needs a topic.");
  }
  const timeout = parseDuration(options.timeout ?? "30s", "timeout");
  const key = options.key ?? ((event: AuditEvent) => event.organizationId ?? event.id);
  const { format } = options;
  const headers = (event: AuditEvent): Record<string, string> =>
    format ? { [EVENT_ID_HEADER]: event.id, "content-type": format.contentType } : { [EVENT_ID_HEADER]: event.id };
  return {
    id: options.id ?? "kafka",
    sink: {
      batchSize: options.batchSize ?? 100,
      // Every request has its own limit, `timeout`.
      timeout: 0,
      startFrom: options.startFrom,
      retry: options.retry,
      onRejected: options.onRejected,
      async send(events) {
        try {
          const sent = options.producer.send({
            topic: options.topic,
            messages: events.map((event) => ({
              key: key(event) ?? null,
              value: JSON.stringify(format ? format.format(event) : event),
              headers: headers(event),
            })),
          });
          await within(sent, timeout, `Kafka didn't take the batch within ${timeout}ms. It will be sent again.`);
        } catch (error) {
          const type = refusal(error);
          if (type) throw rejected(`Kafka refused the batch for good (${type}).`, { cause: error });
          throw error;
        }
      },
    },
  };
}

export { CONTEXT_HEADER };
