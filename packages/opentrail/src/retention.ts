/**
 * Retention and legal holds: `audit.prune()` and `audit.holds`. Loads the
 * first time one of them is used, so it adds nothing to apps that never call
 * them.
 */
import type { VerifyProblem } from "./checkpoint";
import { readMark, unsentTest } from "./delivery";
import { OpentrailError } from "./errors";
import { generateId, minIdAt } from "./id";
import { toBase64Url } from "./propagation";
import type { RETENTION_ACTIONS, RetentionConfig } from "./retention-config";
import { fromStoredEvent } from "./stored";
import type { Actor, AuditEvent, OpentrailAdapter, StoredEvent } from "./types";

/** What a legal hold covers. Every part that is set must match; a hold with none covers every event. */
export interface LegalHoldInput {
  /** Why the events are held, such as a case number. Shown in the log and in `holds.list()`. */
  reason: string;
  organizationId?: string;
  actor?: { id: string };
  /** A target type, or one target when `id` is set too. */
  target?: { type: string; id?: string };
  /** Events at or after this time. */
  from?: Date;
  /** Events at or before this time. */
  to?: Date;
}

export interface LegalHold {
  id: string;
  reason: string;
  organizationId?: string;
  actor?: { id: string };
  target?: { type: string; id?: string };
  from?: Date;
  to?: Date;
  createdAt: Date;
  /** The actor id from the context when the hold was placed. */
  createdBy?: string;
  /** Set once the hold is released. Released holds stay in the list as a record. */
  releasedAt?: Date;
  releasedBy?: string;
  releaseReason?: string;
  active: boolean;
}

export interface PruneOptions {
  /**
   * Work out what would be removed, and remove nothing: `removed` is then the
   * number of events a real run would remove. Nothing is archived or logged.
   * With checkpoints on, the events are still checked, so `ok` tells you
   * whether a real run would stop.
   */
  dryRun?: boolean;
}

export interface PruneReport {
  /** `false` when `verify()` would fail on the events to remove: nothing past that point was removed. */
  ok: boolean;
  /** `true` when nothing was removed because `dryRun` was set. */
  dryRun: boolean;
  /** Events removed in this call, or, in a dry run, the events it would remove. */
  removed: number;
  /** Events old enough to remove that a legal hold kept. */
  held: number;
  /**
   * Events old enough to remove that a sink hasn't sent yet, kept so it can
   * (see `retention.waitForDelivery`). A later `prune()` removes them once sent.
   */
  undelivered: number;
  /**
   * The same, by sink plugin id: how many old events each sink still has to
   * send. An event waiting for two sinks counts for both. Empty when none wait.
   */
  undeliveredBySink: Record<string, number>;
  /** `false` when `maxEvents` stopped the call early: call `prune()` again. */
  done: boolean;
  /**
   * With checkpoints, only events a checkpoint covers are removed. `true` when
   * old events are waiting for the next `checkpoint()`.
   */
  waiting: boolean;
  /** Events before this time can be removed. */
  cutoff: Date;
  /** Why `ok` is `false`. */
  problem?: VerifyProblem | HoldProblem;
}

/**
 * The log says a legal hold was placed and never released, but the hold table
 * says otherwise: someone deleted, changed or ended it in the database.
 * `prune()` removes nothing and `erase()` refuses until it is looked into.
 */
export interface HoldProblem {
  kind: "hold";
  holdId: string;
  message: string;
}

export interface Holds {
  /**
   * Stops `prune()` from removing the events a hold covers, until it is
   * released. Logs a `legal_hold.placed` event.
   *
   * ```ts
   * await audit.holds.place({ reason: "Case 2026-114", organizationId: "org_1" });
   * ```
   */
  place(input: LegalHoldInput): Promise<LegalHold>;
  /** Ends a hold; `prune()` can then remove its events. Logs a `legal_hold.released` event. */
  release(id: string, opts?: { reason?: string }): Promise<LegalHold>;
  /** Every hold, oldest first. `{ active: true }` leaves out released ones. */
  list(opts?: { active?: boolean }): Promise<LegalHold[]>;
}

type InternalLog = (event: {
  action: (typeof RETENTION_ACTIONS)[number];
  target?: { type: string; id: string };
  metadata: Record<string, string | number | boolean | null>;
}) => Promise<unknown>;

const PLACED = "legal_hold.placed";
const RELEASED = "legal_hold.released";

/** Why `prune()` keeps an old event: a legal hold, or a sink that hasn't sent it yet. */
export type KeepReason = "hold" | "delivery";

interface CheckpointPrune {
  prune(req: {
    cutoff: string;
    keep(): Promise<(e: StoredEvent) => KeepReason | undefined>;
    held(): Promise<(e: StoredEvent) => boolean>;
    archive?(events: StoredEvent[]): Promise<void>;
    maxEvents: number;
    dryRun: boolean;
  }): Promise<{
    removed: number;
    held: number;
    undelivered: number;
    done: boolean;
    waiting: boolean;
    problem?: VerifyProblem;
  }>;
}

/** The sinks `prune()` waits for, and where their delivery marks are. */
export interface DeliveryWait {
  tableName: string;
  sinks: { id: string; startFrom?: "beginning" | "now" }[];
}

interface Deps {
  adapter: OpentrailAdapter;
  config: RetentionConfig;
  ensureInit(): Promise<void>;
  /** The actor of the current context. */
  actor(): Actor | undefined;
  log: InternalLog;
  /** Set when checkpoints are on. */
  checkpoints?: () => Promise<CheckpointPrune>;
  /** Set when there are sinks and `waitForDelivery` is on. */
  delivery?: DeliveryWait;
  /** Turns stored rows into the events `archive` gets. Default: `fromStoredEvent`. */
  toEvents?: (rows: StoredEvent[]) => Promise<AuditEvent[]>;
  now?: () => number;
}

const PAGE = 500;

/**
 * How far behind `keep` `prune()` stays: up to a minute, so a small clock
 * difference between the app and the database never runs into the guard.
 */
export function pruneMargin(keep: number): number {
  return Math.min(60_000, Math.floor(keep / 10));
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function toDate(v: unknown): Date | undefined {
  if (v === null || v === undefined) return undefined;
  const d = v instanceof Date ? v : new Date(v as string | number);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function fromRow(row: Record<string, unknown>): LegalHold {
  const hold: LegalHold = {
    id: String(row.id),
    reason: String(row.reason ?? ""),
    createdAt: toDate(row.createdAt) ?? new Date(0),
    active: row.releasedAt === null || row.releasedAt === undefined,
  };
  const organizationId = str(row.organizationId);
  if (organizationId) hold.organizationId = organizationId;
  const actorId = str(row.actorId);
  if (actorId) hold.actor = { id: actorId };
  const targetType = str(row.targetType);
  if (targetType) {
    const targetId = str(row.targetId);
    hold.target = targetId ? { type: targetType, id: targetId } : { type: targetType };
  }
  const from = toDate(row.fromDate);
  if (from) hold.from = from;
  const to = toDate(row.toDate);
  if (to) hold.to = to;
  const createdBy = str(row.createdBy);
  if (createdBy) hold.createdBy = createdBy;
  const releasedAt = toDate(row.releasedAt);
  if (releasedAt) hold.releasedAt = releasedAt;
  const releasedBy = str(row.releasedBy);
  if (releasedBy) hold.releasedBy = releasedBy;
  const releaseReason = str(row.releaseReason);
  if (releaseReason) hold.releaseReason = releaseReason;
  return hold;
}

function toRow(h: LegalHold): Record<string, unknown> {
  return {
    id: h.id,
    reason: h.reason,
    organizationId: h.organizationId ?? null,
    actorId: h.actor?.id ?? null,
    targetType: h.target?.type ?? null,
    targetId: h.target?.id ?? null,
    fromDate: h.from ?? null,
    toDate: h.to ?? null,
    createdAt: h.createdAt,
    createdBy: h.createdBy ?? null,
    releasedAt: h.releasedAt ?? null,
    releasedBy: h.releasedBy ?? null,
    releaseReason: h.releaseReason ?? null,
  };
}

/** The parts of a hold that never change, as its `legal_hold.placed` event keeps them. */
function placedMetadata(h: LegalHold): Record<string, string> {
  const parts = {
    reason: h.reason,
    organizationId: h.organizationId,
    actorId: h.actor?.id,
    targetType: h.target?.type,
    targetId: h.target?.id,
    from: h.from?.toISOString(),
    to: h.to?.toISOString(),
  };
  return Object.fromEntries(Object.entries(parts).filter((e): e is [string, string] => e[1] !== undefined));
}

/** A hash over the parts of a hold that never change, so a change to its row shows. */
async function holdHash(h: LegalHold): Promise<string> {
  const parts = JSON.stringify([h.id, h.createdAt.toISOString(), h.createdBy ?? null, placedMetadata(h)]);
  return toBase64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`opentrail.hold.v1\n${parts}`))),
  );
}

/** Whether `hold` covers the event. */
export function holdCovers(hold: LegalHold, e: StoredEvent): boolean {
  if (!hold.active) return false;
  if (hold.organizationId !== undefined && e.organizationId !== hold.organizationId) return false;
  if (hold.actor && e.actorId !== hold.actor.id) return false;
  if (hold.target) {
    if (e.targetType !== hold.target.type) return false;
    if (hold.target.id !== undefined && e.targetId !== hold.target.id) return false;
  }
  const at = new Date(e.occurredAt).getTime();
  if (hold.from && at < hold.from.getTime()) return false;
  if (hold.to && at > hold.to.getTime()) return false;
  return true;
}

/** A hold whose row is gone, as its `legal_hold.placed` event tells it. */
function fromPlaced(e: StoredEvent): LegalHold {
  const m = (e.metadata ?? {}) as Record<string, unknown>;
  return fromRow({ ...m, id: e.targetId, fromDate: m.from, toDate: m.to, createdAt: e.occurredAt, createdBy: null });
}

function checkInput(input: LegalHoldInput): void {
  const bad = (msg: string): never => {
    throw new OpentrailError("VALIDATION", msg);
  };
  if (!input || !isNonEmptyString(input.reason)) bad("A legal hold needs a reason, such as a case number.");
  if (input.organizationId !== undefined && !isNonEmptyString(input.organizationId)) {
    bad("organizationId must be a non-empty string.");
  }
  if (input.actor !== undefined && !isNonEmptyString(input.actor?.id)) bad("actor needs an id.");
  if (input.target !== undefined) {
    if (!isNonEmptyString(input.target?.type)) bad("target needs a type.");
    if (input.target.id !== undefined && !isNonEmptyString(input.target.id)) {
      bad("target.id must be a non-empty string.");
    }
  }
  for (const key of ["from", "to"] as const) {
    const d = input[key];
    if (d !== undefined && (!(d instanceof Date) || Number.isNaN(d.getTime()))) bad(`${key} must be a valid Date.`);
  }
  if (input.from && input.to && input.from > input.to) bad("from must be before to.");
}

export function createRetention(deps: Deps) {
  const { config } = deps;
  const now = deps.now ?? Date.now;

  function requireAdapter() {
    const a = deps.adapter;
    if (!a.readRows || !a.insertRow || !a.getRow || !a.upsertRow || !a.readAfter || !a.deleteEvents) {
      throw new OpentrailError(
        "CONFIG",
        `The "${a.id}" adapter doesn't support retention. Use the memory, Drizzle or Prisma adapter.`,
      );
    }
    return a as OpentrailAdapter &
      Required<
        Pick<OpentrailAdapter, "readRows" | "insertRow" | "getRow" | "upsertRow" | "readAfter" | "deleteEvents">
      >;
  }

  async function list(opts?: { active?: boolean }): Promise<LegalHold[]> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    const out: LegalHold[] = [];
    let after: string | undefined;
    for (;;) {
      const rows = await adapter.readRows(
        config.holdTableName,
        after === undefined ? { limit: PAGE } : { after, limit: PAGE },
      );
      for (const row of rows) {
        const hold = fromRow(row);
        if (!opts?.active || hold.active) out.push(hold);
      }
      if (rows.length < PAGE) return out;
      after = String(rows[rows.length - 1]?.id);
    }
  }

  /** The log's `legal_hold.placed` events whose hold was never released, by hold id. */
  async function unreleased(holdId?: string): Promise<Map<string, StoredEvent>> {
    const placed = new Map<string, StoredEvent>();
    const released = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await deps.adapter.query({
        actions: [PLACED, RELEASED],
        targetType: "legal_hold",
        limit: 100,
        ...(holdId === undefined ? {} : { targetId: holdId }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const e of page.events) {
        if (e.targetId === null) continue;
        if (e.action === RELEASED) released.add(e.targetId);
        else placed.set(e.targetId, e);
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    for (const id of released) placed.delete(id);
    return placed;
  }

  /** The first hold whose row doesn't say what the log says. */
  async function holdProblem(): Promise<HoldProblem | undefined> {
    const placed = await unreleased();
    if (placed.size === 0) return undefined;
    const rows = new Map((await list()).map((h) => [h.id, h]));
    for (const [id, e] of placed) {
      const { reason, hash } = (e.metadata ?? {}) as { reason?: unknown; hash?: unknown };
      const problem = (what: string, then: string): HoldProblem => ({
        kind: "hold",
        holdId: id,
        message:
          `The legal hold ${id} ("${String(reason)}"), placed at ${e.occurredAt.toISOString()}, ${what} ` +
          `in ${config.holdTableName}, and the log has no release. ${then}`,
      });
      const row = rows.get(id);
      const release = `If it was meant to end, call audit.holds.release("${id}"), which logs who ended it.`;
      if (!row) return problem("is gone", `Place it again if it still counts. ${release}`);
      if (!row.active) return problem("was ended", release);
      if (typeof hash === "string" && (await holdHash(row)) !== hash) {
        return problem("was changed", `Place the right one again. ${release}`);
      }
    }
    return undefined;
  }

  /** The active holds, for `erase()`. */
  async function activeHolds(): Promise<LegalHold[]> {
    await deps.ensureInit();
    const problem = await holdProblem();
    if (problem) throw new OpentrailError("LEGAL_HOLD", problem.message);
    return list({ active: true });
  }

  const holds: Holds = {
    async place(input) {
      checkInput(input);
      await deps.ensureInit();
      const adapter = requireAdapter();
      const hold: LegalHold = {
        id: generateId(now()).id,
        reason: input.reason,
        createdAt: new Date(now()),
        active: true,
      };
      if (input.organizationId !== undefined) hold.organizationId = input.organizationId;
      if (input.actor) hold.actor = { id: input.actor.id };
      if (input.target)
        hold.target = input.target.id ? { type: input.target.type, id: input.target.id } : { type: input.target.type };
      if (input.from) hold.from = input.from;
      if (input.to) hold.to = input.to;
      const by = deps.actor()?.id;
      if (by) hold.createdBy = by;
      await adapter.insertRow(config.holdTableName, toRow(hold));
      // The hash is over the row as the database gives it back.
      const stored = await adapter.getRow(config.holdTableName, hold.id);
      await deps.log({
        action: PLACED,
        target: { type: "legal_hold", id: hold.id },
        metadata: { ...placedMetadata(hold), hash: await holdHash(stored ? fromRow(stored) : hold) },
      });
      return hold;
    },
    async release(id, opts) {
      await deps.ensureInit();
      const adapter = requireAdapter();
      const known = typeof id === "string" && id !== "";
      const row = known ? await adapter.getRow(config.holdTableName, id) : null;
      const active = row ? fromRow(row).active : false;
      // A row that is gone, or ended in the database: the log still says the hold counts, until it says who ended it.
      const placed = known && !active ? (await unreleased(id)).get(id) : undefined;
      if (!row && !placed) throw new OpentrailError("NOT_FOUND", `There is no legal hold with id "${String(id)}".`);
      const hold = row ? fromRow(row) : fromPlaced(placed as StoredEvent);
      if (!active && !placed) return hold;
      hold.active = false;
      hold.releasedAt = new Date(now());
      const by = deps.actor()?.id;
      if (by) hold.releasedBy = by;
      if (opts?.reason !== undefined) {
        if (!isNonEmptyString(opts.reason))
          throw new OpentrailError("VALIDATION", "reason must be a non-empty string.");
        hold.releaseReason = opts.reason;
      }
      // Logged first: a hold that ended without this event counts as tampered with.
      await deps.log({
        action: RELEASED,
        target: { type: "legal_hold", id: hold.id },
        metadata: { reason: hold.reason, releaseReason: hold.releaseReason ?? null },
      });
      if (active) await adapter.upsertRow(config.holdTableName, toRow(hold));
      return hold;
    },
    list,
  };

  /**
   * For each sink, a test for the events it hasn't sent yet, read from its
   * delivery mark the way delivery reads it. A sink that never ran waits for
   * every event, unless it starts from "now".
   */
  async function unsent(adapter: ReturnType<typeof requireAdapter>) {
    const wait = deps.delivery;
    const tests: { id: string; waits: (id: string) => boolean }[] = [];
    for (const sink of wait?.sinks ?? []) {
      const mark = readMark(await adapter.getRow((wait as DeliveryWait).tableName, sink.id), sink.id);
      if (!mark) {
        if (sink.startFrom !== "now") tests.push({ id: sink.id, waits: () => true });
        continue;
      }
      tests.push({ id: sink.id, waits: unsentTest(mark) });
    }
    return tests;
  }

  /**
   * Removes events older than `keep`, oldest first, except those a legal hold
   * covers and those a sink hasn't sent yet. With checkpoints on, only whole
   * checkpoints are removed, each one checked first, and the removal is
   * signed so `verify()` still passes.
   */
  async function prune(opts?: PruneOptions): Promise<PruneReport> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    const dryRun = opts?.dryRun === true;
    const cutoffMs = now() - config.keep - pruneMargin(config.keep);
    const cutoff = minIdAt(cutoffMs);
    const undeliveredBySink: Record<string, number> = {};
    // Read again right before each delete, so a hold placed while the batch was archived counts.
    const held = async () => {
      const active = await list({ active: true });
      const ids = new Set(active.map((h) => h.id));
      // The event that says a hold was placed stays as long as the hold: it is how a deleted one is found.
      return (e: StoredEvent) =>
        (e.action === PLACED && e.targetId !== null && ids.has(e.targetId)) || active.some((h) => holdCovers(h, e));
    };
    // Read again for each batch, so an event sent during a long run counts.
    const keep = async () => {
      const isHeld = await held();
      const sinks = await unsent(adapter);
      return (e: StoredEvent): KeepReason | undefined => {
        if (isHeld(e)) return "hold";
        let waiting = false;
        for (const sink of sinks) {
          if (!sink.waits(e.id)) continue;
          undeliveredBySink[sink.id] = (undeliveredBySink[sink.id] ?? 0) + 1;
          waiting = true;
        }
        return waiting ? "delivery" : undefined;
      };
    };
    const archive =
      config.archive && !dryRun
        ? async (events: StoredEvent[]) => {
            await config.archive?.(
              deps.toEvents ? await deps.toEvents(events) : (events.map((e) => fromStoredEvent(e)) as AuditEvent[]),
            );
          }
        : undefined;

    let result: Omit<PruneReport, "cutoff" | "ok" | "dryRun" | "undeliveredBySink">;
    const problem = await holdProblem();
    if (problem) {
      result = { removed: 0, held: 0, undelivered: 0, done: false, waiting: false, problem };
    } else if (deps.checkpoints) {
      const cp = await deps.checkpoints();
      const { maxEvents } = config;
      result = await cp.prune({ cutoff, keep, held, maxEvents, dryRun, ...(archive ? { archive } : {}) });
    } else {
      let removed = 0;
      let heldCount = 0;
      let undelivered = 0;
      let after: string | undefined;
      let done = true;
      for (;;) {
        if (removed >= config.maxEvents) {
          done = false;
          break;
        }
        const page = await adapter.readAfter(after === undefined ? { limit: PAGE } : { after, limit: PAGE });
        const old = page.filter((e) => e.id < cutoff);
        const reason = old.length > 0 ? await keep() : () => undefined;
        const remove: StoredEvent[] = [];
        for (const e of old) {
          const why = reason(e);
          if (why === "hold") heldCount++;
          else if (why === "delivery") undelivered++;
          else if (removed + remove.length < config.maxEvents) remove.push(e);
          else done = false;
        }
        if (remove.length > 0) {
          if (dryRun) removed += remove.length;
          else {
            await archive?.(remove);
            const isHeld = await held();
            const go = remove.filter((e) => !isHeld(e));
            heldCount += remove.length - go.length;
            if (go.length > 0) removed += await adapter.deleteEvents(go.map((e) => e.id));
          }
        }
        const last = old[old.length - 1];
        if (!done || old.length < page.length || page.length < PAGE || !last) break;
        // Kept events stay, and removed ones are gone; either way, carry on past the last one read.
        after = last.id;
      }
      result = { removed, held: heldCount, undelivered, done, waiting: false };
    }
    if (result.removed > 0 && !dryRun) {
      await deps.log({
        action: "audit_log.pruned",
        metadata: {
          removed: result.removed,
          held: result.held,
          undelivered: result.undelivered,
          before: new Date(cutoffMs).toISOString(),
        },
      });
    }
    const report: PruneReport = {
      ok: !result.problem,
      dryRun,
      removed: result.removed,
      held: result.held,
      undelivered: result.undelivered,
      undeliveredBySink,
      done: result.problem ? false : result.done,
      waiting: result.waiting,
      cutoff: new Date(cutoffMs),
    };
    if (result.problem) report.problem = result.problem;
    return report;
  }

  return { holds, activeHolds, prune };
}
