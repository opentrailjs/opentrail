import type { DeliveryHealth, DeliveryHealthOptions } from "./delivery-health";
import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import { idTimestamp, minIdAt } from "./id";
import type { Duration, Logger, OpentrailPlugin, OpentrailSink } from "./plugin";
import { fromStoredEvent } from "./stored";
import type { AuditEvent, OpentrailAdapter, StoredEvent } from "./types";

export interface DeliveryOptions {
  /** The delivery mark table. Default `audit_delivery`. */
  tableName?: string;
  /**
   * How far back each run looks again for events that committed late, for
   * example at the end of a long transaction. An event that commits later
   * than this after it was made is not sent. Default `"30s"`.
   */
  window?: Duration;
}

export interface DeliverOptions {
  /** Only these sinks, by plugin id. Default: every sink. */
  sinks?: string[];
  /** Most batches per sink in this call. Default 50. */
  maxBatches?: number;
  /** Try a failing sink now, without waiting for its next retry time. */
  force?: boolean;
}

/** How one sink did in a `deliver()` call. */
export interface SinkReport {
  /** The plugin id. */
  id: string;
  /** Events sent in this call. Events sent again after a late commit count too. */
  sent: number;
  /** `true` when nothing was left to send. */
  caughtUp: boolean;
  /** The error from `send`, when the last try failed. */
  error?: unknown;
  /** When the sink will be tried again, after a failure. */
  retryAt?: Date;
  /** `true` when the sink was skipped because its next try isn't due yet. `error` is then the last one, not a new one. */
  waiting?: boolean;
}

export interface DeliveryReport {
  sinks: SinkReport[];
}

export interface StartDeliveryOptions extends DeliverOptions {
  /** Time to wait after one run before the next. Default `"5s"`. */
  every?: Duration;
  /** Stops delivery when aborted, like calling `stop()`. */
  signal?: AbortSignal;
  /**
   * Called after each run with what every sink sent and whether it failed,
   * for example to count sends and failures in your metrics. An error it
   * throws is logged and delivery goes on.
   */
  onReport?: (report: DeliveryReport) => void | Promise<void>;
}

export interface DeliveryWorker {
  /** Stops after the run in progress, if any, and resolves once it has ended. */
  stop(): Promise<void>;
}

/** Ids remembered in the mark, at most. Above this, the oldest may be sent again. */
export const MAX_RECENT = 2000;
const DEFAULT_BATCH = 100;
const DEFAULT_MAX_BATCHES = 50;
const MAX_ERROR_LENGTH = 250;

/** The delivery mark row, as the core uses it. */
export interface DeliveryMark {
  sinkId: string;
  position: string | null;
  recent: string[];
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  updatedAt: Date;
}

interface Deps {
  adapter: OpentrailAdapter;
  plugins: readonly OpentrailPlugin[];
  tableName: string;
  window: number;
  logger: Logger;
  ensureInit(): Promise<void>;
  /** Turns stored rows into the events a sink gets. Default: `fromStoredEvent`. */
  toEvents?: (rows: StoredEvent[]) => Promise<AuditEvent[]>;
}

export function readMark(row: Record<string, unknown> | null, sinkId: string): DeliveryMark | null {
  if (!row) return null;
  let recent: unknown = row.recent;
  if (typeof recent === "string") recent = JSON.parse(recent);
  const date = (v: unknown) => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(v as string));
  return {
    sinkId,
    position: typeof row.position === "string" && row.position.length > 0 ? row.position : null,
    recent: Array.isArray(recent) ? recent.filter((r): r is string => typeof r === "string") : [],
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: date(row.nextAttemptAt),
    lastError: typeof row.lastError === "string" ? row.lastError : null,
    updatedAt: date(row.updatedAt) ?? new Date(0),
  };
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}

/**
 * Delivery with the event table as the outbox. For each sink it keeps a mark:
 * the highest id sent, plus the ids sent within the last `window`. Each run
 * reads from `window` before that position, skips what it already sent, and
 * sends the rest oldest first. Events that committed a little late, with an
 * id below the position, are picked up that way.
 */
export function createDelivery(deps: Deps) {
  const sinks = deps.plugins.filter((p): p is OpentrailPlugin & { sink: OpentrailSink } => Boolean(p.sink));
  let queue: Promise<unknown> = Promise.resolve();

  function requireAdapter() {
    const { adapter } = deps;
    if (!adapter.readAfter || !adapter.getRow || !adapter.upsertRow) {
      throw new OpentrailError(
        "CONFIG",
        `The ${adapter.id} adapter can't deliver events: it needs readAfter, getRow and upsertRow.`,
      );
    }
    return adapter as Required<Pick<OpentrailAdapter, "readAfter" | "getRow" | "upsertRow">> & OpentrailAdapter;
  }

  async function saveMark(mark: DeliveryMark): Promise<void> {
    const adapter = requireAdapter();
    await adapter.upsertRow(deps.tableName, { ...mark, recent: [...mark.recent] });
  }

  /** Ids of the events after `after`, at most MAX_RECENT of the newest. */
  async function idsSince(after: string): Promise<string[]> {
    const adapter = requireAdapter();
    const ids: string[] = [];
    let from = after;
    for (;;) {
      const rows = await adapter.readAfter({ after: from, limit: 500 });
      for (const row of rows) ids.push(row.id);
      const last = rows[rows.length - 1];
      if (!last || rows.length < 500) break;
      from = last.id;
    }
    return ids.slice(-MAX_RECENT);
  }

  /** The next batch to send: unsent events from `window` before the position on, oldest first. */
  async function nextBatch(mark: DeliveryMark, size: number): Promise<StoredEvent[]> {
    const adapter = requireAdapter();
    const seen = new Set(mark.recent);
    const position = mark.position;
    let after = position ? minIdAt(idTimestamp(position) - deps.window) : undefined;
    const batch: StoredEvent[] = [];
    for (;;) {
      const rows = await adapter.readAfter(after === undefined ? { limit: size } : { after, limit: size });
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        batch.push(row);
        if (batch.length >= size) return batch;
      }
      const last = rows[rows.length - 1];
      if (!last || rows.length < size) return batch;
      after = last.id;
    }
  }

  async function runSink(plugin: OpentrailPlugin & { sink: OpentrailSink }, opts: DeliverOptions): Promise<SinkReport> {
    const adapter = requireAdapter();
    const { sink } = plugin;
    const size = Math.max(1, Math.floor(sink.batchSize ?? DEFAULT_BATCH));
    const maxBatches = Math.max(1, Math.floor(opts.maxBatches ?? DEFAULT_MAX_BATCHES));
    const base = parseDuration(sink.retry?.base ?? "1s", `Sink "${plugin.id}" retry.base`);
    const max = parseDuration(sink.retry?.max ?? "5m", `Sink "${plugin.id}" retry.max`);
    const report: SinkReport = { id: plugin.id, sent: 0, caughtUp: false };

    let mark: DeliveryMark | null = readMark(await adapter.getRow(deps.tableName, plugin.id), plugin.id);
    if (!mark) {
      const now = Date.now();
      // "now": everything already in the table counts as sent, so only new events go out.
      const recent = sink.startFrom === "now" ? await idsSince(minIdAt(now - deps.window)) : [];
      mark = {
        sinkId: plugin.id,
        position: sink.startFrom === "now" ? minIdAt(now) : null,
        recent,
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: new Date(),
      };
      await saveMark(mark);
    }
    if (!opts.force && mark.nextAttemptAt && mark.nextAttemptAt.getTime() > Date.now()) {
      report.retryAt = mark.nextAttemptAt;
      report.waiting = true;
      if (mark.lastError) report.error = new Error(mark.lastError);
      return report;
    }

    for (let i = 0; i < maxBatches; i++) {
      const batch = await nextBatch(mark, size);
      if (batch.length === 0) {
        report.caughtUp = true;
        break;
      }
      try {
        const events = deps.toEvents ? await deps.toEvents(batch) : batch.map((e) => fromStoredEvent(e));
        await sink.send(events, { attempt: mark.attempts + 1 });
      } catch (error) {
        const attempts = mark.attempts + 1;
        const wait = Math.min(max, base * 2 ** (attempts - 1));
        mark = {
          ...mark,
          attempts,
          nextAttemptAt: new Date(Date.now() + wait),
          lastError: errorText(error),
          updatedAt: new Date(),
        };
        await saveMark(mark);
        report.error = error;
        report.retryAt = mark.nextAttemptAt as Date;
        deps.logger.warn(
          `[opentrail] Sink "${plugin.id}" failed to send ${batch.length} events (try ${attempts}). Trying again in ${Math.round(wait / 1000)}s.`,
          error,
        );
        return report;
      }
      report.sent += batch.length;
      let top: string = mark.position ?? "";
      for (const e of batch) if (e.id > top) top = e.id;
      const floor = idTimestamp(top) - deps.window;
      const recent = new Set<string>(mark.recent);
      for (const e of batch) recent.add(e.id);
      const kept: string[] = [...recent].filter((id) => idTimestamp(id) >= floor).sort();
      mark = {
        ...mark,
        position: top,
        recent: kept.length > MAX_RECENT ? kept.slice(kept.length - MAX_RECENT) : kept,
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: new Date(),
      };
      await saveMark(mark);
      if (batch.length < size) {
        report.caughtUp = true;
        break;
      }
    }
    return report;
  }

  function chooseSinks(ids: string[] | undefined) {
    if (!ids) return sinks;
    const unknown = ids.filter((id) => !sinks.some((s) => s.id === id));
    if (unknown.length > 0) throw new OpentrailError("CONFIG", `No sink plugin with the id "${unknown[0]}".`);
    return sinks.filter((s) => ids.includes(s.id));
  }

  async function deliver(opts: DeliverOptions = {}): Promise<DeliveryReport> {
    await deps.ensureInit();
    if (sinks.length === 0) return { sinks: [] };
    requireAdapter();
    const chosen = chooseSinks(opts.sinks);
    const reports: SinkReport[] = [];
    for (const s of chosen) reports.push(await runSink(s, opts));
    return { sinks: reports };
  }

  /** Runs one delivery at a time in this process; a call made during a run waits for it. */
  function deliverQueued(opts?: DeliverOptions): Promise<DeliveryReport> {
    const run = queue.then(() => deliver(opts));
    queue = run.catch(() => {});
    return run;
  }

  /** Reads where each sink stands. The code that counts loads on first use. */
  async function health(opts: DeliveryHealthOptions = {}): Promise<DeliveryHealth> {
    await deps.ensureInit();
    if (sinks.length === 0) return { ok: true, checkedAt: new Date(), sinks: [] };
    const adapter = requireAdapter();
    const chosen = chooseSinks(opts.sinks);
    const marks = [];
    for (const s of chosen) {
      marks.push({ id: s.id, sink: s.sink, mark: readMark(await adapter.getRow(deps.tableName, s.id), s.id) });
    }
    const { readDeliveryHealth } = await import("./delivery-health");
    return readDeliveryHealth(adapter, marks, deps.window, opts);
  }

  return {
    sinkCount: sinks.length,
    deliver: deliverQueued,
    health,
    start(opts: StartDeliveryOptions = {}): DeliveryWorker {
      const every = parseDuration(opts.every ?? "5s", "startDelivery every");
      if (sinks.length === 0) throw new OpentrailError("CONFIG", "startDelivery() needs at least one sink plugin.");
      requireAdapter();
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let current: Promise<unknown> = Promise.resolve();
      let wake: (() => void) | undefined;

      const loop = async () => {
        while (!stopped) {
          current = deliverQueued(opts).then(
            async (report) => {
              try {
                await opts.onReport?.(report);
              } catch (error) {
                deps.logger.warn("[opentrail] startDelivery onReport failed.", error);
              }
            },
            (error) => {
              deps.logger.warn("[opentrail] Delivery failed.", error);
            },
          );
          await current;
          if (stopped) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
            timer = setTimeout(resolve, every);
          });
        }
      };
      const stop = async () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        wake?.();
        await current;
      };
      opts.signal?.addEventListener("abort", () => void stop(), { once: true });
      if (opts.signal?.aborted) stopped = true;
      void loop();
      return { stop };
    },
  };
}
