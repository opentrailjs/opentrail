/**
 * The checkpoint settings, table and option checks: the small part of
 * checkpoints that loads with `opentrail()`. The rest is in checkpoint.ts and
 * loads the first time `checkpoint()` or `verify()` runs.
 */

import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import { givenSecrets, notSet } from "./given";
import type { Duration } from "./plugin";
import type { ColumnNames } from "./schema";
import { missingSecret } from "./secret";
import type { TableDef } from "./types";

/** The checkpoint table's name when `checkpoints.tableName` isn't set. */
export const DEFAULT_CHECKPOINT_TABLE = "audit_checkpoint";

/** The action `acceptLate()` logs. It passes `strictActions` without being declared. */
export const LATE_ACTION = "audit_log.late_accepted";

const DEFAULT_MAX_EVENTS = 1000;
const MAX_MAX_EVENTS = 10_000;

export interface CheckpointOptions {
  /**
   * An Ed25519 private key that signs new checkpoints instead of `secret`:
   * PKCS#8, as PEM or base64. `opentrail keygen` makes a pair. Anyone with
   * the public key can then check the log without being able to sign it, so
   * an auditor needs only `publicKey`. With a key set, `verify()` refuses
   * what `secret` signed, except up to `secretUntil`.
   */
  privateKey?: string;
  /**
   * Ed25519 public keys that `verify()` accepts, SPKI as PEM or base64. The
   * private key's own public key is accepted without it. Pass a list to
   * rotate. With only `publicKey`, the instance verifies but can't make checkpoints.
   */
  publicKey?: string | readonly (string | undefined)[];
  /**
   * For a log that `secret` signed before you set a key pair: the hash of the
   * last checkpoint it signed. `verify()` takes `secret`'s signature up to
   * that checkpoint and never after it, so someone who learns the secret
   * can't sign a changed log with it.
   */
  secretUntil?: string;
  /** The checkpoint table. Default `audit_checkpoint`. */
  tableName?: string;
  /** Renamed columns of the checkpoint table, by field name: `{ createdAt: "made_at" }`. */
  fields?: ColumnNames<CheckpointField>;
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
export function checkpointTable() {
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
  } satisfies TableDef;
}

/** The checkpoint table's fields, for `checkpoints.fields`. */
export type CheckpointField = keyof ReturnType<typeof checkpointTable>["fields"];

/** The checked settings. */
export interface CheckpointConfig {
  secrets: string[];
  /** PKCS#8 bytes. */
  privateKey?: Uint8Array<ArrayBuffer>;
  /** SPKI bytes. */
  publicKeys: Uint8Array<ArrayBuffer>[];
  /** The hash of the last checkpoint `secrets` may have signed, when there is a key pair. */
  secretUntil?: string;
  tableName: string;
  maxEvents: number;
  delay: number;
}

/** The DER bytes in a PEM block or in base64 text, or `undefined` when it is neither. */
export function keyBytes(text: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof text !== "string") return undefined;
  const body = text.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return undefined;
  try {
    const binary = atob(body);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

function keyOption(text: unknown, name: string): Uint8Array<ArrayBuffer> {
  const bytes = keyBytes(text);
  if (!bytes) {
    throw new OpentrailError(
      "CONFIG",
      `checkpoints.${name} must be an Ed25519 key as PEM or base64. Make a pair with \`opentrail keygen\`.`,
    );
  }
  return bytes;
}

/** Checks the options once, when `opentrail()` runs, so a bad secret fails at startup. */
export function resolveCheckpointOptions(
  options: CheckpointOptions,
  secret: readonly string[] | undefined,
): CheckpointConfig {
  const secrets = secret ?? [];
  const privateKey = options.privateKey === undefined ? undefined : keyOption(options.privateKey, "privateKey");
  // A key that was meant to be there: going on with only the secret would sign, or accept, less than was asked for.
  for (const name of ["privateKey", "publicKey"] as const) {
    if (name in options && options[name] === undefined) throw notSet(`checkpoints.${name}`);
  }
  const { publicKey = [] } = options;
  const publicKeys = (
    typeof publicKey === "string" ? [publicKey] : givenSecrets(publicKey, "checkpoints.publicKey")
  ).map((k) => keyOption(k, "publicKey"));
  if (secrets.length === 0 && !privateKey && publicKeys.length === 0) {
    throw missingSecret("checkpoints, without a privateKey or publicKey,");
  }
  if (options.secretUntil !== undefined) {
    if (typeof options.secretUntil !== "string" || options.secretUntil === "") {
      throw new OpentrailError("CONFIG", "checkpoints.secretUntil must be the hash of a checkpoint.");
    }
    if (!privateKey && publicKeys.length === 0) {
      throw new OpentrailError("CONFIG", "checkpoints.secretUntil needs checkpoints.privateKey or publicKey.");
    }
  }
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_MAX_EVENTS) {
    throw new OpentrailError("CONFIG", `checkpoints.maxEvents must be a whole number from 1 to ${MAX_MAX_EVENTS}.`);
  }
  return {
    secrets: [...secrets],
    ...(privateKey ? { privateKey } : {}),
    publicKeys,
    ...(options.secretUntil === undefined ? {} : { secretUntil: options.secretUntil }),
    tableName: options.tableName ?? DEFAULT_CHECKPOINT_TABLE,
    maxEvents,
    delay: parseDuration(options.delay ?? "5m", "checkpoints.delay"),
  };
}
