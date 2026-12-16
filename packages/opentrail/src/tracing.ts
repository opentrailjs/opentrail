// Delivery spans for OpenTelemetry. Takes a Tracer from your own
// @opentelemetry/api setup, so Opentrail adds no dependency of its own.

/** The parts of an OpenTelemetry `Span` delivery uses. */
export interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException(exception: Error | string): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  end(): void;
}

/** The parts of an OpenTelemetry `Tracer` delivery uses. `trace.getTracer("opentrail")` fits. */
export interface TracerLike {
  startActiveSpan<F extends (span: SpanLike) => unknown>(
    name: string,
    options: { attributes?: Record<string, string | number | boolean> },
    fn: F,
  ): ReturnType<F>;
}

/** OpenTelemetry's `SpanStatusCode.ERROR`. */
export const SPAN_STATUS_ERROR = 2;
