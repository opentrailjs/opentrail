import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import { answered, httpError, NO_REDIRECT } from "../http-sink";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import { MIN_SECRET_LENGTH } from "../propagation";
import type { AuditEvent, JsonObject } from "../types";

/** The header that carries the signature: `t=<unix seconds>,v1=<hex HMAC-SHA256>`. */
export const SIGNATURE_HEADER = "opentrail-signature";
/** The header that says which try this is, from 1. */
export const ATTEMPT_HEADER = "opentrail-attempt";

/** The headers the sink sets itself, in lower case. */
const OWN_HEADERS = new Set(["content-type", ATTEMPT_HEADER, SIGNATURE_HEADER]);

/** An event as it arrives in a webhook: `occurredAt` is an ISO string. */
export type WebhookEvent = Omit<AuditEvent, "occurredAt"> & { occurredAt: string };

/**
 * The events of a webhook request, as `verifyWebhook` returns them. The body
 * is `{ "events": [...] }`; with a `format`, each event is in that format,
 * and with `cloudEvents()` the body is a bare JSON array (a CloudEvents batch).
 */
export interface WebhookPayload<E = WebhookEvent> {
  events: E[];
}

export interface WebhookSinkOptions {
  /** Where to POST each batch. */
  url: string | URL;
  /** The sink's id, which names its delivery mark. Default `"webhook"`. Give each webhook sink its own id. */
  id?: string;
  /**
   * Signs every request with HMAC-SHA256 in the `opentrail-signature` header,
   * so the receiver can check it came from you. At least 32 characters.
   */
  secret?: string;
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

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret: string, text: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return crypto.subtle.sign("HMAC", key, encoder.encode(text));
}

function checkSecret(secret: string, where: string): void {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new OpentrailError("CONFIG", `${where} needs a secret of at least ${MIN_SECRET_LENGTH} characters.`);
  }
}

/** Signs a request body the way the webhook sink does. Returns the `opentrail-signature` header value. */
export async function signWebhook(body: string, secret: string, at: Date = new Date()): Promise<string> {
  checkSecret(secret, "signWebhook()");
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${hex(await hmac(secret, `${t}.${body}`))}`;
}

function toWire(event: AuditEvent): WebhookEvent {
  return { ...event, occurredAt: event.occurredAt.toISOString() } as WebhookEvent;
}

/**
 * Sends events to a URL, in batches, after they commit. Each request is a
 * POST with a JSON body `{ "events": [...] }`, oldest first. Any answer
 * other than 2xx is a failure: the batch is sent again later, and later
 * events wait behind it. A 4xx that refuses the events themselves (such as
 * 400, 413 or 422) refuses them for good; 401, 403, 404, 408, 409, 425 and
 * 429 are retried. Redirects aren't followed. Events can arrive more than
 * once, so the receiver should skip ids it has already seen.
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
  const url = String(options.url);
  if (!/^https?:\/\//.test(url)) throw new OpentrailError("CONFIG", `webhookSink() needs an http or https URL.`);
  if (options.secret !== undefined) checkSecret(options.secret, "webhookSink()");
  const timeout = parseDuration(options.timeout ?? "10s", "timeout");
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== "function") throw new OpentrailError("CONFIG", "webhookSink() needs fetch. Pass `fetch`.");
  const { format } = options;
  const wire = format ? (event: AuditEvent) => format.format(event) : toWire;
  // CloudEvents' batch mode: a bare array with its own media type.
  const batch = format?.id === "cloudevents";
  const contentType = batch ? "application/cloudevents-batch+json" : "application/json";

  return {
    id: options.id ?? "webhook",
    sink: {
      batchSize: options.batchSize ?? 100,
      startFrom: options.startFrom,
      retry: options.retry,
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
        if (options.secret !== undefined) headers[SIGNATURE_HEADER] = await signWebhook(body, options.secret);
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
  /** The secret, or a list during a rotation (any one may match). */
  secret: string | readonly string[];
  /** Refuses signatures older than this, against replays. Default `"5m"`. */
  tolerance?: Duration;
  /** The time to check against. Default now. */
  now?: Date;
}

/**
 * Checks a webhook request's signature and returns its events, or `null`
 * when the signature is missing, wrong or too old. Pass the raw body text,
 * before any JSON parsing. A CloudEvents batch (a bare array) comes back as
 * `{ events }` too.
 *
 * ```ts
 * const body = await request.text();
 * const payload = await verifyWebhook(body, request.headers.get("opentrail-signature"), { secret });
 * if (!payload) return new Response("Bad signature", { status: 401 });
 * for (const event of payload.events) if (!(await seen(event.id))) await store(event);
 * ```
 */
export async function verifyWebhook<E = WebhookEvent>(
  body: string,
  signature: string | null | undefined,
  options: VerifyWebhookOptions,
): Promise<WebhookPayload<E> | null> {
  const secrets = typeof options.secret === "string" ? [options.secret] : [...options.secret];
  if (secrets.length === 0) throw new OpentrailError("CONFIG", "verifyWebhook() needs a secret.");
  for (const s of secrets) checkSecret(s, "verifyWebhook()");
  if (!signature) return null;
  const parts = new Map(
    signature.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as const;
    }),
  );
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return null;
  const tolerance = parseDuration(options.tolerance ?? "5m", "tolerance");
  const now = (options.now ?? new Date()).getTime();
  if (Math.abs(now - t * 1000) > tolerance) return null;
  const mac = new Uint8Array(v1.match(/../g)?.map((b) => Number.parseInt(b, 16)) ?? []);
  for (const s of secrets) {
    const key = await crypto.subtle.importKey("raw", encoder.encode(s), { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    // crypto.subtle.verify compares in constant time.
    if (await crypto.subtle.verify("HMAC", key, mac, encoder.encode(`${t}.${body}`))) {
      try {
        const parsed = JSON.parse(body) as JsonObject | unknown[];
        if (Array.isArray(parsed)) return { events: parsed as E[] };
        return Array.isArray(parsed.events) ? (parsed as unknown as WebhookPayload<E>) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}
