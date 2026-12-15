/** An error a sink throws when the receiver refused events for good, so sending them again won't help. */
export type RejectedError = Error & { permanent: true };

/**
 * Makes the error a sink throws when the receiver refused the events for
 * good: an HTTP 4xx other than 408 and 429, a message too large, an event the
 * receiver can't read. Delivery then finds the refused event and follows the
 * sink's `onRejected`. Any other error is retried.
 */
export function rejected(message: string, options?: ErrorOptions): RejectedError {
  return Object.assign(new Error(message, options), { permanent: true as const });
}

/** `true` for an error that says the receiver refused events for good. */
export function isRejected(error: unknown): error is RejectedError {
  return typeof error === "object" && error !== null && (error as { permanent?: unknown }).permanent === true;
}

/** The `retryAfter` (ms) a sink set on its error, for example from a Retry-After header. */
export function retryAfterOf(error: unknown): number | undefined {
  const value =
    typeof error === "object" && error !== null ? (error as { retryAfter?: unknown }).retryAfter : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
