/**
 * The checkpoint settings, table and option checks: the small part of
 * checkpoints that loads with `opentrail()`. The rest is in checkpoint.ts and
 * loads the first time `checkpoint()` or `verify()` runs.
 */
import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import type { Duration } from "./plugin";
import { normalizeSecrets } from "./propagation";
import type { TableDef } from "./types";

/** The checkpoint table's name when `checkpoints.tableName` isn't set. */
export const DEFAULT_CHECKPOINT_TABLE = "audit_checkpoint";

const DEFAULT_MAX_EVENTS = 1000;
const MAX_MAX_EVENTS = 10_000;

export interface CheckpointOptions {
  /**
   * Signs each checkpoint with HMAC-SHA256, so someone who can write to the
   * database but doesn't have this secret can't make a checkpoint that
   * verifies. At least 32 characters; keep it out of the database. Pass a
   * list to rotate: the first one signs, all of them are accepted.
   */
  secret: string | readonly string[];
  /** The checkpoint table. Default `audit_checkpoint`. */
  tableName?: string;
  /** Most events in one checkpoint. Default 1000, at most 10000. */
  maxEvents?: number;
  /**
   * Only events older than this are covered, so an event whose transaction
   * commits late, or that a server with a slow clock wrote, isn't missed.
   * Keep it above your longest transaction plus clock skew: an event that
   * commits into a range already covered makes `verify()` fail with
   * `kind: "late"`, until `acceptLate()` takes it in. Default `"5m"`.
   */
  delay?: Duration;
}

/** The checkpoint table: one row per checkpoint, keyed by its zero-padded number. */
export function checkpointTable(): TableDef {
  return {
    primaryKey: "id",
    fields: {
      id: { type: "string", required: true },
      seq: { type: "number", required: true },
      afterId: { type: "string" },
      toId: { type: "string", required: true },
      count: { type: "number", required: true },
      root: { type: "string", required: true },
      /** The first bytes of each event's hash, so `verify()` can name the event that changed. */
      digests: { type: "json", required: true },
      previousHash: { type: "string" },
      hash: { type: "string", required: true },
      signature: { type: "string", required: true },
      version: { type: "number", required: true },
      createdAt: { type: "date", required: true },
    },
  };
}

/** The checked settings. */
export interface CheckpointConfig {
  secrets: string[];
  tableName: string;
  maxEvents: number;
  delay: number;
}

/** Checks the options once, when `opentrail()` runs, so a bad secret fails at startup. */
export function resolveCheckpointOptions(options: CheckpointOptions): CheckpointConfig {
  const secrets = normalizeSecrets(options.secret, "checkpoints.secret");
  if (!secrets) throw new OpentrailError("CONFIG", "checkpoints needs a secret.");
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_MAX_EVENTS) {
    throw new OpentrailError("CONFIG", `checkpoints.maxEvents must be a whole number from 1 to ${MAX_MAX_EVENTS}.`);
  }
  return {
    secrets: [...secrets],
    tableName: options.tableName ?? DEFAULT_CHECKPOINT_TABLE,
    maxEvents,
    delay: parseDuration(options.delay ?? "5m", "checkpoints.delay"),
  };
}
