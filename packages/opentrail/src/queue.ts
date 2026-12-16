import type { OpentrailOptions } from "./opentrail";
import { CONTEXT_HEADER, type ContextBinding, type HeaderSource } from "./propagation";

/** The part of an audit instance the queue helpers need. */
export interface QueueAudit {
  withHeaders<T>(
    headers: HeaderSource | null | undefined,
    fn: () => T,
    opts?: { source?: string },
  ): Promise<Awaited<T>>;
  contextHeaders(opts?: ContextBinding): Promise<Record<typeof CONTEXT_HEADER, string>>;
  readonly options: OpentrailOptions;
}

/**
 * Returns a copy of `headers` with the current encrypted context header in it.
 * Any header with the same name, in any case, is replaced, so a job forwarded
 * from a worker carries the worker's context and never a stale or forged one.
 */
export function mergeContextHeader<H extends object>(headers: H | null | undefined, value: string): H {
  const out: Record<string, unknown> = {};
  if (headers) {
    for (const [key, v] of Object.entries(headers)) {
      if (key.toLowerCase() !== CONTEXT_HEADER) out[key] = v;
    }
  }
  out[CONTEXT_HEADER] = value;
  return out as H;
}

/**
 * Hands calls to a client in the order they were made, though each first waits
 * for its own async step, such as signing the context header, and those can
 * finish out of order. A call waits only until the one before it has been
 * handed over, not until the client has finished it. One that fails before it
 * is handed over doesn't hold up the next.
 */
export function inCallOrder(): <P, R>(prepare: Promise<P>, call: (prepared: P) => R) => Promise<Awaited<R>> {
  let previous: Promise<unknown> = Promise.resolve();
  return <P, R>(prepare: Promise<P>, call: (prepared: P) => R): Promise<Awaited<R>> => {
    // Handled below, once the calls before it are handed over; this keeps an early failure from counting as unhandled.
    prepare.catch(() => {});
    // Kept in an object, so the chain doesn't wait for a promise the client returns.
    const handed = previous.then(() => prepare).then((prepared) => ({ result: call(prepared) }));
    previous = handed.catch(() => {});
    return handed.then(({ result }) => result as Awaited<R>);
  };
}

export function warn(audit: QueueAudit, message: string, error: unknown): void {
  (audit.options.logger ?? console).warn(message, error);
}
