import type { OpentrailOptions } from "./opentrail";
import { CONTEXT_HEADER, type HeaderSource } from "./propagation";

/** The part of an audit instance the queue helpers need. */
export interface QueueAudit {
  withHeaders<T>(
    headers: HeaderSource | null | undefined,
    fn: () => T,
    opts?: { source?: string },
  ): Promise<Awaited<T>>;
  contextHeaders(): Promise<Record<typeof CONTEXT_HEADER, string>>;
  readonly options: OpentrailOptions;
}

/**
 * Returns a copy of `headers` with the current signed context header in it.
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

export function warn(audit: QueueAudit, message: string, error: unknown): void {
  (audit.options.logger ?? console).warn(message, error);
}
