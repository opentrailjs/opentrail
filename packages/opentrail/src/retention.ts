/**
 * Retention and legal holds: `audit.prune()` and `audit.holds`. Loads the
 * first time one of them is used, so it adds nothing to apps that never call
 * them.
 */
import type { VerifyProblem } from "./checkpoint";
import { OpentrailError } from "./errors";
import { generateId, minIdAt } from "./id";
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

export interface PruneReport {
  /** `false` when `verify()` would fail on the events to remove: nothing past that point was removed. */
  ok: boolean;
  /** Events removed in this call. */
  removed: number;
  /** Events old enough to remove that a legal hold kept. */
  held: number;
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
  problem?: VerifyProblem;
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

interface CheckpointPrune {
  prune(req: {
    cutoff: string;
    holds(): Promise<(e: StoredEvent) => boolean>;
    archive?(events: StoredEvent[]): Promise<void>;
    maxEvents: number;
  }): Promise<{ removed: number; held: number; done: boolean; waiting: boolean; problem?: VerifyProblem }>;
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
      await deps.log({
        action: "legal_hold.placed",
        target: { type: "legal_hold", id: hold.id },
        metadata: { reason: hold.reason },
      });
      return hold;
    },
    async release(id, opts) {
      await deps.ensureInit();
      const adapter = requireAdapter();
      const row = typeof id === "string" && id ? await adapter.getRow(config.holdTableName, id) : null;
      if (!row) throw new OpentrailError("NOT_FOUND", `There is no legal hold with id "${String(id)}".`);
      const hold = fromRow(row);
      if (!hold.active) return hold;
      hold.active = false;
      hold.releasedAt = new Date(now());
      const by = deps.actor()?.id;
      if (by) hold.releasedBy = by;
      if (opts?.reason !== undefined) {
        if (!isNonEmptyString(opts.reason))
          throw new OpentrailError("VALIDATION", "reason must be a non-empty string.");
        hold.releaseReason = opts.reason;
      }
      await adapter.upsertRow(config.holdTableName, toRow(hold));
      await deps.log({
        action: "legal_hold.released",
        target: { type: "legal_hold", id: hold.id },
        metadata: { reason: hold.reason, releaseReason: hold.releaseReason ?? null },
      });
      return hold;
    },
    list,
  };

  /**
   * Removes events older than `keep`, oldest first, except those a legal hold
   * covers. With checkpoints on, only whole checkpoints are removed, each one
   * checked first, and the removal is signed so `verify()` still passes.
   */
  async function prune(): Promise<PruneReport> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    const cutoffMs = now() - config.keep - pruneMargin(config.keep);
    const cutoff = minIdAt(cutoffMs);
    // Read again before each batch is removed, so a hold placed during a long run is honoured.
    const holds = async () => {
      const active = await list({ active: true });
      return (e: StoredEvent) => active.some((h) => holdCovers(h, e));
    };
    const archive = config.archive
      ? async (events: StoredEvent[]) => {
          await config.archive?.(
            deps.toEvents ? await deps.toEvents(events) : (events.map((e) => fromStoredEvent(e)) as AuditEvent[]),
          );
        }
      : undefined;

    let result: Omit<PruneReport, "cutoff" | "ok">;
    if (deps.checkpoints) {
      const cp = await deps.checkpoints();
      result = await cp.prune({ cutoff, holds, maxEvents: config.maxEvents, ...(archive ? { archive } : {}) });
    } else {
      let removed = 0;
      let heldCount = 0;
      let after: string | undefined;
      let done = true;
      for (;;) {
        if (removed >= config.maxEvents) {
          done = false;
          break;
        }
        const page = await adapter.readAfter(after === undefined ? { limit: PAGE } : { after, limit: PAGE });
        const old = page.filter((e) => e.id < cutoff);
        const held = old.length > 0 ? await holds() : () => false;
        const remove: StoredEvent[] = [];
        for (const e of old) {
          if (held(e)) heldCount++;
          else if (removed + remove.length < config.maxEvents) remove.push(e);
          else done = false;
        }
        if (remove.length > 0) {
          await archive?.(remove);
          removed += await adapter.deleteEvents(remove.map((e) => e.id));
        }
        const last = old[old.length - 1];
        if (!done || old.length < page.length || page.length < PAGE || !last) break;
        // Held events stay, and removed ones are gone; either way, carry on past the last one read.
        after = last.id;
      }
      result = { removed, held: heldCount, done, waiting: false };
    }
    if (result.removed > 0) {
      await deps.log({
        action: "audit_log.pruned",
        metadata: { removed: result.removed, held: result.held, before: new Date(cutoffMs).toISOString() },
      });
    }
    const report: PruneReport = {
      ok: !result.problem,
      removed: result.removed,
      held: result.held,
      done: result.problem ? false : result.done,
      waiting: result.waiting,
      cutoff: new Date(cutoffMs),
    };
    if (result.problem) report.problem = result.problem;
    return report;
  }

  return { holds, prune };
}
