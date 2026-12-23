import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import { refuseUnset, sinkUnlessBuilding } from "../given";
import { answered, httpError, NO_REDIRECT } from "../http-sink";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import type { AuditEvent } from "../types";

/** Datadog takes at most this many logs per request. */
export const DATADOG_MAX_BATCH = 1000;
/** Datadog takes at most this many bytes per request, before compression. */
export const DATADOG_MAX_BYTES = 5_000_000;

export interface DatadogSinkOptions {
  /** A Datadog API key (not an application key). */
  apiKey: string | undefined;
  /**
   * Your Datadog site, as in the address you sign in at: `"datadoghq.com"`
   * (US1), `"us3.datadoghq.com"`, `"us5.datadoghq.com"`, `"datadoghq.eu"`,
   * `"ap1.datadoghq.com"`, `"ap2.datadoghq.com"`, `"ddog-gov.com"` and so on.
   * Default `"datadoghq.com"`.
   */
  site?: string;
  /** Sends to this URL instead of the site's log intake, such as a proxy or an Agent. */
  url?: string | URL;
  /** The log's `service`. Default `"opentrail"`. */
  service?: string;
  /** The log's `ddsource`. Default `"opentrail"`. */
  source?: string;
  /** The log's `hostname`. Default none. */
  hostname?: string;
  /** Tags on every log, such as `["env:prod", "team:billing"]`. */
  tags?: readonly string[];
  /**
   * Also writes each event in another shape, such as `ocsf()` from
   * `opentrail/formats`, under the format's id (`ocsf`, `cloudevents`).
   * Default Opentrail's own JSON, under `opentrail`.
   */
  format?: EventFormat;
  /** The sink's id, which names its delivery mark. Default `"datadog"`. */
  id?: string;
  /** Logs per request, at most 1000. Default 1000. */
  batchSize?: number;
  /** Compresses each request with gzip. Default `true`. */
  compress?: boolean;
  /**
   * Where to start the first time. Default `"now"`, because Datadog drops
   * logs more than 18 hours old. Use an S3 archive for the full history.
   */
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
  /** The fetch to use. Default the global `fetch`. */
  fetch?: typeof fetch;
}

/** One log as the sink sends it. */
export interface DatadogLog {
  ddsource: string;
  service: string;
  ddtags?: string;
  hostname?: string;
  message: string;
  /** When the event happened, in milliseconds. */
  timestamp: number;
  status: "info" | "warn";
  evt: { name: string; outcome: "success" | "failure" };
  usr?: { id: string; name?: string };
  network?: { client: { ip: string } };
  http?: { useragent: string };
  [key: string]: unknown;
}

function summary(event: AuditEvent): string {
  const target = event.target ? ` on ${event.target.type} ${event.target.id}` : "";
  return `${event.action} by ${event.actor.type} ${event.actor.id}${target}`;
}

/** Turns one event into a Datadog log, with Datadog's standard attributes so Cloud SIEM rules and facets work. */
export function toDatadogLog(
  event: AuditEvent,
  options: Pick<DatadogSinkOptions, "service" | "source" | "hostname" | "tags" | "format"> = {},
): DatadogLog {
  const { actor, context } = event;
  // usr is the person: the user, or the user an agent or admin acted for.
  const userId = actor.type === "user" ? actor.id : actor.onBehalfOf;
  const log: DatadogLog = {
    ddsource: options.source ?? "opentrail",
    service: options.service ?? "opentrail",
    message: summary(event),
    timestamp: event.occurredAt.getTime(),
    status: event.outcome === "failure" ? "warn" : "info",
    evt: { name: event.action, outcome: event.outcome },
  };
  if (options.tags?.length) log.ddtags = options.tags.join(",");
  if (options.hostname) log.hostname = options.hostname;
  if (userId) log.usr = actor.type === "user" && actor.name ? { id: userId, name: actor.name } : { id: userId };
  if (context?.ip) log.network = { client: { ip: context.ip } };
  if (context?.userAgent) log.http = { useragent: context.userAgent };
  if (options.format) log[options.format.id] = options.format.format(event);
  else log.opentrail = { ...event, occurredAt: event.occurredAt.toISOString() };
  return log;
}

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

const encoder = new TextEncoder();

/** Splits logs into request bodies of at most `max` bytes each. */
function bodies(logs: string[], max: number): string[] {
  const out: string[] = [];
  let part: string[] = [];
  let size = 2;
  for (const log of logs) {
    const bytes = encoder.encode(log).length + 1;
    if (part.length > 0 && size + bytes > max) {
      out.push(`[${part.join(",")}]`);
      part = [];
      size = 2;
    }
    part.push(log);
    size += bytes;
  }
  if (part.length > 0) out.push(`[${part.join(",")}]`);
  return out;
}

const SITE = /^[a-z0-9]+([.-][a-z0-9]+)*\.[a-z]{2,}$/;

/**
 * Sends events to Datadog as logs, after they commit. Each log carries
 * Datadog's standard attributes (`evt.name`, `evt.outcome`, `usr.id`,
 * `network.client.ip`, `http.useragent`), so Cloud SIEM rules and log facets
 * work on it, and the whole event under `opentrail` (or under the format's
 * id). Any answer other than 2xx is a failure, and the batch is sent again
 * later, except 400 and 413, which refuse the events for good. Redirects
 * aren't followed.
 *
 * ```ts
 * const audit = opentrail({
 *   database: drizzleAdapter(db),
 *   plugins: [datadogSink({ apiKey: process.env.DD_API_KEY, site: "datadoghq.eu", tags: ["env:prod"] })],
 * });
 * audit.startDelivery();
 * ```
 */
export function datadogSink(options: DatadogSinkOptions): OpentrailPlugin {
  return sinkUnlessBuilding(options.id ?? "datadog", () => createSink(options));
}

function createSink(options: DatadogSinkOptions): OpentrailPlugin {
  refuseUnset(options, ["apiKey"], "datadogSink()");
  const { apiKey } = options;
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    throw new OpentrailError("CONFIG", "datadogSink() needs an apiKey.");
  }
  const site = options.site ?? "datadoghq.com";
  if (options.url === undefined && !SITE.test(site)) {
    throw new OpentrailError("CONFIG", `datadogSink() needs a site such as datadoghq.com or datadoghq.eu.`);
  }
  const url = String(options.url ?? `https://http-intake.logs.${site}/api/v2/logs`);
  if (!/^https?:\/\//.test(url)) throw new OpentrailError("CONFIG", "datadogSink() needs an http or https URL.");
  const batchSize = options.batchSize ?? DATADOG_MAX_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > DATADOG_MAX_BATCH) {
    throw new OpentrailError("CONFIG", `datadogSink() batchSize must be from 1 to ${DATADOG_MAX_BATCH}.`);
  }
  const compress = options.compress ?? true;
  if (compress && typeof CompressionStream !== "function") {
    throw new OpentrailError("CONFIG", "This runtime has no CompressionStream. Pass `compress: false`.");
  }
  const timeout = parseDuration(options.timeout ?? "10s", "timeout");
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== "function") throw new OpentrailError("CONFIG", "datadogSink() needs fetch. Pass `fetch`.");

  return {
    id: options.id ?? "datadog",
    sink: {
      batchSize,
      // Every request has its own limit, `timeout`.
      timeout: 0,
      startFrom: options.startFrom ?? "now",
      retry: options.retry,
      onRejected: options.onRejected,
      async send(events) {
        const logs = events.map((event) => JSON.stringify(toDatadogLog(event, options)));
        for (const body of bodies(logs, DATADOG_MAX_BYTES)) {
          const headers: Record<string, string> = {
            "content-type": "application/json",
            "dd-api-key": apiKey,
          };
          if (compress) headers["content-encoding"] = "gzip";
          const response = await send(url, {
            ...NO_REDIRECT,
            method: "POST",
            headers,
            body: compress ? await gzip(body) : body,
            signal: AbortSignal.timeout(timeout),
          });
          await response.body?.cancel().catch(() => {});
          if (response.ok) continue;
          const why =
            response.status === 401 || response.status === 403
              ? " Check the API key and the site."
              : response.status === 413
                ? " The request was too large."
                : "";
          // Datadog refuses the logs themselves only with 400 (bad payload) and 413 (too large).
          const permanent = response.status === 400 || response.status === 413;
          throw httpError(response, `${answered("Datadog", response)}${why}`, permanent);
        }
      },
    },
  };
}
