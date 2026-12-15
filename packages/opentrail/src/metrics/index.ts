// Delivery numbers as OpenTelemetry metrics. Takes a Meter from your own
// @opentelemetry/api setup, so Opentrail adds no dependency of its own.
import type { DeliveryReport } from "../delivery";
import type { DeliveryHealth, DeliveryHealthOptions } from "../delivery-health";

type Attributes = Record<string, string>;

/** The parts of an OpenTelemetry `Meter` this uses. `metrics.getMeter("opentrail")` fits. */
export interface MeterLike {
  createCounter(name: string, options?: { description?: string; unit?: string }): CounterLike;
  createObservableGauge(name: string, options?: { description?: string; unit?: string }): ObservableLike;
  addBatchObservableCallback(callback: BatchCallback, observables: ObservableLike[]): void;
  removeBatchObservableCallback(callback: BatchCallback, observables: ObservableLike[]): void;
}

export interface CounterLike {
  add(value: number, attributes?: Attributes): void;
}

// biome-ignore lint/suspicious/noEmptyInterface: stands for an OpenTelemetry observable, which has no methods used here.
export interface ObservableLike {}

export interface BatchResultLike {
  observe(observable: ObservableLike, value: number, attributes?: Attributes): void;
}

export type BatchCallback = (result: BatchResultLike) => void | Promise<void>;

export interface DeliveryMetricsOptions extends DeliveryHealthOptions {
  meter: MeterLike;
  /** Metric names start with this. Default `"opentrail.delivery"`. */
  prefix?: string;
}

export interface DeliveryMetrics {
  /** Pass to `startDelivery({ onReport })`, or call with a `deliver()` report, to count sends, failures and skips. */
  record(report: DeliveryReport): void;
  /** Stops reading delivery health when metrics are collected. */
  stop(): void;
}

/**
 * Reports delivery as OpenTelemetry metrics, one series per sink (attribute `sink`):
 *
 * - `opentrail.delivery.lag` (gauge, seconds): age of the oldest event not sent yet.
 * - `opentrail.delivery.pending` (gauge): events waiting, up to `maxPending`.
 * - `opentrail.delivery.failures` (gauge): failed tries in a row.
 * - `opentrail.delivery.sent` (counter): events sent, from `record`.
 * - `opentrail.delivery.errors` (counter): failed tries, from `record`.
 * - `opentrail.delivery.skipped` (counter): events a sink passed over, with `onRejected: "skip"`, from `record`.
 *
 * The gauges read `audit.deliveryHealth()` each time metrics are collected,
 * so any process can export them, not only the one that delivers.
 *
 * ```ts
 * import { metrics } from "@opentelemetry/api";
 * import { deliveryMetrics } from "opentrail/metrics";
 *
 * const delivery = deliveryMetrics(audit, { meter: metrics.getMeter("opentrail") });
 * audit.startDelivery({ onReport: delivery.record });
 * ```
 */
export function deliveryMetrics(
  audit: { deliveryHealth(opts?: DeliveryHealthOptions): Promise<DeliveryHealth> },
  options: DeliveryMetricsOptions,
): DeliveryMetrics {
  const { meter, prefix = "opentrail.delivery", ...healthOptions } = options;
  const lag = meter.createObservableGauge(`${prefix}.lag`, {
    description: "Age of the oldest audit event a sink has not sent yet",
    unit: "s",
  });
  const pending = meter.createObservableGauge(`${prefix}.pending`, {
    description: "Audit events waiting to be sent to a sink",
    unit: "{event}",
  });
  const failures = meter.createObservableGauge(`${prefix}.failures`, {
    description: "Failed tries in a row for a sink",
    unit: "{try}",
  });
  const sent = meter.createCounter(`${prefix}.sent`, { description: "Audit events sent to a sink", unit: "{event}" });
  const errors = meter.createCounter(`${prefix}.errors`, {
    description: "Failed tries to send to a sink",
    unit: "{try}",
  });

  const skipped = meter.createCounter(`${prefix}.skipped`, {
    description: "Audit events a sink passed over because the receiver refused them for good",
    unit: "{event}",
  });

  const gauges = [lag, pending, failures];
  const callback: BatchCallback = async (result) => {
    const health = await audit.deliveryHealth(healthOptions);
    for (const s of health.sinks) {
      const attributes = { sink: s.id };
      result.observe(lag, s.lag / 1000, attributes);
      result.observe(pending, s.pending, attributes);
      result.observe(failures, s.failures, attributes);
    }
  };
  meter.addBatchObservableCallback(callback, gauges);

  return {
    record(report) {
      for (const s of report.sinks) {
        if (s.sent > 0) sent.add(s.sent, { sink: s.id });
        // A sink still waiting for its next try reports its last error, but made no new try.
        if (s.error !== undefined && !s.waiting) errors.add(1, { sink: s.id });
        if (s.skipped) skipped.add(s.skipped, { sink: s.id });
      }
    },
    stop() {
      meter.removeBatchObservableCallback(callback, gauges);
    },
  };
}
