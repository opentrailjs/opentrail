import { rejected } from "./delivery-errors";

// Shared by the HTTP sinks (webhook, Datadog, Splunk, S3): how they read an
// answer other than 2xx.

/**
 * fetch options for every sink request. Redirects are never followed: on a
 * 301 or 302 fetch would turn the POST into a GET without the body and count
 * the batch as sent, and on a 307 or 308 it would send the API key to another
 * host.
 */
export const NO_REDIRECT = { redirect: "manual" } as const;

/**
 * 4xx answers that say the setup is wrong (keys, url) or to try later, not
 * that these events can never be taken. They are retried, so fixing the
 * setup sends every event; refusing them for good would drop them all.
 */
const RETRIED = new Set([401, 403, 404, 405, 407, 408, 409, 410, 425, 429]);

/** Whether an answer's status refuses the events themselves, for good. */
export function refusedForGood(status: number): boolean {
  return status >= 400 && status < 500 && !RETRIED.has(status);
}

/** A redirect, which runtimes report as a 3xx or, in browsers, as an opaque answer with status 0. */
export function isRedirect(response: Response): boolean {
  return (
    response.type === "opaqueredirect" || response.status === 0 || (response.status >= 300 && response.status < 400)
  );
}

/** "`who` answered 503.", or for a redirect, where it points and what to do. */
export function answered(who: string, response: Response): string {
  if (!isRedirect(response)) return `${who} answered ${response.status}.`;
  const to = response.headers.get("location");
  return `${who} answered ${response.status || "with a redirect"}${to ? ` to ${to}` : ""}. Redirects aren't followed: update the url.`;
}

/** Milliseconds to wait from a Retry-After header, in seconds or as an HTTP date. */
export function retryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * The error a sink throws for an answer other than 2xx: a refusal for good
 * when `permanent`, otherwise a retry, with `retryAfter` (ms) from a 429 or
 * 503's Retry-After header.
 */
export function httpError(response: Response, message: string, permanent = refusedForGood(response.status)): Error {
  if (permanent) return rejected(message);
  const error: Error & { retryAfter?: number } = new Error(message);
  if (response.status === 429 || response.status === 503) {
    const wait = retryAfter(response.headers.get("retry-after"));
    if (wait !== undefined) error.retryAfter = wait;
  }
  return error;
}
