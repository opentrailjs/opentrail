import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import { refuseUnset, sinkUnlessBuilding } from "../given";
import { answered, httpError, isRedirect, NO_REDIRECT } from "../http-sink";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import type { AuditEvent } from "../types";
import { verbOf } from "../verbs";

/** Most bytes the sink puts in one request by default. Splunk Cloud and older Splunk versions refuse larger ones. */
export const SPLUNK_DEFAULT_MAX_BYTES = 1_000_000;

/** Indexed fields: Splunk takes text or a list of texts for each. */
export type SplunkFields = Record<string, string | string[]>;

export interface SplunkSinkOptions {
  /** An HTTP Event Collector (HEC) token. */
  token: string | undefined;
  /**
   * Your HTTP Event Collector's address, such as
   * `"https://splunk.acme.com:8088"` or, on Splunk Cloud,
   * `"https://http-inputs-acme.splunkcloud.com"`. A path that already ends in
   * `/services/collector/event` works too.
   */
  url: string | URL;
  /** The index to write to. Default the token's default index. */
  index?: string;
  /** The event's `source`. Default `"opentrail"`. */
  source?: string;
  /**
   * The event's `sourcetype`. Default `"opentrail:audit"`, or
   * `"opentrail:<format id>"` with a `format`, such as `"opentrail:ocsf"`.
   */
  sourcetype?: string;
  /** The event's `host`. Default none, so Splunk uses the sender's address. */
  host?: string;
  /**
   * Indexed fields on every event, for fast `tstats` searches. Pass an object,
   * or a function that picks them for each event. Values are text or lists
   * of text.
   */
  fields?: SplunkFields | ((event: AuditEvent) => SplunkFields | undefined);
  /**
   * Sends each event in another shape, such as `ocsf()` from
   * `opentrail/formats`, as the whole event. Default Opentrail's own JSON
   * with Splunk's CIM field names on top.
   */
  format?: EventFormat;
  /**
   * Waits until Splunk confirms it has indexed each request (indexer
   * acknowledgment), so a batch counts as sent only once it is searchable.
   * Turn on "Enable indexer acknowledgement" on the token first. `true`, or
   * how long to wait and how often to ask. Default off.
   */
  ack?: boolean | { timeout?: Duration; interval?: Duration };
  /** The sink's id, which names its delivery mark. Default `"splunk"`. */
  id?: string;
  /** Events per batch. Default 1000. */
  batchSize?: number;
  /** Most bytes per request. A batch over it goes in several requests. Default 1,000,000. */
  maxBytes?: number;
  /** Where to start the first time: every stored event, or only new ones. Default `"beginning"`. */
  startFrom?: "beginning" | "now";
  /** Gives up on a request after this long and tries again later. Default `"10s"`. */
  timeout?: Duration;
  /** Waits between tries after a failure. Default 1s, doubling up to 5m. */
  retry?: { base?: Duration; max?: Duration };
  /**
   * What to do with an event the receiver refuses for good. `"stop"`, the
   * default, keeps trying it and holds the events after it; `"skip"` keeps a
   * dead letter (see `audit.deadLetters()`) and goes on.
   */
  onRejected?: "stop" | "skip";
  /** The fetch to use, for example one that trusts your Splunk's own certificate. Default the global `fetch`. */
  fetch?: typeof fetch;
}

/** The event body without a `format`: Splunk CIM field names, and the whole event under `opentrail`. */
export interface SplunkAuditEvent {
  message: string;
  /** The CIM Change action, from the action's last word. Left out when the last word isn't one of these. */
  action?: "created" | "read" | "updated" | "deleted";
  status: "success" | "failure";
  /** The person: the user, or the user an agent or admin acted for. */
  user?: string;
  src?: string;
  http_user_agent?: string;
  object?: string;
  object_id?: string;
  object_category?: string;
  vendor_product: "Opentrail";
  opentrail: Omit<AuditEvent, "occurredAt"> & { occurredAt: string };
}

/** One event as the sink sends it to the HTTP Event Collector. */
export interface SplunkHecEvent {
  /** When the event happened, in seconds, with milliseconds after the point. */
  time: number;
  host?: string;
  source: string;
  sourcetype: string;
  index?: string;
  event: unknown;
  fields?: SplunkFields;
}

const CIM_ACTIONS = { 1: "created", 2: "read", 3: "updated", 4: "deleted" } as const;

function summary(event: AuditEvent): string {
  const target = event.target ? ` on ${event.target.type} ${event.target.id}` : "";
  return `${event.action} by ${event.actor.type} ${event.actor.id}${target}`;
}

/** Turns one event into the body Splunk stores, with CIM field names so Enterprise Security and the Change data model work on it. */
export function toSplunkAuditEvent(event: AuditEvent): SplunkAuditEvent {
  const { actor, target, context } = event;
  const userId = actor.type === "user" ? actor.id : actor.onBehalfOf;
  const verb = verbOf(event.action);
  const action = verb && CIM_ACTIONS[verb];
  const fields: Omit<SplunkAuditEvent, "opentrail"> = {
    message: summary(event),
    status: event.outcome,
    vendor_product: "Opentrail",
  };
  if (action) fields.action = action;
  if (userId) fields.user = userId;
  if (context?.ip) fields.src = context.ip;
  if (context?.userAgent) fields.http_user_agent = context.userAgent;
  if (target) {
    fields.object = target.name ?? target.id;
    fields.object_id = target.id;
    fields.object_category = target.type;
  }
  // The whole event last, so the CIM fields read first in Splunk.
  return { ...fields, opentrail: { ...event, occurredAt: event.occurredAt.toISOString() } };
}

/** Turns one event into what the sink sends to the HTTP Event Collector. */
export function toSplunkEvent(
  event: AuditEvent,
  options: Pick<SplunkSinkOptions, "index" | "source" | "sourcetype" | "host" | "fields" | "format"> = {},
): SplunkHecEvent {
  const hec: SplunkHecEvent = {
    time: event.occurredAt.getTime() / 1000,
    source: options.source ?? "opentrail",
    sourcetype: options.sourcetype ?? (options.format ? `opentrail:${options.format.id}` : "opentrail:audit"),
    event: options.format ? options.format.format(event) : toSplunkAuditEvent(event),
  };
  if (options.host) hec.host = options.host;
  if (options.index) hec.index = options.index;
  const fields = typeof options.fields === "function" ? options.fields(event) : options.fields;
  if (fields && Object.keys(fields).length > 0) hec.fields = fields;
  return hec;
}

const encoder = new TextEncoder();

/** Splits events into request bodies of at most `max` bytes each. Splunk reads events one after another, so they are joined by new lines. */
function bodies(events: string[], max: number): string[] {
  const out: string[] = [];
  let part: string[] = [];
  let size = 0;
  for (const event of events) {
    const bytes = encoder.encode(event).length + 1;
    if (part.length > 0 && size + bytes > max) {
      out.push(part.join("\n"));
      part = [];
      size = 0;
    }
    part.push(event);
    size += bytes;
  }
  if (part.length > 0) out.push(part.join("\n"));
  return out;
}

/** The event and acknowledgment endpoints for an HEC address. */
function endpoints(input: string | URL): { event: string; ack: string } {
  let url: URL;
  try {
    url = new URL(String(input));
  } catch {
    throw new OpentrailError("CONFIG", "splunkSink() needs a url such as https://splunk.acme.com:8088.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OpentrailError("CONFIG", "splunkSink() needs an http or https URL.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  const at = path.indexOf("/services/collector");
  const base = `${url.origin}${at >= 0 ? path.slice(0, at) : path}/services/collector`;
  return { event: `${base}/event`, ack: `${base}/ack` };
}

/** HEC codes that refuse the events themselves: invalid data, a missing or blank event, bad indexed fields. */
const INVALID_EVENT_CODES = new Set([6, 12, 13, 15]);

/**
 * Explains a refusal in plain words, with Splunk's own reason. On the event
 * endpoint, invalid events and a request too large are refused for good; a
 * wrong token, index or acknowledgment setting is retried until it is fixed.
 */
/** Every Set-Cookie header of a response, one string each. */
function setCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  // An older fetch joins them with commas; a date's comma is followed by a day, not a name and "=".
  const joined = headers.get("set-cookie");
  return joined ? joined.split(/,(?=\s*[^;,=\s]+=)/) : [];
}

/** Keeps the cookies a response sets, and forgets those it ends. */
function keepCookies(cookies: Map<string, string>, headers: Headers): void {
  for (const line of setCookies(headers)) {
    const [pair = "", ...attributes] = line.split(";");
    const at = pair.indexOf("=");
    if (at < 1) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    const ended = attributes.some((a) => {
      const [key = "", given = ""] = a.split("=").map((x) => x.trim());
      if (/^max-age$/i.test(key)) return Number(given) <= 0;
      if (/^expires$/i.test(key)) return Date.parse(given) <= Date.now();
      return false;
    });
    if (ended || value === "") cookies.delete(name);
    else cookies.set(name, value);
  }
}

async function refusal(response: Response, events: boolean): Promise<Error> {
  if (isRedirect(response)) {
    await response.body?.cancel().catch(() => {});
    return httpError(response, answered("Splunk", response));
  }
  let reason = "";
  let code: number | undefined;
  try {
    const body = (await response.json()) as { text?: unknown; code?: unknown };
    if (typeof body.text === "string") reason = body.text;
    if (typeof body.code === "number") code = body.code;
  } catch {
    // Not Splunk's JSON, such as a proxy's page.
  }
  const said = reason ? `: ${reason}${code === undefined ? "" : ` (code ${code})`}` : "";
  const why =
    response.status === 401 || response.status === 403
      ? " Check the token, and that it is turned on."
      : code === 7
        ? " Check the index, and that the token may write to it."
        : code === 10 || code === 11 || code === 14
          ? " Indexer acknowledgment must be on for the token when `ack` is set, and off when it isn't."
          : response.status === 413
            ? " The request was too large. Lower `maxBytes`."
            : "";
  const permanent =
    events &&
    (response.status === 413 || (response.status === 400 && code !== undefined && INVALID_EVENT_CODES.has(code)));
  return httpError(response, `Splunk answered ${response.status}${said}.${why}`, permanent);
}

/**
 * Sends events to Splunk through the HTTP Event Collector, after they commit.
 * Each event carries Splunk's CIM field names (`action`, `status`, `user`,
 * `src`, `object`, `object_id`, `object_category`), so the Change data model
 * and Enterprise Security searches work on it, and the whole event under
 * `opentrail`. With a `format`, the formatted event is sent as it is. Any
 * answer other than 2xx is a failure, and the batch is sent again later,
 * except invalid events and requests too large, which are refused for good.
 * Redirects aren't followed.
 *
 * ```ts
 * const audit = opentrail({
 *   database: drizzleAdapter(db),
 *   plugins: [splunkSink({ url: "https://splunk.acme.com:8088", token: process.env.SPLUNK_HEC_TOKEN, index: "audit" })],
 * });
 * audit.startDelivery();
 * ```
 */
export function splunkSink(options: SplunkSinkOptions): OpentrailPlugin {
  return sinkUnlessBuilding(options.id ?? "splunk", () => createSink(options));
}

function createSink(options: SplunkSinkOptions): OpentrailPlugin {
  refuseUnset(options, ["token", "url"], "splunkSink()");
  if (typeof options.token !== "string" || options.token.length === 0) {
    throw new OpentrailError("CONFIG", "splunkSink() needs a token, from an HTTP Event Collector input.");
  }
  if (options.url === undefined) {
    throw new OpentrailError("CONFIG", "splunkSink() needs a url such as https://splunk.acme.com:8088.");
  }
  const url = endpoints(options.url);
  const batchSize = options.batchSize ?? 1000;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new OpentrailError("CONFIG", "splunkSink() batchSize must be a whole number of at least 1.");
  }
  const maxBytes = options.maxBytes ?? SPLUNK_DEFAULT_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new OpentrailError("CONFIG", "splunkSink() maxBytes must be a whole number of at least 1.");
  }
  const timeout = parseDuration(options.timeout ?? "10s", "timeout");
  const ack = options.ack
    ? {
        timeout: parseDuration((options.ack === true ? undefined : options.ack.timeout) ?? "1m", "ack.timeout"),
        interval: parseDuration((options.ack === true ? undefined : options.ack.interval) ?? "1s", "ack.interval"),
      }
    : undefined;
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== "function") throw new OpentrailError("CONFIG", "splunkSink() needs fetch. Pass `fetch`.");
  if (ack && typeof globalThis.crypto?.randomUUID !== "function") {
    throw new OpentrailError("CONFIG", "splunkSink() with `ack` needs crypto.randomUUID().");
  }
  // Acknowledgments belong to a channel: one per sink, for as long as it runs.
  const channel = ack ? globalThis.crypto.randomUUID() : undefined;
  const headers: Record<string, string> = {
    authorization: `Splunk ${options.token}`,
    "content-type": "application/json",
  };
  if (channel) headers["x-splunk-request-channel"] = channel;
  // Behind a load balancer, Splunk Cloud's included, only the indexer that took
  // a request can confirm it. The load balancer names that indexer in a cookie:
  // sending its cookies back takes the ack questions to it.
  const cookies = new Map<string, string>();

  async function post(to: string, body: string): Promise<Response> {
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await send(to, {
      ...NO_REDIRECT,
      method: "POST",
      headers: cookie ? { ...headers, cookie } : headers,
      body,
      signal: AbortSignal.timeout(timeout),
    });
    keepCookies(cookies, response.headers);
    if (!response.ok) throw await refusal(response, to === url.event);
    return response;
  }

  /** Asks until Splunk says every request is indexed, or the wait runs out. */
  async function confirmed(ids: number[], wait: { timeout: number; interval: number }): Promise<void> {
    const pending = new Set(ids);
    const deadline = Date.now() + wait.timeout;
    while (pending.size > 0) {
      const response = await post(url.ack, JSON.stringify({ acks: [...pending] }));
      const answer = (await response.json().catch(() => ({}))) as { acks?: Record<string, unknown> };
      for (const id of [...pending]) if (answer.acks?.[String(id)] === true) pending.delete(id);
      if (pending.size === 0) return;
      if (Date.now() + wait.interval > deadline) {
        throw new Error(
          `Splunk didn't confirm ${pending.size === 1 ? "a request was" : `${pending.size} requests were`} indexed in time. The batch will be sent again.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, wait.interval));
    }
  }

  return {
    id: options.id ?? "splunk",
    sink: {
      batchSize,
      // Every request has its own limit, `timeout`.
      timeout: 0,
      startFrom: options.startFrom ?? "beginning",
      retry: options.retry,
      onRejected: options.onRejected,
      async send(events) {
        const lines = events.map((event) => JSON.stringify(toSplunkEvent(event, options)));
        const ids: number[] = [];
        for (const body of bodies(lines, maxBytes)) {
          const response = await post(url.event, body);
          if (!ack) {
            await response.body?.cancel().catch(() => {});
            continue;
          }
          const answer = (await response.json().catch(() => ({}))) as { ackId?: unknown };
          if (typeof answer.ackId !== "number") {
            throw new Error("Splunk sent no ackId. Turn on indexer acknowledgment for the token, or leave out `ack`.");
          }
          ids.push(answer.ackId);
        }
        if (ack && ids.length > 0) await confirmed(ids, ack);
      },
    },
  };
}
