// The part of retention that loads with opentrail(); the rest is in retention.ts.

import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import type { Duration } from "./plugin";
import type { ColumnNames } from "./schema";
import type { AuditEvent, TableDef } from "./types";

/** The actions retention logs. They pass `strictActions` without being declared. */
export const RETENTION_ACTIONS = ["legal_hold.placed", "legal_hold.released", "audit_log.pruned"] as const;

export function isRetentionAction(action: string): boolean {
  return (RETENTION_ACTIONS as readonly string[]).includes(action);
}

/** The retention record table's name when `retention.tableName` isn't set. */
export const DEFAULT_RETENTION_TABLE = "audit_retention";
/** The legal hold table's name when `retention.holdTableName` isn't set. */
export const DEFAULT_HOLD_TABLE = "audit_hold";

const DEFAULT_MAX_EVENTS = 10_000;
/** Shortest `keep` allowed outside tests: one minute, so a typo like `keep: 400` can't empty the log. */
const MIN_KEEP = 60_000;

export interface RetentionOptions {
  /**
   * How long events are kept, such as `"400d"`. `audit.prune()` removes
   * events older than this, unless a legal hold covers them. At least one
   * minute.
   */
  keep: Duration;
  /**
   * Called with each batch of events just before they are removed, oldest
   * first, to copy them somewhere else first: cold storage, a file, a SIEM.
   * If it throws, the batch is not removed and `prune()` stops.
   */
  archive?: (events: AuditEvent[]) => void | Promise<void>;
  /**
   * The table where, with checkpoints on, each removal is recorded and signed,
   * so `verify()` still checks the events that are left. Default `audit_retention`.
   */
  tableName?: string;
  /** Renamed columns of the retention record table, by field name. */
  fields?: ColumnNames<RetentionField>;
  /** The legal hold table. Default `audit_hold`. */
  holdTableName?: string;
  /** Renamed columns of the legal hold table, by field name. */
  holdFields?: ColumnNames<HoldField>;
  /** Most events one `prune()` call removes. Default 10000. */
  maxEvents?: number;
  /**
   * When sink plugins are set up, `prune()` keeps old events that a sink
   * hasn't sent yet, so a sink that fell behind never loses them. They go on
   * a later run, once sent. Default `true`. Set `false` to remove them on
   * time anyway, for example when the law sets a hard limit on how long you
   * may keep data: `deliveryHealth()` shows a sink that stays behind.
   */
  waitForDelivery?: boolean;
}

/**
 * One record per removal from a checkpoint's range (`seq`): which of its
 * events were kept, with their place and full hash, and a signature over
 * that, so `verify()` can tell events retention removed from events someone
 * deleted. `run` counts removals from one range; `removed` is the total.
 */
export function retentionTable() {
  return {
    primaryKey: "id",
    fields: {
      id: { type: "string", required: true },
      seq: { type: "number", required: true },
      run: { type: "number", required: true },
      checkpointHash: { type: "string", required: true },
      kept: { type: "json", required: true },
      removed: { type: "number", required: true },
      hash: { type: "string", required: true },
      signature: { type: "string", required: true },
      version: { type: "number", required: true },
      createdAt: { type: "date", required: true },
    },
  } satisfies TableDef;
}

/** The retention record table's fields, for `retention.fields`. */
export type RetentionField = keyof ReturnType<typeof retentionTable>["fields"];

/** The legal hold table: one row per hold. A released hold stays, with `releasedAt` set. */
export function holdTable() {
  return {
    primaryKey: "id",
    fields: {
      id: { type: "string", required: true },
      reason: { type: "string", required: true },
      organizationId: { type: "string" },
      actorId: { type: "string" },
      targetType: { type: "string" },
      targetId: { type: "string" },
      fromDate: { type: "date" },
      toDate: { type: "date" },
      createdAt: { type: "date", required: true },
      createdBy: { type: "string" },
      releasedAt: { type: "date" },
      releasedBy: { type: "string" },
      releaseReason: { type: "string" },
    },
  } satisfies TableDef;
}

/** The legal hold table's fields, for `retention.holdFields`. */
export type HoldField = keyof ReturnType<typeof holdTable>["fields"];

/** The checked settings. */
export interface RetentionConfig {
  keep: number;
  tableName: string;
  holdTableName: string;
  maxEvents: number;
  archive: RetentionOptions["archive"];
  waitForDelivery: boolean;
}

/** Checks the options once, when `opentrail()` runs, so a bad setting fails at startup. */
export function resolveRetentionOptions(options: RetentionOptions): RetentionConfig {
  const keep = parseDuration(options.keep, "retention.keep");
  if (keep < MIN_KEEP) {
    throw new OpentrailError("CONFIG", 'retention.keep must be at least one minute, such as "400d".');
  }
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  if (!Number.isInteger(maxEvents) || maxEvents < 1) {
    throw new OpentrailError("CONFIG", "retention.maxEvents must be a whole number of at least 1.");
  }
  if (options.archive !== undefined && typeof options.archive !== "function") {
    throw new OpentrailError("CONFIG", "retention.archive must be a function.");
  }
  if (options.waitForDelivery !== undefined && typeof options.waitForDelivery !== "boolean") {
    throw new OpentrailError("CONFIG", "retention.waitForDelivery must be true or false.");
  }
  return {
    keep,
    waitForDelivery: options.waitForDelivery ?? true,
    tableName: options.tableName ?? DEFAULT_RETENTION_TABLE,
    holdTableName: options.holdTableName ?? DEFAULT_HOLD_TABLE,
    maxEvents,
    archive: options.archive,
  };
}
