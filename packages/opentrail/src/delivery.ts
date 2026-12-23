import { isRejected, retryAfterOf } from "./delivery-errors";
import type { DeliveryHealth, DeliveryHealthOptions } from "./delivery-health";
import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import { idTimestamp, maxIdAt, minIdAt } from "./id";
import type { Duration, Logger, OpentrailPlugin, OpentrailSink } from "./plugin";
import type { ColumnNames, DeadLetterField, DeliveryField } from "./schema";
import { fromStoredEvent } from "./stored";
import { storableText } from "./text";
import { within } from "./timeout";
import { SPAN_STATUS_ERROR, type SpanLike, type TracerLike } from "./tracing";
import type { AuditEvent, OpentrailAdapter, StoredEvent } from "./types";

export interface DeliveryOptions {
  /** The delivery mark table. Default `audit_delivery`. */
  tableName?: string;
  /** Renamed columns of the delivery mark table, by field name: `{ sinkId: "sink" }`. */
  fields?: ColumnNames<DeliveryField>;
  /**
   * How far back each run looks again for events that committed late, for
   * example at the end of a long transaction. An event that commits later
   * than this after it was made is not sent. Default `"30s"`.
   */
  window?: Duration;
  /**
   * How long one process keeps a sink to itself. A run takes the sink, renews
   * it while it sends, and hands it back when it ends, so two processes never
   * send to the same sink at once. A process that stops answering mid-run loses
   * the sink to another after this long. Default `"1m"`.
   */
  lease?: Duration;
  /** The table of events a sink passed over, with `onRejected: "skip"`. Default `audit_dead_letter`. */
  deadLetterTableName?: string;
  /** Renamed columns of the dead letter table, by field name. */
  deadLetterFields?: ColumnNames<DeadLetterField>;
  /**
   * An OpenTelemetry tracer, such as `trace.getTracer("opentrail")`. Each
   * batch a sink sends then runs in an `opentrail.delivery.send` span, with
   * the sink, the number of events and the try as attributes, and a failure
   * recorded on it. The receiver's HTTP call shows up inside it.
   */
  tracer?: TracerLike;
}

/** An event a sink passed over because its receiver refused it for good. */
export interface DeadLetter {
  /** The sink's plugin id. */
  sink: string;
  eventId: string;
  /** Why the receiver refused it. */
  error: string;
  skippedAt: Date;
  /** When `redeliver()` last sent it, or `null`. */
  resentAt: Date | null;
}

export interface DeadLettersOptions {
  /** Only this sink's. */
  sink?: string;
  /** Most dead letters on one page. Default 100, at most 1000. */
  limit?: number;
  /** `nextCursor` from the page before. */
  cursor?: string;
}

/** Dead letters by sink, then oldest event first. */
export interface DeadLetterPage {
  letters: DeadLetter[];
  /** Pass as `cursor` for the next page. Only when there is one. */
  nextCursor?: string;
}

export interface RedeliverRequest {
  /** The sink to send to, by plugin id. */
  sink: string;
  /** The ids of stored events to send to it again, at most 1000. */
  events: readonly string[];
}

export interface RedeliverReport {
  /** Events sent. */
  sent: number;
  /** Ids not in the event table, for example because retention removed them. */
  missing: string[];
  /** The error from `send`, when a batch failed. The batches before it were sent. */
  error?: unknown;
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
  /** `true` when nothing was left to send, or only a batch `maxWait` holds. */
  caughtUp: boolean;
  /** Events in a batch smaller than `batchSize` that the sink's `maxWait` held back. Only when there were some. */
  held?: number;
  /** The error from `send`, when the last try failed. */
  error?: unknown;
  /** When the sink will be tried again, after a failure. */
  retryAt?: Date;
  /** `true` when the sink was skipped because its next try isn't due yet. `error` is then the last one, not a new one. */
  waiting?: boolean;
  /**
   * `true` when another process was sending to this sink, so this call left
   * it alone, or stopped once it found another process had taken it over.
   */
  busy?: boolean;
}

/** `stopped` ends the run after the batch in flight. */
interface RunOptions extends DeliverOptions {
  stopped?: () => boolean;
}

export interface DeliveryReport {
  sinks: SinkReport[];
}

export interface StartDeliveryOptions extends DeliverOptions {
  /**
   * Time a sink waits before its next run once it has caught up, or while it
   * waits to retry. A run that leaves events waiting is followed by the next
   * one at once. Default `"5s"`.
   */
  every?: Duration;
  /** Stops delivery when aborted, like calling `stop()`. */
  signal?: AbortSignal;
  /**
   * Called after each run of a sink with what it sent and whether it failed,
   * for example to count sends and failures in your metrics. Each sink runs
   * at its own pace, so a report holds one sink. An error it throws is
   * logged and delivery goes on.
   */
  onReport?: (report: DeliveryReport) => void | Promise<void>;
}

export interface DeliveryWorker {
  /** Stops after the batch each sink is sending, if any, and resolves once those are done. */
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
const DEFAULT_TIMEOUT = "2m";
const MAX_ERROR_LENGTH = 250;
/** While a run sends batch after batch, the mark is saved at most this often, and always when the run ends. */
const SAVE_EVERY = 1000;
/** The longest wait a sink's `retryAfter` can ask for. */
const MAX_RETRY_AFTER = 24 * 60 * 60 * 1000;
/** Thrown inside a run when another process took its sink over. */
const LOST = Symbol("lease lost");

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
  /**
   * The ids of the batch whose send failed, in id order. The next try sends
   * these events again, just as they were, so the receiver gets the same batch
   * (on S3, the same object name), even when an event that committed late now
   * sits among them: that one goes in the batch after. `null` once a send works.
   */
  failedBatch: string[] | null;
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
  /** How long a process keeps a sink without renewing. */
  lease: number;
  /** The dead letter table. */
  deadLetterTable: string;
  logger: Logger;
  ensureInit(): Promise<void>;
  /** Turns stored rows into the events a sink gets. Default: `fromStoredEvent`. */
  toEvents?: (rows: StoredEvent[]) => Promise<AuditEvent[]>;
  /** Runs each send in a span. */
  tracer?: TracerLike;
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
  let failed: unknown = row.failedBatch;
  if (typeof failed === "string") {
    try {
      failed = JSON.parse(failed);
    } catch {
      // A broken list only means the next try makes its batch afresh.
      failed = null;
    }
  }
  const failedBatch = Array.isArray(failed) ? failed.filter((r): r is string => typeof r === "string") : [];
  return {
    sinkId,
    position: typeof row.position === "string" && row.position.length > 0 ? row.position : null,
    recent: Array.isArray(recent) ? recent.filter((r): r is string => typeof r === "string") : [],
    failedBatch: failedBatch.length > 0 ? failedBatch.sort() : null,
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
  // Kept on the mark and on dead letters: text a database refuses would stop the sink for good.
  return storableText(text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text);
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
  if (!(deps.lease > 0)) throw new OpentrailError("CONFIG", "delivery.lease must be longer than 0.");
  const timeouts = new Map<string, number>();
  for (const s of sinks) {
    if (s.sink.maxWait !== undefined) parseDuration(s.sink.maxWait, `Sink "${s.id}" maxWait`);
    timeouts.set(s.id, parseDuration(s.sink.timeout ?? DEFAULT_TIMEOUT, `Sink "${s.id}" timeout`));
  }
  /** Whether any sink passes over refused events, and so keeps dead letters. */
  const skipping = sinks.some((s) => s.sink.onRejected === "skip");
  /**
   * Smaller batch sizes, by sink, for receivers that refused a batch whole
   * but took its parts, such as one that answers 413 above a size. Kept for
   * the life of the process.
   */
  const smaller = new Map<string, number>();
  /** The batch size to use for a sink: its own, or a smaller one its receiver asked for. */
  const batchSizeOf = (plugin: OpentrailPlugin & { sink: OpentrailSink }) => {
    const size = Math.max(1, Math.floor(plugin.sink.batchSize ?? DEFAULT_BATCH));
    return Math.min(size, smaller.get(plugin.id) ?? size);
  };
  /** The last run of each sink in this process. The next one waits for it. */
  const queues = new Map<string, Promise<unknown>>();

  /** Sends one batch with `sink.send`, and gives up on it after the sink's timeout. */
  async function sendBatch(plugin: OpentrailPlugin & { sink: OpentrailSink }, rows: StoredEvent[], attempt: number) {
    const events = deps.toEvents ? await deps.toEvents(rows) : rows.map((e) => fromStoredEvent(e));
    const timeout = timeouts.get(plugin.id) as number;
    const controller = new AbortController();
    try {
      const sent = plugin.sink.send(events, { attempt, signal: controller.signal });
      await (timeout > 0
        ? within(Promise.resolve(sent), timeout, `The send didn't finish within ${timeout}ms.`)
        : sent);
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  }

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

  /** Saves the mark with upsertRow, for an adapter without updateRow. */
  async function saveMark(mark: DeliveryMark): Promise<void> {
    const adapter = requireAdapter();
    await adapter.upsertRow(deps.tableName, { ...mark, recent: [...mark.recent] });
  }

  /** A sink's mark before its first run. */
  async function firstMark(plugin: OpentrailPlugin & { sink: OpentrailSink }): Promise<DeliveryMark> {
    if (plugin.sink.startFrom === "now") return markFromNow(plugin.id, Date.now());
    return {
      sinkId: plugin.id,
      position: null,
      recent: [],
      failedBatch: null,
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      updatedAt: new Date(),
    };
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
    const base = {
      sinkId,
      failedBatch: null,
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      updatedAt: new Date(),
    };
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
   * The batch that failed, read again: the events of `mark.failedBatch` not
   * sent since, without any event that committed late among them.
   */
  async function failedAgain(mark: DeliveryMark, size: number): Promise<StoredEvent[]> {
    const adapter = requireAdapter();
    const wanted = new Set(mark.failedBatch);
    const last = (mark.failedBatch as string[])[(mark.failedBatch as string[]).length - 1] as string;
    const unsent = unsentTest(mark);
    const limit = Math.max(size, 100);
    const rows: StoredEvent[] = [];
    let after = mark.position ?? undefined;
    for (;;) {
      const page = await adapter.readAfter(after === undefined ? { limit } : { after, limit });
      for (const row of page) if (wanted.has(row.id) && unsent(row.id)) rows.push(row);
      const tail = page[page.length - 1];
      if (!tail || page.length < limit || tail.id >= last || rows.length === wanted.size) return rows;
      after = tail.id;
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
      failedBatch: null,
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      updatedAt: new Date(),
    };
  }

  /**
   * Which process sends to a sink is kept on the sink's own mark row:
   * `leaseToken` is new on every write by that process, and `leaseUntil` says
   * until when it has the sink. Every write while sending is one `updateRow`
   * that expects the token this process wrote last, so a process that lost the
   * sink can't write over the mark of the one that took it.
   */
  interface Lease {
    token: string;
    renewedAt: number;
  }
  let warnedNoLease = false;

  /** The adapter, when it can hand a sink to one process at a time. Warns once when it can't. */
  function leaseAdapter() {
    const { adapter } = deps;
    if (adapter.updateRow && adapter.insertRow && adapter.getRow) {
      return adapter as Required<Pick<OpentrailAdapter, "updateRow" | "insertRow" | "getRow">>;
    }
    if (!warnedNoLease) {
      warnedNoLease = true;
      deps.logger.warn(
        `[opentrail] The ${adapter.id} adapter has no updateRow, so delivery can't keep two processes from sending to the same sink. Run deliver() or startDelivery() in one process only.`,
      );
    }
    return null;
  }

  /** Until when another process has the sink, or 0 when no process has it. */
  function heldUntil(row: Record<string, unknown>): number {
    const v = row.leaseUntil;
    if (v === null || v === undefined) return 0;
    return (v instanceof Date ? v : new Date(v as string)).getTime();
  }

  /** Takes the sink for this run and returns its mark, or null while another process has it. */
  async function takeLease(
    plugin: OpentrailPlugin & { sink: OpentrailSink },
    stored: Record<string, unknown> | null,
  ): Promise<{ lease: Lease; mark: DeliveryMark } | null> {
    const adapter = leaseAdapter() as NonNullable<ReturnType<typeof leaseAdapter>>;
    const token = crypto.randomUUID();
    const now = Date.now();
    const values = { leaseToken: token, leaseUntil: new Date(now + deps.lease) };
    let row = stored;
    if (row) {
      if (heldUntil(row) > now) return null;
      // Free, or held by a process that stopped renewing: take it, unless another process just did.
      const current = typeof row.leaseToken === "string" ? row.leaseToken : null;
      const taken = await adapter.updateRow(deps.tableName, plugin.id, values, {
        where: { field: "leaseToken", equals: current },
      });
      if (!taken) return null;
    } else {
      // The first run for this sink: write its first mark, holding the sink, unless another process just did.
      const mark = await firstMark(plugin);
      await adapter.insertRow(deps.tableName, { ...mark, recent: [...mark.recent], ...values });
      row = await adapter.getRow(deps.tableName, plugin.id);
      if (row?.leaseToken !== token) return null;
    }
    // Every write changes the token, so the row read before taking the sink still holds its mark.
    return { lease: { token, renewedAt: now }, mark: readMark(row, plugin.id, deps.logger) as DeliveryMark };
  }

  /**
   * Renews the lease until `until`, or with `null` hands the sink back, and
   * saves `mark` in the same write. Returns false when another process took the sink.
   */
  async function writeLease(sinkId: string, lease: Lease, until: Date | null, mark?: DeliveryMark): Promise<boolean> {
    const adapter = leaseAdapter() as NonNullable<ReturnType<typeof leaseAdapter>>;
    const token = crypto.randomUUID();
    const now = Date.now();
    const values: Record<string, unknown> = { leaseToken: token, leaseUntil: until };
    if (mark) {
      const { sinkId: _key, ...fields } = mark;
      Object.assign(values, fields, { recent: [...mark.recent] });
    }
    const written = await adapter.updateRow(deps.tableName, sinkId, values, {
      where: { field: "leaseToken", equals: lease.token },
    });
    if (written) {
      lease.token = token;
      lease.renewedAt = now;
    }
    return written;
  }

  /** Runs one sink, if no other process is sending to it. */
  async function runSink(plugin: OpentrailPlugin & { sink: OpentrailSink }, opts: RunOptions): Promise<SinkReport> {
    const adapter = requireAdapter();
    const report: SinkReport = { id: plugin.id, sent: 0, caughtUp: false };
    const stored = await adapter.getRow(deps.tableName, plugin.id);
    let mark = readMark(stored, plugin.id, deps.logger);
    if (mark && !opts.force && mark.nextAttemptAt && mark.nextAttemptAt.getTime() > Date.now()) {
      report.retryAt = mark.nextAttemptAt;
      report.waiting = true;
      if (mark.lastError) report.error = new Error(mark.lastError);
      return report;
    }
    let lease: Lease | undefined;
    if (leaseAdapter()) {
      const taken = await takeLease(plugin, stored);
      if (!taken) return { ...report, busy: true };
      ({ lease, mark } = taken);
    }
    try {
      await sendSink(plugin, opts, report, mark, lease);
      return report;
    } catch (error) {
      if (error !== LOST) throw error;
      report.busy = true;
      deps.logger.warn(
        `[opentrail] Sink "${plugin.id}": another process took over sending, because this run went longer than the lease (${deps.lease}ms) without renewing it. This run stops here; events it sent since its last save may go out twice.`,
      );
      return report;
    } finally {
      // Hand the sink back, so the next run can be in any process. If this fails, it frees itself after the lease.
      if (lease) await writeLease(plugin.id, lease, null).catch(() => {});
    }
  }

  /** Sends what the sink has waiting, counting into `report`. Throws LOST when another process took the sink over. */
  async function sendSink(
    plugin: OpentrailPlugin & { sink: OpentrailSink },
    opts: RunOptions,
    report: SinkReport,
    start: DeliveryMark | null,
    lease: Lease | undefined,
  ): Promise<void> {
    const { sink } = plugin;
    let size = batchSizeOf(plugin);
    const maxBatches = Math.max(1, Math.floor(opts.maxBatches ?? DEFAULT_MAX_BATCHES));
    const base = parseDuration(sink.retry?.base ?? "1s", `Sink "${plugin.id}" retry.base`);
    const max = parseDuration(sink.retry?.max ?? "5m", `Sink "${plugin.id}" retry.max`);
    const skip = sink.onRejected === "skip";
    const maxWait = parseDuration(sink.maxWait ?? 0, `Sink "${plugin.id}" maxWait`);
    /** Renews the lease once a third of it has passed. Throws LOST when another process took the sink over. */
    const keep = async () => {
      if (!lease || Date.now() - lease.renewedAt < deps.lease / 3) return;
      if (!(await writeLease(plugin.id, lease, new Date(Date.now() + deps.lease)))) throw LOST;
    };
    /** Saves the mark. With a lease, only while this run still has the sink, and renewing it. */
    const save = async (next: DeliveryMark) => {
      if (!lease) return saveMark(next);
      if (!(await writeLease(plugin.id, lease, new Date(Date.now() + deps.lease), next))) throw LOST;
    };

    let mark = start;
    if (!mark) {
      mark = await firstMark(plugin);
      await save(mark);
    }

    /**
     * Renews the lease while `work` goes on, so a send that takes longer than
     * the lease isn't started again by another process. When that fails, the
     * next write finds out who has the sink.
     */
    const keeping = async (work: Promise<unknown>) => {
      if (!lease) return work;
      let renewal: Promise<unknown> = Promise.resolve();
      const timer = setInterval(() => {
        renewal = renewal.then(() => keep()).catch(() => {});
      }, deps.lease / 3);
      try {
        return await work;
      } finally {
        clearInterval(timer);
        // Each write changes the lease's token: the next one waits for this one.
        await renewal;
      }
    };

    /** Sends `rows`; returns the error, if `send` threw. With a tracer, in a span of its own. */
    const send = async (rows: StoredEvent[], attempt: number): Promise<unknown> => {
      const attempted = async (span?: SpanLike): Promise<unknown> => {
        try {
          await keeping(sendBatch(plugin, rows, attempt));
          return undefined;
        } catch (error) {
          // `undefined` means success here, so a thrown `undefined` becomes an error.
          const failure = error ?? new Error("send failed");
          span?.recordException(failure instanceof Error ? failure : String(failure));
          span?.setStatus({ code: SPAN_STATUS_ERROR, message: errorText(failure) });
          return failure;
        } finally {
          span?.end();
        }
      };
      if (!deps.tracer) return attempted();
      const attributes = { "opentrail.sink": plugin.id, "opentrail.events": rows.length, "opentrail.attempt": attempt };
      return deps.tracer.startActiveSpan("opentrail.delivery.send", { attributes }, attempted);
    };
    // The mark holds up to MAX_RECENT ids, so it isn't written after every batch. A crash
    // before the next save sends those batches again, which at-least-once allows.
    let savedAt = Date.now();
    let unsaved = false;
    const advance = async (from: DeliveryMark, rows: StoredEvent[], scanned: string | null, now: number) => {
      const next = markSent(from, rows, scanned, now);
      if (Date.now() - savedAt >= SAVE_EVERY) {
        await save(next);
        savedAt = Date.now();
        unsaved = false;
      } else {
        unsaved = true;
      }
      return next;
    };

    try {
      for (let i = 0; i < maxBatches && !opts.stopped?.(); i++) {
        await keep();
        const now = Date.now();
        // A batch that failed goes again just as it was. Its read moves the position nowhere,
        // so an event that committed late among its ids is still sent, in the batch after.
        const again = mark.failedBatch !== null && mark.failedBatch.length <= size ? await failedAgain(mark, size) : [];
        const { rows: batch, scanned } =
          again.length > 0 ? { rows: again, scanned: mark.position } : await nextBatch(plugin.id, mark, size, now);
        if (batch.length === 0) {
          // Nothing to send, but the position may still move up as events grow older than the window.
          const moved = markSent(mark, [], scanned, now);
          if (
            moved.position !== mark.position ||
            moved.recent.length !== mark.recent.length ||
            mark.failedBatch !== null
          ) {
            mark = await advance(mark, [], scanned, now);
          }
          report.caughtUp = true;
          break;
        }
        // A batch that isn't full waits for more events, until its oldest one is maxWait old.
        const oldest = (batch[0] as StoredEvent).id;
        if (again.length === 0 && batch.length < size && maxWait > 0 && now - idTimestamp(oldest) < maxWait) {
          report.held = batch.length;
          report.caughtUp = true;
          break;
        }
        let failed = batch;
        // What the halves found: events refused, and the largest part the receiver took.
        let refusedEvents = 0;
        let largestPart = 0;
        const last = batch[batch.length - 1];
        // Every event below a part's last one was sent already; past the batch's last one, the read got to `scanned`.
        // Not so in a batch sent again, which an event that committed late can sit among.
        const upTo = (rows: StoredEvent[]) => {
          const end = rows[rows.length - 1] as StoredEvent;
          return again.length > 0 || end === last ? scanned : end.id;
        };
        /**
         * The receiver refused `rows` for good (`refusal`). Sends them again in
         * halves, left to right, so one bad event doesn't hold up the rest and is
         * found in about 2·log2(n) sends, not n. Returns the error that stops the
         * run, or `undefined` when every part went or was passed over.
         */
        const halves = async (rows: StoredEvent[], refusal: unknown): Promise<unknown> => {
          if (rows.length === 1) {
            const row = rows[0] as StoredEvent;
            refusedEvents++;
            if (!skip) {
              failed = rows;
              return refusal;
            }
            // Kept before the mark moves past the event, so a crash in between doesn't lose it.
            await recordDeadLetter(plugin.id, row.id, refusal);
            report.skipped = (report.skipped ?? 0) + 1;
            deps.logger.warn(
              `[opentrail] Sink "${plugin.id}" skipped event ${row.id}: the receiver refused it (${errorText(refusal)}).`,
              refusal,
            );
            mark = await advance(mark as DeliveryMark, rows, upTo(rows), now);
            return undefined;
          }
          const middle = Math.ceil(rows.length / 2);
          for (const part of [rows.slice(0, middle), rows.slice(middle)]) {
            const partError = await send(part, (mark as DeliveryMark).attempts + 1);
            if (partError === undefined) {
              largestPart = Math.max(largestPart, part.length);
              report.sent += part.length;
              mark = await advance(mark as DeliveryMark, part, upTo(part), now);
              continue;
            }
            if (!isRejected(partError)) {
              failed = part;
              return partError;
            }
            const stop = await halves(part, partError);
            if (stop !== undefined) return stop;
          }
          return undefined;
        };
        let error = await send(batch, mark.attempts + 1);
        if (error === undefined) {
          report.sent += batch.length;
          mark = await advance(mark, batch, scanned, now);
        } else if (isRejected(error)) {
          // The receiver refused something for good: find what, and send the rest.
          error = await halves(batch, error);
          // Every part went: the receiver refused the batch for its size, not for an event in it.
          if (error === undefined && refusedEvents === 0 && largestPart < size) {
            size = largestPart;
            smaller.set(plugin.id, size);
            deps.logger.warn(
              `[opentrail] Sink "${plugin.id}" had a batch of ${batch.length} events refused, but its parts taken. It sends at most ${size} events a batch from now on, until the process restarts.`,
            );
          }
        }
        if (error !== undefined) {
          const attempts = mark.attempts + 1;
          const backoff = Math.min(max, base * 2 ** (attempts - 1));
          // The receiver may ask for a longer wait, for example with Retry-After.
          const wait = Math.max(backoff, Math.min(retryAfterOf(error) ?? 0, MAX_RETRY_AFTER));
          mark = {
            ...mark,
            failedBatch: failed.map((e) => e.id),
            attempts,
            nextAttemptAt: new Date(Date.now() + wait),
            lastError: errorText(error),
            updatedAt: new Date(),
          };
          await save(mark);
          unsaved = false;
          report.error = error;
          report.retryAt = mark.nextAttemptAt as Date;
          const refusal = isRejected(error)
            ? ' The receiver refused it for good; set onRejected: "skip" to pass over such events.'
            : "";
          deps.logger.warn(
            `[opentrail] Sink "${plugin.id}" failed to send ${failed.length} events (try ${attempts}). Trying again in ${Math.round(wait / 1000)}s.${refusal}`,
            error,
          );
          return;
        }
        // A batch sent again may be short of events that are waiting: go on to them.
        if (batch.length < size && again.length === 0) {
          report.caughtUp = true;
          break;
        }
      }
      if (unsaved) await save(mark);
    } catch (error) {
      // The mark now belongs to the process that took the sink over: leave it alone.
      if (error === LOST) throw error;
      // Keep what was sent before the error, if the database still takes it.
      if (unsaved) await save(mark).catch(() => {});
      throw error;
    }
  }

  /** The adapter, when it can keep dead letters. */
  function deadLetterAdapter() {
    const { adapter } = deps;
    if (!adapter.insertRow || !adapter.readRows || !adapter.getRow || !adapter.upsertRow) {
      throw new OpentrailError(
        "CONFIG",
        `The ${adapter.id} adapter can't keep dead letters for sinks with onRejected: "skip": it needs insertRow, readRows, getRow and upsertRow.`,
      );
    }
    return adapter as Required<Pick<OpentrailAdapter, "insertRow" | "readRows" | "getRow" | "upsertRow">>;
  }

  async function recordDeadLetter(sinkId: string, eventId: string, error: unknown): Promise<void> {
    await deadLetterAdapter().insertRow(deps.deadLetterTable, {
      id: `${sinkId}:${eventId}`,
      sinkId,
      eventId,
      error: errorText(error),
      skippedAt: new Date(),
      resentAt: null,
    });
  }

  function toDeadLetter(row: Record<string, unknown>): DeadLetter {
    const date = (v: unknown) => (v instanceof Date ? v : new Date(v as string));
    return {
      sink: String(row.sinkId),
      eventId: String(row.eventId),
      error: String(row.error ?? ""),
      skippedAt: date(row.skippedAt),
      resentAt: row.resentAt === null || row.resentAt === undefined ? null : date(row.resentAt),
    };
  }

  /** The dead letters, by sink and then oldest event first. */
  async function deadLetters(opts: DeadLettersOptions = {}): Promise<DeadLetterPage> {
    await deps.ensureInit();
    if (opts.sink !== undefined) chooseSinks([opts.sink]);
    const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 100)));
    if (opts.cursor !== undefined && (typeof opts.cursor !== "string" || opts.cursor === "")) {
      throw new OpentrailError("INVALID_CURSOR", "deadLetters() cursor must be the nextCursor of a page before.");
    }
    if (!skipping) return { letters: [] };
    const adapter = deadLetterAdapter();
    // Keys are `<sink id>:<event id>`, so one sink's letters are together, oldest event first.
    const prefix = opts.sink === undefined ? "" : `${opts.sink}:`;
    const found: Record<string, unknown>[] = [];
    let after = opts.cursor ?? (prefix || undefined);
    const page = Math.min(1000, limit + 1);
    for (;;) {
      const rows = await adapter.readRows(
        deps.deadLetterTable,
        after === undefined ? { limit: page } : { after, limit: page },
      );
      for (const row of rows) {
        if (!String(row.id).startsWith(prefix)) return pageOf(found, limit);
        if (opts.sink !== undefined && row.sinkId !== opts.sink) continue;
        found.push(row);
        if (found.length > limit) return pageOf(found, limit);
      }
      const last = rows[rows.length - 1];
      if (!last || rows.length < page) return pageOf(found, limit);
      after = String(last.id);
    }
  }

  function pageOf(rows: Record<string, unknown>[], limit: number): DeadLetterPage {
    const letters = rows.slice(0, limit).map(toDeadLetter);
    if (rows.length <= limit) return { letters };
    return { letters, nextCursor: String(rows[limit - 1]?.id) };
  }

  /** Sends stored events to one sink again, outside its mark, and notes it on their dead letters. */
  async function redeliver(req: RedeliverRequest): Promise<RedeliverReport> {
    await deps.ensureInit();
    const [plugin] = chooseSinks([req.sink]);
    const ids = [...new Set(req.events ?? [])];
    if (ids.length === 0) throw new OpentrailError("VALIDATION", "redeliver() needs at least one event id.");
    if (ids.length > 1000)
      throw new OpentrailError("VALIDATION", "redeliver() takes at most 1000 event ids at a time.");
    if (ids.some((id) => typeof id !== "string" || id === "")) {
      throw new OpentrailError("VALIDATION", "redeliver() event ids must be non-empty strings.");
    }
    const rows: StoredEvent[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const row = await deps.adapter.get(id);
      if (row) rows.push(row);
      else missing.push(id);
    }
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const size = batchSizeOf(plugin as OpentrailPlugin & { sink: OpentrailSink });
    const report: RedeliverReport = { sent: 0, missing };
    for (let i = 0; i < rows.length; i += size) {
      const batch = rows.slice(i, i + size);
      try {
        await sendBatch(plugin as OpentrailPlugin & { sink: OpentrailSink }, batch, 1);
      } catch (error) {
        report.error = error ?? new Error("send failed");
        return report;
      }
      report.sent += batch.length;
      if (skipping) {
        const adapter = deadLetterAdapter();
        for (const e of batch) {
          const letter = await adapter.getRow(deps.deadLetterTable, `${req.sink}:${e.id}`);
          if (letter) await adapter.upsertRow(deps.deadLetterTable, { ...letter, resentAt: new Date() });
        }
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

  /** Runs a sink once its run in progress in this process, if any, has ended. Two at once would send events twice. */
  function runQueued(plugin: OpentrailPlugin & { sink: OpentrailSink }, opts: RunOptions): Promise<SinkReport> {
    const run = (queues.get(plugin.id) ?? Promise.resolve()).then(() => runSink(plugin, opts));
    queues.set(
      plugin.id,
      run.catch(() => {}),
    );
    return run;
  }

  async function deliver(opts: RunOptions = {}): Promise<DeliveryReport> {
    await deps.ensureInit();
    if (sinks.length === 0) return { sinks: [] };
    requireAdapter();
    const chosen = chooseSinks(opts.sinks);
    if (chosen.some((s) => s.sink.onRejected === "skip")) deadLetterAdapter();
    // Side by side, so a slow or failing sink doesn't hold up the others. Each has its own mark.
    const runs = await Promise.allSettled(chosen.map((s) => runQueued(s, opts)));
    const thrown = runs.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (thrown) throw thrown.reason;
    return { sinks: runs.map((r) => (r as PromiseFulfilledResult<SinkReport>).value) };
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
    deliver: (opts?: DeliverOptions) => deliver(opts),
    health,
    deadLetters,
    redeliver,
    start(opts: StartDeliveryOptions = {}): DeliveryWorker {
      const every = parseDuration(opts.every ?? "5s", "startDelivery every");
      if (sinks.length === 0) throw new OpentrailError("CONFIG", "startDelivery() needs at least one sink plugin.");
      requireAdapter();
      let stopped = false;
      const waking = new Set<() => void>();
      const pause = (ms: number) =>
        new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waking.delete(done);
            resolve();
          };
          const timer = setTimeout(done, ms);
          waking.add(done);
        });

      /** Runs one sink until stopped. Each has a loop of its own, so one that hangs holds up no other. */
      const loop = async (id: string) => {
        while (!stopped) {
          // A sink that sent maxBatches and has more waiting runs again at once, without waiting `every`.
          // One another process is sending to doesn't count: that process is on it.
          let behind = false;
          try {
            const report = await deliver({ ...opts, sinks: [id], stopped: () => stopped });
            behind = report.sinks.some((s) => !s.caughtUp && s.error === undefined && !s.waiting && !s.busy);
            try {
              await opts.onReport?.(report);
            } catch (error) {
              deps.logger.warn("[opentrail] startDelivery onReport failed.", error);
            }
          } catch (error) {
            deps.logger.warn(`[opentrail] Delivery to sink "${id}" failed.`, error);
          }
          // Even when behind, let other work in the process run between runs.
          if (!stopped) await pause(behind ? 0 : every);
        }
      };
      if (opts.signal?.aborted) stopped = true;
      const loops = chooseSinks(opts.sinks).map((s) => loop(s.id));
      const stop = async () => {
        stopped = true;
        for (const wake of [...waking]) wake();
        await Promise.all(loops);
      };
      opts.signal?.addEventListener("abort", () => void stop(), { once: true });
      return { stop };
    },
  };
}
