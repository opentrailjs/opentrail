import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import { givenSecrets, notSet, refuseUnset, sinkUnlessBuilding } from "../given";
import { answered, httpError, NO_REDIRECT } from "../http-sink";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import type { AuditEvent, JsonObject } from "../types";

/** Standard Webhooks' message id header: the same each time a batch is sent again. */
export const WEBHOOK_ID_HEADER = "webhook-id";
/** Standard Webhooks' header for when a request was signed, in Unix seconds. */
export const WEBHOOK_TIMESTAMP_HEADER = "webhook-timestamp";
/** Standard Webhooks' signature header: `v1,<base64 HMAC-SHA256>` for each secret, split by spaces. */
export const WEBHOOK_SIGNATURE_HEADER = "webhook-signature";
/** The header that says which try this is, from 1. */
export const ATTEMPT_HEADER = "opentrail-attempt";

/** The headers the sink sets itself, in lower case. */
const OWN_HEADERS = new Set([
  "content-type",
  ATTEMPT_HEADER,
  WEBHOOK_ID_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
]);

/** How a Standard Webhooks secret starts. */
const SECRET_PREFIX = "whsec_";
/** The shortest secret Standard Webhooks allows, in bytes. */
const MIN_SECRET_BYTES = 24;

/** An event as it arrives in a webhook: `occurredAt` is an ISO string. */
export type WebhookEvent = Omit<AuditEvent, "occurredAt"> & { occurredAt: string };

/**
 * The events of a webhook request. The body is `{ "events": [...] }`; with a
 * `format`, each event is in that format, and with `cloudEvents()` the body
 * is a bare JSON array (a CloudEvents batch).
 */
export interface WebhookPayload<E = WebhookEvent> {
  events: E[];
}

/** A request `verifyWebhook` accepted. */
export interface VerifiedWebhook<E = WebhookEvent> extends WebhookPayload<E> {
  /** Its `webhook-id`, the same each time the same batch is sent again. */
  id: string;
}

export interface WebhookSinkOptions {
  /** Where to POST each batch. */
  url: string | URL;
  /** The sink's id, which names its delivery mark. Default `"webhook"`. Give each webhook sink its own id. */
  id?: string;
  /**
   * Signs every request the Standard Webhooks way, in the `webhook-signature`
   * header, so the receiver can check it came from you with `verifyWebhook`
   * or any Standard Webhooks library. `whsec_` and at least 24 bytes in
   * base64: make one with `generateWebhookSecret()`. Pass a list to sign with
   * each while you change the secret. Leave it out to send without a
   * signature: passing `undefined`, as from an environment variable that
   * isn't set, is an error.
   */
  secret?: string | readonly (string | undefined)[];
  /** Extra headers, such as an API key for the receiver. */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Events per request. Default 100. */
  batchSize?: number;
  /** Gives up on a request after this long and tries again later. Default `"10s"`. */
  timeout?: Duration;
  /** Where to start the first time: every stored event, or only new ones. Default `"beginning"`. */
  startFrom?: "beginning" | "now";
  /** Waits between tries after a failure. Default 1s, doubling up to 5m. */
  retry?: { base?: Duration; max?: Duration };
  /**
   * What to do with an event the receiver refuses for good. `"stop"`, the
   * default, keeps trying it and holds the events after it; `"skip"` keeps a
   * dead letter (see `audit.deadLetters()`) and goes on.
   */
  onRejected?: "stop" | "skip";
  /** The fetch to use. Default the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Writes each event in another shape, such as `ocsf()` or `cloudEvents()`
   * from `opentrail/formats`. The body is still `{ "events": [...] }`, except
   * with `cloudEvents()`: then it is a CloudEvents batch, a bare JSON array
   * sent as `application/cloudevents-batch+json`, as Azure Event Grid and
   * Knative take it. Default Opentrail's own JSON.
   */
  format?: EventFormat;
}

/**
 * The three headers Standard Webhooks sends, as `signWebhook` returns them.
 * A type, not an interface, so it passes as a header record.
 */
export type WebhookHeaders = {
  "webhook-id": string;
  "webhook-timestamp": string;
  "webhook-signature": string;
};

export interface SignWebhookInput {
  /** The message id, sent as `webhook-id`. */
  id: string;
  /** The body, exactly as it is sent. */
  body: string;
  /** The secret, or a list to sign with each. */
  secret: string | readonly (string | undefined)[] | undefined;
  /** When it is signed. Default now. */
  at?: Date;
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

/** Reads base64, or returns undefined when it isn't. */
function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** A secret's key as Standard Webhooks libraries read it: the base64 after `whsec_`, which may be left out. */
function secretKey(secret: unknown, where: string): Uint8Array<ArrayBuffer> {
  const key =
    typeof secret === "string"
      ? fromBase64(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret)
      : undefined;
  if (!key || key.length < MIN_SECRET_BYTES) {
    throw new OpentrailError(
      "CONFIG",
      `${where} needs a Standard Webhooks secret: whsec_ and at least ${MIN_SECRET_BYTES} bytes in base64. Make one with generateWebhookSecret().`,
    );
  }
  return key;
}

function secretKeys(
  secret: string | readonly (string | undefined)[] | undefined,
  where: string,
): Uint8Array<ArrayBuffer>[] {
  if (secret === undefined || secret === "") throw notSet(`${where} secret`);
  const list: unknown[] =
    typeof secret === "string" ? [secret] : Array.isArray(secret) ? givenSecrets(secret, where) : [];
  if (list.length === 0) throw new OpentrailError("CONFIG", `${where} needs a secret.`);
  return list.map((s) => secretKey(s, where));
}

/** Makes a Standard Webhooks secret: `whsec_` and 32 random bytes in base64. */
export function generateWebhookSecret(): string {
  return SECRET_PREFIX + toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

/** The `webhook-signature` value: `v1,<base64>` for each key, split by spaces. */
async function signatures(
  keys: readonly Uint8Array<ArrayBuffer>[],
  id: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const content = encoder.encode(`${id}.${timestamp}.${body}`);
  const out: string[] = [];
  for (const raw of keys) {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    out.push(`v1,${toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, content)))}`);
  }
  return out.join(" ");
}

/**
 * Signs a request the Standard Webhooks way, as the webhook sink does: an
 * HMAC-SHA256 of `<id>.<timestamp>.<body>` with each secret. Returns the
 * `webhook-id`, `webhook-timestamp` and `webhook-signature` headers.
 */
export async function signWebhook(input: SignWebhookInput): Promise<WebhookHeaders> {
  const keys = secretKeys(input.secret, "signWebhook()");
  if (typeof input.id !== "string" || input.id.length === 0) {
    throw new OpentrailError("VALIDATION", "signWebhook() needs an id.");
  }
  const timestamp = String(Math.floor((input.at ?? new Date()).getTime() / 1000));
  return {
    [WEBHOOK_ID_HEADER]: input.id,
    [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
    [WEBHOOK_SIGNATURE_HEADER]: await signatures(keys, input.id, timestamp, input.body),
  };
}

/**
 * A batch's `webhook-id`, made from the sink's id and its events' ids: a
 * batch sent again keeps it, and any other batch gets another.
 */
async function batchId(sinkId: string, events: readonly AuditEvent[]): Promise<string> {
  const text = `${sinkId}\n${events.map((e) => e.id).join("\n")}`;
  return `msg_${hex(await crypto.subtle.digest("SHA-256", encoder.encode(text))).slice(0, 32)}`;
}

function toWire(event: AuditEvent): WebhookEvent {
  return { ...event, occurredAt: event.occurredAt.toISOString() } as WebhookEvent;
}

/**
 * Sends events to a URL, in batches, after they commit. Each request is a
 * POST with a JSON body `{ "events": [...] }`, oldest first, and follows
 * Standard Webhooks: a `webhook-id` that stays the same when a batch is sent
 * again, a `webhook-timestamp`, and, with a `secret`, a `webhook-signature`.
 * Any answer other than 2xx is a failure: the batch is sent again later, and
 * later events wait behind it. A 4xx that refuses the events themselves
 * (such as 400, 413 or 422) refuses them for good; 401, 403, 404, 408, 409,
 * 425 and 429 are retried. Redirects aren't followed. Events can arrive more
 * than once, so the receiver should skip ids it has already seen.
 *
 * ```ts
 * const audit = opentrail({
 *   database: drizzleAdapter(db),
 *   plugins: [webhookSink({ url: "https://siem.example.com/opentrail", secret: process.env.WEBHOOK_SECRET })],
 * });
 * audit.startDelivery();
 * ```
 */
export function webhookSink(options: WebhookSinkOptions): OpentrailPlugin {
  return sinkUnlessBuilding(options.id ?? "webhook", () => createSink(options));
}

function createSink(options: WebhookSinkOptions): OpentrailPlugin {
  refuseUnset(options, ["url"], "webhookSink()");
  const url = String(options.url);
  if (!/^https?:\/\//.test(url)) throw new OpentrailError("CONFIG", `webhookSink() needs an http or https URL.`);
  const keys = "secret" in options ? secretKeys(options.secret, "webhookSink()") : undefined;
  const timeout = parseDuration(options.timeout ?? "10s", "timeout");
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== "function") throw new OpentrailError("CONFIG", "webhookSink() needs fetch. Pass `fetch`.");
  const { format } = options;
  const wire = format ? (event: AuditEvent) => format.format(event) : toWire;
  // CloudEvents' batch mode: a bare array with its own media type.
  const batch = format?.id === "cloudevents";
  const contentType = batch ? "application/cloudevents-batch+json" : "application/json";
  const id = options.id ?? "webhook";

  return {
    id,
    sink: {
      batchSize: options.batchSize ?? 100,
      // Every request has its own limit, `timeout`.
      timeout: 0,
      startFrom: options.startFrom,
      retry: options.retry,
      onRejected: options.onRejected,
      async send(events, { attempt }) {
        const body = JSON.stringify(batch ? events.map(wire) : { events: events.map(wire) });
        const extra = typeof options.headers === "function" ? await options.headers() : (options.headers ?? {});
        // The sink's own headers replace the user's, whatever case the user wrote them in.
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(extra)) {
          if (!OWN_HEADERS.has(name.toLowerCase())) headers[name] = value;
        }
        headers["content-type"] = contentType;
        headers[ATTEMPT_HEADER] = String(attempt);
        const messageId = await batchId(id, events);
        const timestamp = String(Math.floor(Date.now() / 1000));
        headers[WEBHOOK_ID_HEADER] = messageId;
        headers[WEBHOOK_TIMESTAMP_HEADER] = timestamp;
        if (keys) headers[WEBHOOK_SIGNATURE_HEADER] = await signatures(keys, messageId, timestamp, body);
        const response = await send(url, {
          ...NO_REDIRECT,
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(timeout),
        });
        // Free the connection; the answer's body isn't used.
        await response.body?.cancel().catch(() => {});
        if (response.ok) return;
        throw httpError(response, answered("The webhook", response));
      },
    },
  };
}

export interface VerifyWebhookOptions {
  /** The secret, or a list while you change it (any one may match). An error when it is `undefined`. */
  secret: string | readonly (string | undefined)[] | undefined;
  /** Refuses requests signed longer ago than this, or as far ahead, against replays. Default `"5m"`. */
  tolerance?: Duration;
  /** The time to check against. Default now. */
  now?: Date;
}

/** A request's headers: `request.headers` in a fetch handler, or `req.headers` in Node. */
export type WebhookRequestHeaders = Headers | Record<string, string | readonly string[] | undefined>;

function readHeader(headers: WebhookRequestHeaders, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers as Record<string, string | readonly string[] | undefined>)) {
    if (key.toLowerCase() === name) return typeof value === "string" ? value : value?.join(" ");
  }
  return undefined;
}

function parseBody<E>(id: string, body: string): VerifiedWebhook<E> | null {
  try {
    const parsed = JSON.parse(body) as JsonObject | unknown[] | null;
    if (Array.isArray(parsed)) return { id, events: parsed as E[] };
    if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.events)) return null;
    return { id, events: parsed.events as unknown as E[] };
  } catch {
    return null;
  }
}

/**
 * Checks a webhook request the Standard Webhooks way and returns its id and
 * events, or `null` when its signature is missing, wrong or too old. Pass
 * the raw body text, before any JSON parsing, and the request's headers. A
 * CloudEvents batch (a bare array) comes back as `{ id, events }` too.
 *
 * ```ts
 * const body = await request.text();
 * const payload = await verifyWebhook(body, request.headers, { secret });
 * if (!payload) return new Response("Bad signature", { status: 401 });
 * for (const event of payload.events) if (!(await seen(event.id))) await store(event);
 * ```
 */
export async function verifyWebhook<E = WebhookEvent>(
  body: string,
  headers: WebhookRequestHeaders,
  options: VerifyWebhookOptions,
): Promise<VerifiedWebhook<E> | null> {
  const keys = secretKeys(options.secret, "verifyWebhook()");
  if (typeof headers !== "object" || headers === null) {
    throw new OpentrailError(
      "VALIDATION",
      "verifyWebhook() takes the request's headers, such as request.headers: Standard Webhooks signs with three of them.",
    );
  }
  const tolerance = parseDuration(options.tolerance ?? "5m", "tolerance");
  const id = readHeader(headers, WEBHOOK_ID_HEADER);
  const timestamp = readHeader(headers, WEBHOOK_TIMESTAMP_HEADER);
  const signature = readHeader(headers, WEBHOOK_SIGNATURE_HEADER);
  if (!id || !signature || !timestamp || !/^\d{1,15}$/.test(timestamp)) return null;
  const now = (options.now ?? new Date()).getTime();
  if (Math.abs(now - Number(timestamp) * 1000) > tolerance) return null;
  const macs: Uint8Array<ArrayBuffer>[] = [];
  for (const part of signature.split(" ")) {
    const comma = part.indexOf(",");
    if (comma < 0 || part.slice(0, comma) !== "v1") continue;
    const mac = fromBase64(part.slice(comma + 1));
    if (mac?.length === 32) macs.push(mac);
  }
  const content = encoder.encode(`${id}.${timestamp}.${body}`);
  for (const raw of keys) {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    for (const mac of macs) {
      // crypto.subtle.verify compares in constant time.
      if (await crypto.subtle.verify("HMAC", key, mac, content)) return parseBody<E>(id, body);
    }
  }
  return null;
}
