import { isRejected, retryAfterOf } from "./delivery-errors";
import type { DeliveryHealth, DeliveryHealthOptions } from "./delivery-health";
import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import { idTimestamp, maxIdAt, minIdAt } from "./id";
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
  /** Events the receiver refused for good and the sink passed over, with `onRejected: "skip"`. Only when there were some. */
  skipped?: number;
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
  /**
   * Time to wait before the next run once every sink has caught up, or is
   * waiting to retry. A run that leaves a sink with events waiting is followed
   * by the next one at once. Default `"5s"`.
   */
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

/**
 * Events younger than `window`, sent already, that the mark remembers at
 * most. When that many are remembered, younger events wait until they are
 * older than `window` before they go: a busy sink then runs up to `window`
 * behind, and nothing is skipped.
 */
export const MAX_RECENT = 2000;
const DEFAULT_BATCH = 100;
const DEFAULT_MAX_BATCHES = 50;
const MAX_ERROR_LENGTH = 250;
/** While a run sends batch after batch, the mark is saved at most this often, and always when the run ends. */
const SAVE_EVERY = 1000;
/** The longest wait a sink's `retryAfter` can ask for. */
const MAX_RETRY_AFTER = 24 * 60 * 60 * 1000;

/**
 * The delivery mark row, as the core uses it.
 *
 * Event ids come from the clock of the server that wrote them, and a
 * transaction can commit after a later one, so an event can appear below
 * ids already sent. The mark is built for that:
 */
export interface DeliveryMark {
  sinkId: string;
  /**
   * Every event with an id up to this one was sent, or passed over. It stays
   * at least `window` behind the clock of the server that delivers, because a
   * younger event may still commit below ids already sent. `null` before the
   * first event.
   */
  position: string | null;
  /** The events above `position` that were sent already, in id order. */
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

export function readMark(row: Record<string, unknown> | null, sinkId: string, logger?: Logger): DeliveryMark | null {
  if (!row) return null;
  let recent: unknown = row.recent;
  if (typeof recent === "string") {
    try {
      recent = JSON.parse(recent);
    } catch {
      // A broken list only means some recent events may be sent again.
      logger?.warn(
        `[opentrail] The delivery mark of sink "${sinkId}" has an unreadable recent list. Starting it empty.`,
      );
      recent = [];
    }
  }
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

/**
 * A test for the events a sink still has to send: those above its position
 * that it hasn't sent yet. Delivery, `deliveryHealth()` and retention's wait
 * for delivery all use it, so they agree on what is sent.
 */
export function unsentTest(mark: Pick<DeliveryMark, "position" | "recent">): (id: string) => boolean {
  const sent = new Set(mark.recent);
  const { position } = mark;
  return (id) => (position === null || id > position) && !sent.has(id);
}

/** The newest id the mark may move past at `now`: every event older than `window`. */
export function settledUntil(now: number, window: number): string {
  return maxIdAt(now - window - 1);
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

  /**
   * The mark of a sink that starts from now: every event already in the table
   * counts as sent. One that commits later inside the window still goes out,
   * unless more than MAX_RECENT events are that young.
   */
  async function markFromNow(sinkId: string, now: number): Promise<DeliveryMark> {
    const adapter = requireAdapter();
    const position = settledUntil(now, deps.window);
    const ids: string[] = [];
    let newest = position;
    let from = position;
    for (;;) {
      const rows = await adapter.readAfter({ after: from, limit: 500 });
      for (const row of rows) {
        if (ids.length <= MAX_RECENT) ids.push(row.id);
        newest = row.id;
      }
      const last = rows[rows.length - 1];
      if (!last || rows.length < 500) break;
      from = last.id;
    }
    const base = { sinkId, attempts: 0, nextAttemptAt: null, lastError: null, updatedAt: new Date() };
    return ids.length <= MAX_RECENT ? { ...base, position, recent: ids } : { ...base, position: newest, recent: [] };
  }

  /** Sinks already warned about an event from a fast clock, so the warning shows once. */
  const warnedAhead = new Set<string>();

  /**
   * The next batch to send: unsent events above the position, oldest first.
   * `scanned` is how far the read got: every event up to it is sent, or in the batch.
   */
  async function nextBatch(
    sinkId: string,
    mark: DeliveryMark,
    size: number,
    now: number,
  ): Promise<{ rows: StoredEvent[]; scanned: string | null }> {
    const adapter = requireAdapter();
    const unsent = unsentTest(mark);
    // Events at or above this may still get an older neighbour that commits late.
    const young = minIdAt(now - deps.window);
    // Each young event sent is remembered until it is older than the window.
    let room = MAX_RECENT - mark.recent.filter((id) => id >= young).length;
    let after = mark.position ?? undefined;
    let scanned = mark.position;
    const rows: StoredEvent[] = [];
    for (;;) {
      const page = await adapter.readAfter(after === undefined ? { limit: size } : { after, limit: size });
      for (const row of page) {
        if (unsent(row.id)) {
          if (row.id >= young) {
            // No room to remember it: it waits until it is older than the window.
            if (room <= 0) return { rows, scanned };
            room--;
            const ahead = idTimestamp(row.id) - now;
            if (ahead > deps.window && !warnedAhead.has(sinkId)) {
              warnedAhead.add(sinkId);
              deps.logger.warn(
                `[opentrail] Event ${row.id} was made ${Math.round(ahead / 1000)}s ahead of this server's clock. ` +
                  "A server that writes events has a fast clock: keep every server in sync with NTP.",
              );
            }
          }
          rows.push(row);
        }
        scanned = row.id;
        if (rows.length >= size) return { rows, scanned };
      }
      const last = page[page.length - 1];
      if (!last || page.length < size) return { rows, scanned };
      after = last.id;
    }
  }

  /**
   * The mark once `sent` went out and the read got to `scanned`: the position
   * moves up to `scanned`, but never closer to the clock than `window`, and
   * `recent` keeps the sent ids above it.
   */
  function markSent(mark: DeliveryMark, sent: StoredEvent[], scanned: string | null, now: number): DeliveryMark {
    let position = mark.position;
    if (scanned !== null) {
      const settled = settledUntil(now, deps.window);
      const top = scanned < settled ? scanned : settled;
      if (position === null || top > position) position = top;
    }
    const recent = new Set<string>(mark.recent);
    for (const e of sent) recent.add(e.id);
    return {
      ...mark,
      position,
      recent: [...recent].filter((id) => position === null || id > position).sort(),
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      updatedAt: new Date(),
    };
  }

  async function runSink(plugin: OpentrailPlugin & { sink: OpentrailSink }, opts: DeliverOptions): Promise<SinkReport> {
    const adapter = requireAdapter();
    const { sink } = plugin;
    const size = Math.max(1, Math.floor(sink.batchSize ?? DEFAULT_BATCH));
    const maxBatches = Math.max(1, Math.floor(opts.maxBatches ?? DEFAULT_MAX_BATCHES));
    const base = parseDuration(sink.retry?.base ?? "1s", `Sink "${plugin.id}" retry.base`);
    const max = parseDuration(sink.retry?.max ?? "5m", `Sink "${plugin.id}" retry.max`);
    const skip = sink.onRejected === "skip";
    const report: SinkReport = { id: plugin.id, sent: 0, caughtUp: false };

    let mark: DeliveryMark | null = readMark(await adapter.getRow(deps.tableName, plugin.id), plugin.id, deps.logger);
    if (!mark) {
      mark =
        sink.startFrom === "now"
          ? await markFromNow(plugin.id, Date.now())
          : {
              sinkId: plugin.id,
              position: null,
              recent: [],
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

    /** Sends `rows`; returns the error, if `send` threw. */
    const send = async (rows: StoredEvent[], attempt: number): Promise<unknown> => {
      try {
        const events = deps.toEvents ? await deps.toEvents(rows) : rows.map((e) => fromStoredEvent(e));
        await sink.send(events, { attempt });
        return undefined;
      } catch (error) {
        // `undefined` means success here, so a thrown `undefined` becomes an error.
        return error ?? new Error("send failed");
      }
    };
    // The mark holds up to MAX_RECENT ids, so it isn't written after every batch. A crash
    // before the next save sends those batches again, which at-least-once allows.
    let savedAt = Date.now();
    let unsaved = false;
    const advance = async (from: DeliveryMark, rows: StoredEvent[], scanned: string | null, now: number) => {
      const next = markSent(from, rows, scanned, now);
      if (Date.now() - savedAt >= SAVE_EVERY) {
        await saveMark(next);
        savedAt = Date.now();
        unsaved = false;
      } else {
        unsaved = true;
      }
      return next;
    };

    try {
      for (let i = 0; i < maxBatches; i++) {
        const now = Date.now();
        const { rows: batch, scanned } = await nextBatch(plugin.id, mark, size, now);
        if (batch.length === 0) {
          // Nothing to send, but the position may still move up as events grow older than the window.
          const moved = markSent(mark, [], scanned, now);
          if (moved.position !== mark.position || moved.recent.length !== mark.recent.length) {
            mark = await advance(mark, [], scanned, now);
          }
          report.caughtUp = true;
          break;
        }
        let failed = batch.length;
        let error = await send(batch, mark.attempts + 1);
        if (error === undefined) {
          report.sent += batch.length;
          mark = await advance(mark, batch, scanned, now);
        } else if (isRejected(error)) {
          // The receiver refused something for good. Send the batch again one
          // event at a time to find which, so one bad event doesn't hold up the rest.
          const refused = error;
          error = undefined;
          for (const [k, row] of batch.entries()) {
            // Every event below this one was sent already; past the last one, the read got to `scanned`.
            const upTo = k === batch.length - 1 ? scanned : row.id;
            const single = batch.length === 1 ? refused : await send([row], mark.attempts + 1);
            if (single === undefined) {
              report.sent++;
              mark = await advance(mark, [row], upTo, now);
            } else if (skip && isRejected(single)) {
              report.skipped = (report.skipped ?? 0) + 1;
              deps.logger.warn(
                `[opentrail] Sink "${plugin.id}" skipped event ${row.id}: the receiver refused it (${errorText(single)}).`,
                single,
              );
              mark = await advance(mark, [row], upTo, now);
            } else {
              error = single;
              failed = 1;
              break;
            }
          }
        }
        if (error !== undefined) {
          const attempts = mark.attempts + 1;
          const backoff = Math.min(max, base * 2 ** (attempts - 1));
          // The receiver may ask for a longer wait, for example with Retry-After.
          const wait = Math.max(backoff, Math.min(retryAfterOf(error) ?? 0, MAX_RETRY_AFTER));
          mark = {
            ...mark,
            attempts,
            nextAttemptAt: new Date(Date.now() + wait),
            lastError: errorText(error),
            updatedAt: new Date(),
          };
          await saveMark(mark);
          unsaved = false;
          report.error = error;
          report.retryAt = mark.nextAttemptAt as Date;
          const refusal = isRejected(error)
            ? ' The receiver refused it for good; set onRejected: "skip" to pass over such events.'
            : "";
          deps.logger.warn(
            `[opentrail] Sink "${plugin.id}" failed to send ${failed} events (try ${attempts}). Trying again in ${Math.round(wait / 1000)}s.${refusal}`,
            error,
          );
          return report;
        }
        if (batch.length < size) {
          report.caughtUp = true;
          break;
        }
      }
    } catch (error) {
      // Keep what was sent before the error, if the database still takes it.
      if (unsaved) await saveMark(mark).catch(() => {});
      throw error;
    }
    if (unsaved) await saveMark(mark);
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
    // Side by side, so a slow or failing sink doesn't hold up the others. Each has its own mark.
    const runs = await Promise.allSettled(chosen.map((s) => runSink(s, opts)));
    const thrown = runs.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (thrown) throw thrown.reason;
    return { sinks: runs.map((r) => (r as PromiseFulfilledResult<SinkReport>).value) };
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
      marks.push({
        id: s.id,
        sink: s.sink,
        mark: readMark(await adapter.getRow(deps.tableName, s.id), s.id, deps.logger),
      });
    }
    const { readDeliveryHealth } = await import("./delivery-health");
    return readDeliveryHealth(adapter, marks, opts);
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
          // A sink that sent maxBatches and has more waiting runs again at once, without waiting \`every\`.
          let behind = false;
          const run = deliverQueued(opts).then(
            async (report) => {
              behind = report.sinks.some((s) => !s.caughtUp && s.error === undefined && !s.waiting);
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
          current = run;
          await run;
          if (stopped) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
            // Even when behind, let other work in the process run between runs.
            timer = setTimeout(resolve, behind ? 0 : every);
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
