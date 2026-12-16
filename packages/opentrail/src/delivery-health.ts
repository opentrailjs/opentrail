import { type DeliveryMark, unsentTest } from "./delivery";
import { parseDuration } from "./duration";
import { idTimestamp } from "./id";
import type { Duration, OpentrailSink } from "./plugin";
import type { OpentrailAdapter } from "./types";

export interface DeliveryHealthOptions {
  /** Only these sinks, by plugin id. Default: every sink. */
  sinks?: string[];
  /** A sink counts as behind when its oldest waiting event is older than this. Default `"1m"`. */
  behindAfter?: Duration;
  /**
   * Most waiting events counted per sink, to keep the check cheap. Above it,
   * `pending` stops at this number and `morePending` is `true`. The lag is
   * exact either way. Default 1000.
   */
  maxPending?: number;
}

/**
 * - `ok`: no failed tries, and nothing waiting longer than `behindAfter`.
 * - `behind`: sends work, but the oldest waiting event is older than `behindAfter`,
 *   plus the sink's `maxWait`.
 * - `failing`: the last try failed. `failures`, `lastError` and `retryAt` say more.
 */
export type SinkHealthStatus = "ok" | "behind" | "failing";

/** Where one sink stands, read from the delivery table and the event table. */
export interface SinkHealth {
  /** The plugin id. */
  id: string;
  status: SinkHealthStatus;
  /** `false` until the first `deliver()` for this sink. The numbers then show what its first run will send. */
  started: boolean;
  /** Events waiting to be sent, up to `maxPending`. */
  pending: number;
  /** `true` when more than `maxPending` events are waiting. */
  morePending: boolean;
  /** Milliseconds since the oldest waiting event was made. 0 when nothing is waiting. */
  lag: number;
  /** When the oldest waiting event was made. */
  oldestPendingAt?: Date;
  /** When the newest event sent so far was made. */
  sentUntil?: Date;
  /** Failed tries in a row. 0 after a batch goes through. */
  failures: number;
  /** The error from the last failed try, cut to 250 characters. */
  lastError?: string;
  /** When the next try is due, after a failure. */
  retryAt?: Date;
  /** When the delivery mark last changed: a batch sent, a try failed, or the sink set up. */
  updatedAt?: Date;
}

export interface DeliveryHealth {
  /** `true` when every sink is `ok`. */
  ok: boolean;
  checkedAt: Date;
  sinks: SinkHealth[];
}

export interface HealthSink {
  id: string;
  sink: OpentrailSink;
  mark: DeliveryMark | null;
}

const PAGE = 500;

/**
 * Counts what each sink still has to send, the way `deliver()` picks it: the
 * events above the sink's position that it hasn't sent. Reads only; it never
 * writes a mark.
 */
export async function readDeliveryHealth(
  adapter: Required<Pick<OpentrailAdapter, "readAfter">>,
  sinks: HealthSink[],
  opts: DeliveryHealthOptions = {},
): Promise<DeliveryHealth> {
  const behindAfter = parseDuration(opts.behindAfter ?? "1m", "deliveryHealth behindAfter");
  const maxPending = Math.max(1, Math.floor(opts.maxPending ?? 1000));
  const checkedAt = new Date();
  const now = checkedAt.getTime();
  const out: SinkHealth[] = [];

  for (const { id, sink, mark } of sinks) {
    // A sink that never ran starts as deliver() would set it up.
    const fresh = !mark;
    const position = mark?.position ?? null;
    const recent = mark?.recent ?? [];
    const unsent = unsentTest({ position, recent });
    let pending = 0;
    let morePending = false;
    let oldest: string | undefined;
    // A new sink that starts from now has nothing waiting yet.
    if (!(fresh && sink.startFrom === "now")) {
      let after = position ?? undefined;
      scan: for (;;) {
        const rows = await adapter.readAfter(after === undefined ? { limit: PAGE } : { after, limit: PAGE });
        for (const row of rows) {
          if (!unsent(row.id)) continue;
          if (pending >= maxPending) {
            morePending = true;
            break scan;
          }
          if (oldest === undefined || row.id < oldest) oldest = row.id;
          pending++;
        }
        const last = rows[rows.length - 1];
        if (!last || rows.length < PAGE) break;
        after = last.id;
      }
    }
    const oldestAt = oldest === undefined ? undefined : idTimestamp(oldest);
    const lag = oldestAt === undefined ? 0 : Math.max(0, now - oldestAt);
    const failures = mark?.attempts ?? 0;
    // A sink with maxWait holds a small batch that long on purpose.
    const held = parseDuration(sink.maxWait ?? 0, `Sink "${id}" maxWait`);
    const health: SinkHealth = {
      id,
      status: failures > 0 ? "failing" : lag > behindAfter + held ? "behind" : "ok",
      started: !fresh,
      pending,
      morePending,
      lag,
      failures,
    };
    if (oldestAt !== undefined) health.oldestPendingAt = new Date(oldestAt);
    // The newest event sent: the last one remembered, else the position.
    const newestSent = recent.length > 0 ? recent[recent.length - 1] : position;
    if (newestSent) health.sentUntil = new Date(idTimestamp(newestSent));
    if (mark?.lastError) health.lastError = mark.lastError;
    if (mark?.nextAttemptAt && failures > 0) health.retryAt = mark.nextAttemptAt;
    if (mark) health.updatedAt = mark.updatedAt;
    out.push(health);
  }
  return { ok: out.every((s) => s.status === "ok"), checkedAt, sinks: out };
}
