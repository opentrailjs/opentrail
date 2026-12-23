import { type CheckpointConfig, LATE_ACTION } from "./checkpoint-config";
import { OpentrailError } from "./errors";
import { idTimestamp, minIdAt } from "./id";
import { fromBase64Url, toBase64Url } from "./propagation";
import { hmacKey } from "./secret";
import type { OpentrailAdapter, StoredEvent } from "./types";

export {
  type CheckpointOptions,
  checkpointTable,
  DEFAULT_CHECKPOINT_TABLE,
} from "./checkpoint-config";

/** The version of the hashing below. A change to it needs a new version, so old checkpoints still verify. */
export const CHECKPOINT_VERSION = 1;
/** A checkpoint over events with plugin columns lists those columns too. */
const COLUMNS_VERSION = 2;

/** Bytes of each event's hash kept in a checkpoint, so `verify()` can name the event that changed. */
const DIGEST_BYTES = 8;
/** Checkpoint rows are keyed by their number, zero-padded so the keys sort as numbers. */
const KEY_WIDTH = 12;
/** A revision row is keyed by its checkpoint's key, a dot and its own number, so it sorts right after it. */
const REVISION_WIDTH = 6;
/** Longest reason `acceptLate()` takes. */
const MAX_REASON = 1000;
const DEFAULT_MAX_CHECKPOINTS = 100;
const READ_PAGE = 500;
const ROW_PAGE = 100;
/** Ids passed to one deleteEvents call, below SQL Server's 2100 and old SQLite's 999 parameters. */
const DELETE_PAGE = 500;
/**
 * How long before a checkpoint's cutoff an added event's id may be made and
 * still count as committed late rather than added (see `kind: "late"`).
 */
const LATE_BOUND = 60 * 60 * 1000;

/** One checkpoint: a signed hash of a run of events, linked to the checkpoint before it. */
export interface Checkpoint {
  /** 1 for the first checkpoint, then counting up with no gaps. */
  seq: number;
  /** The last event of the previous checkpoint. `null` for the first one. */
  afterId: string | null;
  /** The last event this checkpoint covers. It covers every event after `afterId` up to and including `toId`. */
  toId: string;
  /** How many events it covers. */
  count: number;
  /** SHA-256 over the hashes of the events it covers, base64url. */
  root: string;
  /** The previous checkpoint's `hash`. `null` for the first one. */
  previousHash: string | null;
  /** SHA-256 over this checkpoint's fields, the previous hash included, base64url. */
  hash: string;
  /** HMAC-SHA256 of `hash` with the checkpoint key from the secret, base64url, or an Ed25519 signature. */
  signature: string;
  createdAt: Date;
}

export interface CheckpointRunOptions {
  /** Most checkpoints to make in this call. Default 100. */
  maxCheckpoints?: number;
}

export interface VerifyOptions {
  /**
   * Checkpoint hashes you kept outside the database, or one of them. Each must
   * still be in the chain. This finds checkpoints deleted from the end, and
   * a log that was signed again from the start.
   */
  expect?: string | readonly string[];
}

export interface CheckpointReport {
  /** The checkpoints made in this call, oldest first. */
  created: Checkpoint[];
  /** The newest checkpoint, made now or earlier. `null` when there is none yet. */
  head: Checkpoint | null;
}

/** Events `verify()` reports as `late` or `added`, to cover after all. */
export interface AcceptLateRequest {
  /** The ids of the events, checked and found genuine. All the new events of a checkpoint's range go in one call. */
  events: readonly string[];
  /** Why they are genuine, such as "an import transaction that ran 20 minutes". Signed and kept with them. */
  reason: string;
}

export interface AcceptLateReport {
  /** One signed revision per checkpoint whose range took events. */
  revisions: {
    checkpoint: number;
    /** The events it took, in id order. */
    events: string[];
    /** The revision's hash, base64url. */
    hash: string;
  }[];
}

/** The first thing `verify()` found wrong. */
export type VerifyProblem =
  | {
      /** An event was changed after its checkpoint was made. */
      kind: "changed";
      checkpoint: number;
      eventId: string;
      message: string;
    }
  | {
      /** An event appeared inside a range a checkpoint already covers. */
      kind: "added";
      checkpoint: number;
      eventId: string;
      message: string;
    }
  | {
      /**
       * An event appeared inside a covered range, and everything else in the
       * range matches. Its id is from shortly before the checkpoint, so it was
       * most likely a transaction that committed after the checkpoint was
       * made, or a server with a slow clock: raise `checkpoints.delay`. It
       * can still be an event someone added, so it fails like `added`, until
       * someone checks it and takes it in with `acceptLate()`.
       */
      kind: "late";
      checkpoint: number;
      eventId: string;
      message: string;
    }
  | {
      /**
       * An event's `occurredAt` isn't the time in its id. Opentrail always
       * writes the same time in both, so someone else wrote the row, most
       * likely to make it look older. `checkpoint()` never covers one: once
       * you've kept a copy and removed the row, `verify()` passes again.
       */
      kind: "misdated";
      checkpoint: number;
      eventId: string;
      message: string;
    }
  | {
      /** An event a checkpoint covers is gone. `after` and `before` are its neighbours, when there are any. */
      kind: "deleted";
      checkpoint: number;
      after: string | null;
      before: string | null;
      message: string;
    }
  | {
      /** A checkpoint is missing, was changed, or wasn't signed with any of the secrets. */
      kind: "checkpoint";
      checkpoint: number;
      message: string;
    }
  | {
      /** A retention record, which says which events retention removed, was changed or wasn't signed. */
      kind: "retention";
      checkpoint: number;
      message: string;
    };

export interface VerifyReport {
  /** `true` when every checkpoint and every event it covers checks out. */
  ok: boolean;
  /** Checkpoints that checked out. */
  checkpoints: number;
  /** Events that checked out. */
  events: number;
  /**
   * Events that retention removed from the checked ranges, as its signed
   * records say. They are gone on purpose, so they aren't a problem.
   */
  removed: number;
  /**
   * Events that came into a range after its checkpoint was made, and that
   * `acceptLate()` took in with a signed revision. Counted in `events` too.
   */
  accepted: number;
  /**
   * The last checkpoint that checked out. Compare its `seq` and `hash` with a
   * copy kept outside the database, to also catch checkpoints deleted from the end.
   */
  head: Checkpoint | null;
  /** When the last checked event happened. Events after it aren't covered by a checkpoint yet. */
  coveredUntil: Date | null;
  /** The first problem, when `ok` is `false`. */
  problem?: VerifyProblem;
}

const encoder = new TextEncoder();

/**
 * JSON with object keys sorted and `undefined` left out, so the same value
 * always gives the same text, whatever order a database hands keys back in.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What is hashed for an event: every column with a value. Empty columns are
 * left out, so adding a plugin column later doesn't change old hashes.
 */
function eventBody(e: StoredEvent): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const { fields, ...columns } = e;
  for (const [k, v] of Object.entries(columns)) if (v !== null && v !== undefined) body[k] = v;
  if (fields) {
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) if (v !== null && v !== undefined) kept[k] = v;
    if (Object.keys(kept).length > 0) body.fields = kept;
  }
  return body;
}

async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** The SHA-256 of one stored event. */
export async function hashEvent(event: StoredEvent): Promise<Uint8Array<ArrayBuffer>> {
  return sha256(`opentrail.event.v${CHECKPOINT_VERSION}\n${canonicalJson(eventBody(event))}`);
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

interface Hashed {
  root: string;
  /** Each event's full hash, base64url. */
  hashes: string[];
  /** The first DIGEST_BYTES of each event hash, as hex. */
  digests: string[];
  /** The same bytes, joined, base64url. */
  digestData: string;
}

async function hashEvents(events: readonly StoredEvent[]): Promise<Hashed> {
  const all = new Uint8Array(events.length * 32);
  const short = new Uint8Array(events.length * DIGEST_BYTES);
  const digests: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < events.length; i++) {
    const h = await hashEvent(events[i] as StoredEvent);
    hashes.push(toBase64Url(h));
    all.set(h, i * 32);
    const prefix = h.subarray(0, DIGEST_BYTES);
    short.set(prefix, i * DIGEST_BYTES);
    digests.push(toHex(prefix));
  }
  return { root: toBase64Url(await sha256(all)), hashes, digests, digestData: toBase64Url(short) };
}

const versionOf = (columns: readonly string[]) => (columns.length > 0 ? COLUMNS_VERSION : CHECKPOINT_VERSION);

/** The checkpoint's own hash: its fields, the digests, the plugin columns and the previous hash. */
async function checkpointHash(
  cp: Omit<Checkpoint, "hash" | "signature">,
  digestData: string,
  columns: readonly string[],
): Promise<string> {
  const v = versionOf(columns);
  const body = {
    v,
    columns: columns.length > 0 ? columns : undefined,
    seq: cp.seq,
    afterId: cp.afterId,
    toId: cp.toId,
    count: cp.count,
    root: cp.root,
    digests: toBase64Url(await sha256(digestData)),
    previousHash: cp.previousHash,
    createdAt: cp.createdAt.toISOString(),
  };
  return toBase64Url(await sha256(`opentrail.checkpoint.v${v}\n${canonicalJson(body)}`));
}

const rowKey = (seq: number) => String(seq).padStart(KEY_WIDTH, "0");

interface ParsedRow {
  key: string;
  checkpoint: Checkpoint;
  version: number;
  digestData: string;
  /** The plugin columns its events hold values in, by field name. */
  columns: string[];
}

function asDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const optionalString = (v: unknown): string | null | undefined =>
  v === null || v === undefined || v === "" ? null : typeof v === "string" ? v : undefined;

/** Reads a checkpoint row. Returns `null` when a field is missing or has the wrong type. */
function parseRow(row: Record<string, unknown>): ParsedRow | null {
  let digests = row.digests;
  if (typeof digests === "string") {
    try {
      digests = JSON.parse(digests);
    } catch {
      return null;
    }
  }
  const { data, columns = [] } = (digests ?? {}) as { data?: unknown; columns?: unknown };
  const seq = Number(row.seq);
  const count = Number(row.count);
  const version = Number(row.version);
  const createdAt = asDate(row.createdAt);
  const afterId = optionalString(row.afterId);
  const previousHash = optionalString(row.previousHash);
  const strings = [row.id, row.toId, row.root, row.hash, row.signature];
  if (
    typeof data !== "string" ||
    !Array.isArray(columns) ||
    !columns.every((c) => typeof c === "string") ||
    !Number.isSafeInteger(seq) ||
    !Number.isSafeInteger(count) ||
    !Number.isSafeInteger(version) ||
    !createdAt ||
    afterId === undefined ||
    previousHash === undefined ||
    !strings.every((s) => typeof s === "string" && s.length > 0)
  ) {
    return null;
  }
  return {
    key: row.id as string,
    version,
    digestData: data,
    columns,
    checkpoint: {
      seq,
      afterId,
      toId: row.toId as string,
      count,
      root: row.root as string,
      previousHash,
      hash: row.hash as string,
      signature: row.signature as string,
      createdAt,
    },
  };
}

function toRow(cp: Checkpoint, digestData: string, columns: string[]): Record<string, unknown> {
  return {
    id: rowKey(cp.seq),
    seq: cp.seq,
    afterId: cp.afterId,
    toId: cp.toId,
    count: cp.count,
    root: cp.root,
    digests: { size: DIGEST_BYTES, data: digestData, ...(columns.length > 0 ? { columns } : {}) },
    previousHash: cp.previousHash,
    hash: cp.hash,
    signature: cp.signature,
    version: versionOf(columns),
    createdAt: cp.createdAt,
  };
}

/**
 * A signed revision of one checkpoint's range, written by `acceptLate()`: the
 * range as it is now, with the events that came into it late. It links to
 * the hash it revises, the checkpoint's or the revision before it.
 */
interface Revision {
  key: string;
  seq: number;
  /** 1 for a checkpoint's first revision, then counting up. */
  run: number;
  afterId: string | null;
  toId: string;
  count: number;
  root: string;
  digestData: string;
  previousHash: string;
  reason: string;
  /** The ids it took in, in id order. */
  accepted: string[];
  hash: string;
  signature: string;
  version: number;
  createdAt: Date;
}

type RevisionBody = Omit<Revision, "key" | "hash" | "signature" | "version">;

const revisionKey = (seq: number, run: number) => `${rowKey(seq)}.${String(run).padStart(REVISION_WIDTH, "0")}`;
const isRevisionKey = (key: string) => key.includes(".");

async function revisionHash(r: RevisionBody): Promise<string> {
  const body = {
    v: CHECKPOINT_VERSION,
    seq: r.seq,
    run: r.run,
    afterId: r.afterId,
    toId: r.toId,
    count: r.count,
    root: r.root,
    digests: toBase64Url(await sha256(r.digestData)),
    previousHash: r.previousHash,
    reason: r.reason,
    accepted: r.accepted,
    createdAt: r.createdAt.toISOString(),
  };
  return toBase64Url(await sha256(`opentrail.revision.v${CHECKPOINT_VERSION}\n${canonicalJson(body)}`));
}

/** Reads a revision row. Returns `null` when a field is missing or has the wrong type. */
function parseRevision(row: Record<string, unknown>): Revision | null {
  const parsed = parseRow(row);
  let digests = row.digests;
  if (typeof digests === "string") {
    try {
      digests = JSON.parse(digests);
    } catch {
      return null;
    }
  }
  const { run, reason, accepted } = (digests ?? {}) as { run?: unknown; reason?: unknown; accepted?: unknown };
  if (
    !parsed?.checkpoint.previousHash ||
    !Number.isSafeInteger(run) ||
    typeof reason !== "string" ||
    !Array.isArray(accepted) ||
    !accepted.every((id) => typeof id === "string")
  ) {
    return null;
  }
  const { checkpoint: c } = parsed;
  return {
    key: parsed.key,
    seq: c.seq,
    run: run as number,
    afterId: c.afterId,
    toId: c.toId,
    count: c.count,
    root: c.root,
    digestData: parsed.digestData,
    previousHash: c.previousHash as string,
    reason,
    accepted: accepted as string[],
    hash: c.hash,
    signature: c.signature,
    version: parsed.version,
    createdAt: c.createdAt,
  };
}

/** A revision is stored in the checkpoint table, in a checkpoint's columns. */
function revisionRow(r: Revision): Record<string, unknown> {
  return {
    id: r.key,
    seq: r.seq,
    afterId: r.afterId,
    toId: r.toId,
    count: r.count,
    root: r.root,
    digests: { size: DIGEST_BYTES, data: r.digestData, run: r.run, reason: r.reason, accepted: r.accepted },
    previousHash: r.previousHash,
    hash: r.hash,
    signature: r.signature,
    version: r.version,
    createdAt: r.createdAt,
  };
}

/** Whether `inner` is `outer` with items left out, the order kept. */
function isSubsequence(inner: readonly string[], outer: readonly string[]): boolean {
  let i = 0;
  for (const item of outer) if (item === inner[i]) i++;
  return i === inner.length;
}

/** Splits the stored digest bytes back into one hex string per event. */
function splitDigests(data: string): string[] | null {
  const bytes = fromBase64Url(data);
  if (!bytes || bytes.length % DIGEST_BYTES !== 0) return null;
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += DIGEST_BYTES) out.push(toHex(bytes.subarray(i, i + DIGEST_BYTES)));
  return out;
}

/**
 * Lines the events as they are now up with the digests the checkpoint kept,
 * and names the first event that differs.
 */
/** Whether an event says it happened at another time than its id. `log()` never writes one. */
const isMisdated = (e: StoredEvent) => e.occurredAt.getTime() !== idTimestamp(e.id);

function locate(
  seq: number,
  now: readonly { id: string; digest: string }[],
  kept: readonly string[],
): VerifyProblem | null {
  let i = 0;
  let j = 0;
  while (i < kept.length || j < now.length) {
    const k = kept[i];
    const n = now[j];
    if (k !== undefined && n !== undefined && k === n.digest) {
      i++;
      j++;
      continue;
    }
    const prev = now[j - 1]?.id ?? null;
    const added = (id: string): VerifyProblem => ({
      kind: "added",
      checkpoint: seq,
      eventId: id,
      message: `Event ${id} was added after checkpoint ${seq} was made, inside the range it covers.`,
    });
    const deleted = (): VerifyProblem => ({
      kind: "deleted",
      checkpoint: seq,
      after: prev,
      before: n?.id ?? null,
      message:
        `An event covered by checkpoint ${seq} was deleted` +
        (prev && n ? `, between ${prev} and ${n.id}.` : prev ? `, after ${prev}.` : n ? `, before ${n.id}.` : "."),
    });
    if (k === undefined && n !== undefined) return added(n.id);
    if (n === undefined) return deleted();
    if (now[j + 1]?.digest === k) return added(n.id);
    if (kept[i + 1] === n.digest) return deleted();
    return {
      kind: "changed",
      checkpoint: seq,
      eventId: n.id,
      message: `Event ${n.id} was changed after checkpoint ${seq} was made.`,
    };
  }
  return null;
}

/** One event a retention run kept, because a legal hold covers it. */
export interface KeptEvent {
  /** Its place in the checkpoint's range, from 0. */
  i: number;
  id: string;
  /** Its full SHA-256, base64url, so `verify()` checks it as strictly as before. */
  hash: string;
}

/**
 * Written by `prune()` before it removes events from a checkpoint's range: which
 * events are kept, signed like a checkpoint. `verify()` then accepts
 * the missing events, and only those.
 */
interface RetentionRecord {
  key: string;
  seq: number;
  run: number;
  checkpointHash: string;
  kept: KeptEvent[];
  removed: number;
  hash: string;
  signature: string;
  version: number;
  createdAt: Date;
}

type RecordBody = Omit<RetentionRecord, "key" | "hash" | "signature" | "version">;

/** Records sort by checkpoint, then by run. */
const recordKey = (seq: number, run: number) => `${rowKey(seq)}.${String(run).padStart(6, "0")}`;

async function recordHash(r: RecordBody): Promise<string> {
  const body = {
    v: CHECKPOINT_VERSION,
    seq: r.seq,
    run: r.run,
    checkpointHash: r.checkpointHash,
    kept: r.kept.map((k) => [k.i, k.id, k.hash]),
    removed: r.removed,
    createdAt: r.createdAt.toISOString(),
  };
  return toBase64Url(await sha256(`opentrail.retention.v${CHECKPOINT_VERSION}\n${canonicalJson(body)}`));
}

/** Reads a retention record row. Returns `null` when a field is missing or has the wrong type. */
function parseRecord(row: Record<string, unknown>): RetentionRecord | null {
  let kept = row.kept;
  if (typeof kept === "string") {
    try {
      kept = JSON.parse(kept);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(kept)) return null;
  const entries: KeptEvent[] = [];
  for (const k of kept) {
    if (!Array.isArray(k) || k.length !== 3) return null;
    const [i, id, hash] = k as unknown[];
    if (!Number.isSafeInteger(i) || typeof id !== "string" || typeof hash !== "string") return null;
    entries.push({ i: i as number, id, hash });
  }
  const seq = Number(row.seq);
  const run = Number(row.run);
  const removed = Number(row.removed);
  const version = Number(row.version);
  const createdAt = asDate(row.createdAt);
  const strings = [row.id, row.checkpointHash, row.hash, row.signature];
  if (
    !Number.isSafeInteger(seq) ||
    !Number.isSafeInteger(run) ||
    !Number.isSafeInteger(removed) ||
    !Number.isSafeInteger(version) ||
    !createdAt ||
    !strings.every((v) => typeof v === "string" && v.length > 0)
  ) {
    return null;
  }
  return {
    key: row.id as string,
    seq,
    run,
    checkpointHash: row.checkpointHash as string,
    kept: entries,
    removed,
    hash: row.hash as string,
    signature: row.signature as string,
    version,
    createdAt,
  };
}

function recordRow(r: RetentionRecord): Record<string, unknown> {
  return {
    id: r.key,
    seq: r.seq,
    run: r.run,
    checkpointHash: r.checkpointHash,
    kept: r.kept.map((k) => [k.i, k.id, k.hash]),
    removed: r.removed,
    hash: r.hash,
    signature: r.signature,
    version: r.version,
    createdAt: r.createdAt,
  };
}

/** What `prune()` asks the checkpoint code to do. */
export interface PruneRequest {
  /** Only checkpoints whose last event is below this id are touched. */
  cutoff: string;
  /**
   * Reads the active legal holds and the sinks' delivery marks, and returns
   * why an event stays: `"hold"`, `"delivery"`, or `undefined` when it can
   * go. Called for each checkpoint.
   */
  keep(): Promise<(event: StoredEvent) => "hold" | "delivery" | undefined>;
  /**
   * Reads the active legal holds again, and says whether one covers an event.
   * Called after `archive`, which can take minutes, and before each delete.
   */
  held(): Promise<(event: StoredEvent) => boolean>;
  /** Called with each batch just before it is removed. */
  archive?(events: StoredEvent[]): Promise<void>;
  /** Stop once this many events were removed. */
  maxEvents: number;
  /** Count what would be removed: check the ranges, but write and remove nothing. */
  dryRun?: boolean;
}

export interface PruneResult {
  removed: number;
  held: number;
  /** Old events kept because a sink hasn't sent them yet. */
  undelivered: number;
  /** `false` when `maxEvents` stopped the run early. */
  done: boolean;
  /** Old events not yet covered by a checkpoint, which wait for one. */
  waiting: boolean;
  /** Set when a checkpoint or its events don't check out. Nothing more is removed then. */
  problem?: VerifyProblem;
}

interface Deps {
  adapter: OpentrailAdapter;
  config: CheckpointConfig;
  ensureInit(): Promise<void>;
  /** Logs that `acceptLate()` took events in, with the actor of the current context. */
  log(event: {
    action: typeof LATE_ACTION;
    target: { type: "checkpoint"; id: string };
    metadata: { events: string[]; reason: string };
  }): Promise<unknown>;
  /** The retention record table, when retention is on. */
  retentionTable?: string;
  /** The plugins' columns this instance reads, by field name. */
  columns: readonly string[];
}

/** The ids an `audit_log.late_accepted` event says were accepted. */
function acceptedIn(e: StoredEvent): string[] {
  if (e.action !== LATE_ACTION) return [];
  const ids = (e.metadata as { events?: unknown } | null)?.events;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

type CheckpointAdapter = OpentrailAdapter &
  Required<Pick<OpentrailAdapter, "readAfter" | "readRows" | "insertRow" | "getRow">>;

const ED25519 = { name: "Ed25519" };
/** An Ed25519 signature starts with this; an HMAC signature has no prefix. */
const ED25519_PREFIX = "ed25519:";

async function importEd(format: "pkcs8" | "spki", bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const kind = format === "pkcs8" ? "private" : "public";
  try {
    // The private key is extractable so its public key can be read from it.
    return await crypto.subtle.importKey(format, bytes, ED25519, format === "pkcs8", [
      format === "pkcs8" ? "sign" : "verify",
    ]);
  } catch {
    throw new OpentrailError(
      "CONFIG",
      `checkpoints.${kind}Key isn't an Ed25519 ${kind} key. Make a pair with \`opentrail keygen\`.`,
    );
  }
}

/**
 * Checkpoints: every so often, the events written since the last checkpoint
 * are hashed together with the last checkpoint's hash, and the result is
 * signed and stored. `verify()` does it all again and names the first event
 * or checkpoint that doesn't match. Nothing here runs inside `log()`.
 */
export function createCheckpoints(deps: Deps) {
  const { secrets, privateKey, publicKeys, secretUntil, tableName, maxEvents, delay } = deps.config;
  /** With a key pair, a signature made with the secret counts only up to `secretUntil`. */
  const keyPair = privateKey !== undefined || publicKeys.length > 0;
  const bySecret = (signature: string) => !signature.startsWith(ED25519_PREFIX);

  let edKeys: Promise<{ sign?: CryptoKey; verify: CryptoKey[] }> | undefined;
  /** The Ed25519 keys: the private key, and every public key, the private key's own included. */
  const getEdKeys = () => {
    edKeys ??= (async () => {
      const verify = await Promise.all(publicKeys.map((k) => importEd("spki", k)));
      if (!privateKey) return { verify };
      const sign = await importEd("pkcs8", privateKey);
      // A private key's JWK holds its public key as x.
      const { x } = await crypto.subtle.exportKey("jwk", sign);
      verify.push(await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x }, ED25519, false, ["verify"]));
      return { sign, verify };
    })();
    return edKeys;
  };

  let keys: Promise<CryptoKey[]> | undefined;
  const getKeys = () => {
    keys ??= Promise.all(secrets.map((s) => hmacKey(s, "checkpoints", ["sign", "verify"])));
    return keys;
  };

  async function sign(hash: string): Promise<string> {
    if (privateKey) {
      const { sign: key } = await getEdKeys();
      const signature = await crypto.subtle.sign(ED25519, key as CryptoKey, encoder.encode(hash));
      return ED25519_PREFIX + toBase64Url(new Uint8Array(signature));
    }
    // With only a public key, a checkpoint signed with the secret would fail its own verify().
    const [key] = keyPair ? [] : await getKeys();
    if (!key) {
      throw new OpentrailError(
        "CONFIG",
        "This instance can only verify checkpoints: it has checkpoints.publicKey, but no privateKey to sign with.",
      );
    }
    return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(hash))));
  }

  /** `secretToo`: whether a signature made with the secret counts, next to a key pair. */
  async function signedByUs(hash: string, signature: string, secretToo: boolean): Promise<boolean> {
    if (!bySecret(signature)) {
      const bytes = fromBase64Url(signature.slice(ED25519_PREFIX.length));
      if (bytes?.length !== 64) return false;
      for (const key of (await getEdKeys()).verify) {
        if (await crypto.subtle.verify(ED25519, key, bytes, encoder.encode(hash))) return true;
      }
      return false;
    }
    if (keyPair && !secretToo) return false;
    const mac = fromBase64Url(signature);
    if (!mac) return false;
    for (const key of await getKeys()) {
      // crypto.subtle.verify compares in constant time.
      if (await crypto.subtle.verify("HMAC", key, mac, encoder.encode(hash))) return true;
    }
    return false;
  }

  function requireAdapter(): CheckpointAdapter {
    const { adapter } = deps;
    if (!adapter.readAfter || !adapter.readRows || !adapter.insertRow || !adapter.getRow) {
      throw new OpentrailError(
        "CONFIG",
        `The ${adapter.id} adapter can't make checkpoints: it needs readAfter, readRows, insertRow and getRow.`,
      );
    }
    return adapter as CheckpointAdapter;
  }

  async function latest(adapter: CheckpointAdapter): Promise<Checkpoint | null> {
    const [newest] = await adapter.readRows(tableName, { limit: 1, order: "desc" });
    if (!newest) return null;
    // A revision of the newest checkpoint sorts after it.
    const key = String(newest.id);
    const row = isRevisionKey(key) ? await adapter.getRow(tableName, key.slice(0, key.indexOf("."))) : newest;
    const parsed = row ? parseRow(row) : null;
    if (!parsed) {
      throw new OpentrailError("CONFIG", `The newest row in ${tableName} isn't a checkpoint Opentrail can read.`);
    }
    return parsed.checkpoint;
  }

  async function build(head: Checkpoint | null, events: StoredEvent[]) {
    const hashed = await hashEvents(events);
    const last = events[events.length - 1] as StoredEvent;
    const body = {
      seq: (head?.seq ?? 0) + 1,
      afterId: head?.toId ?? null,
      toId: last.id,
      count: events.length,
      root: hashed.root,
      previousHash: head?.hash ?? null,
      createdAt: new Date(),
    };
    const columns = [...new Set(events.flatMap((e) => Object.keys(eventBody(e).fields ?? {})))].sort();
    const hash = await checkpointHash(body, hashed.digestData, columns);
    const checkpoint: Checkpoint = { ...body, hash, signature: await sign(hash) };
    return { checkpoint, digestData: hashed.digestData, columns };
  }

  /**
   * The next events to cover: up to `maxEvents` after `afterId`, older than
   * `cutoff`. Misdated ones are passed over, however many there are, so
   * `verify()` names them and they can be removed.
   */
  async function nextEvents(adapter: CheckpointAdapter, afterId: string | undefined, cutoff: string) {
    const events: StoredEvent[] = [];
    let after = afterId;
    while (events.length < maxEvents) {
      const limit = maxEvents - events.length;
      const rows = await adapter.readAfter(after === undefined ? { limit } : { after, limit });
      for (const row of rows) {
        if (row.id >= cutoff) return events;
        if (!isMisdated(row)) events.push(row);
      }
      if (rows.length < limit) break;
      after = rows[rows.length - 1]?.id;
    }
    return events;
  }

  async function checkpoint(opts: CheckpointRunOptions = {}): Promise<CheckpointReport> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    const max = Math.max(1, Math.floor(opts.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS));
    // Only events made before this are covered: younger ones may still be in an open transaction.
    const cutoff = minIdAt(Date.now() - delay);
    const created: Checkpoint[] = [];
    let head = await latest(adapter);
    while (created.length < max) {
      const events = await nextEvents(adapter, head?.toId, cutoff);
      if (events.length === 0) break;
      const { checkpoint: cp, digestData, columns } = await build(head, events);
      await adapter.insertRow(tableName, toRow(cp, digestData, columns));
      const row = await adapter.getRow(tableName, rowKey(cp.seq));
      const stored = row ? parseRow(row) : null;
      if (!stored) throw new OpentrailError("WRITE_FAILED", `Checkpoint ${cp.seq} wasn't stored in ${tableName}.`);
      if (stored.checkpoint.hash !== cp.hash) {
        // Another process made this checkpoint first. Go on from it.
        head = stored.checkpoint;
        continue;
      }
      created.push(cp);
      head = cp;
      if (events.length < maxEvents) break;
    }
    return { created, head };
  }

  /** Every event after `afterId` up to and including `toId`, oldest first. */
  async function readRange(adapter: CheckpointAdapter, afterId: string | null, toId: string): Promise<StoredEvent[]> {
    const out: StoredEvent[] = [];
    let after = afterId ?? undefined;
    for (;;) {
      const rows = await adapter.readAfter(after === undefined ? { limit: READ_PAGE } : { after, limit: READ_PAGE });
      for (const row of rows) {
        if (row.id > toId) return out;
        out.push(row);
      }
      const last = rows[rows.length - 1];
      if (!last || rows.length < READ_PAGE) return out;
      after = last.id;
    }
  }

  /** Reads the rows of `table` in key order, a page at a time. */
  function rowReader(adapter: CheckpointAdapter, table: string | undefined) {
    let after: string | undefined;
    let buffer: Record<string, unknown>[] = [];
    let finished = table === undefined;
    return {
      async peek(): Promise<Record<string, unknown> | undefined> {
        if (buffer.length === 0 && !finished) {
          buffer = await adapter.readRows(
            table as string,
            after === undefined ? { limit: ROW_PAGE } : { after, limit: ROW_PAGE },
          );
          if (buffer.length < ROW_PAGE) finished = true;
          const last = buffer[buffer.length - 1];
          if (last) after = String(last.id);
        }
        return buffer[0];
      },
      async next(): Promise<Record<string, unknown> | undefined> {
        const row = await this.peek();
        buffer.shift();
        return row;
      },
    };
  }

  /** What a checkpoint covers, as its newest revision says when `acceptLate()` revised it. */
  interface Covered {
    cp: Checkpoint;
    /** The checkpoint's hash, or its newest revision's. Retention records are made against it. */
    hash: string;
    count: number;
    root: string;
    digests: string[];
    /** The newest revision's number, 0 when there is none. */
    run: number;
    /** The ids of the events its revisions took in. */
    accepted: string[];
  }

  type CheckedRow = { covered: Covered } | { problem: VerifyProblem };

  /**
   * Next to a key pair, what is wrong with who signed `cp`. The secret may have
   * signed the checkpoints up to `secretUntil`, whose hash ties down every one
   * before it, and none after. `cp` is `null` for the end of the chain.
   */
  function secretProblem(cp: Checkpoint | null, prev: Checkpoint | null): string | undefined {
    const how =
      "If the secret signed it before you set the key pair, set checkpoints.secretUntil to the hash of the last checkpoint it signed. Otherwise it was forged.";
    if (cp && bySecret(cp.signature)) {
      if (secretUntil !== undefined && (!prev || (bySecret(prev.signature) && prev.hash !== secretUntil))) return;
      return `Checkpoint ${cp.seq} is signed with the secret, not with the key pair. ${how}`;
    }
    if (!prev && secretUntil !== undefined) {
      return "The checkpoints the secret signed, up to checkpoints.secretUntil, are gone.";
    }
    if (prev && bySecret(prev.signature) && prev.hash !== secretUntil) {
      return `Checkpoint ${prev.seq} is the last one signed with the secret, but its hash isn't checkpoints.secretUntil. The log was signed again, or the setting is wrong.`;
    }
    return undefined;
  }

  /** Checks one checkpoint row: its place, its link to `prev`, its hash and its signature. */
  async function checkRow(row: Record<string, unknown>, prev: Checkpoint | null): Promise<CheckedRow> {
    const expected = (prev?.seq ?? 0) + 1;
    const bad = (message: string): CheckedRow => ({ problem: { kind: "checkpoint", checkpoint: expected, message } });
    const parsed = parseRow(row);
    if (!parsed) return bad(`Checkpoint ${expected} can't be read: a field is missing or has the wrong type.`);
    const { checkpoint: cp } = parsed;
    if (cp.seq > expected || parsed.key > rowKey(expected)) return bad(`Checkpoint ${expected} is missing.`);
    if (cp.seq !== expected || parsed.key !== rowKey(cp.seq)) {
      return bad(`Checkpoint ${expected} was changed: its number doesn't match its place.`);
    }
    if (parsed.version !== CHECKPOINT_VERSION && parsed.version !== COLUMNS_VERSION) {
      return bad(`Checkpoint ${cp.seq} has version ${parsed.version}, which this Opentrail can't check.`);
    }
    if (cp.afterId !== (prev?.toId ?? null) || cp.previousHash !== (prev?.hash ?? null)) {
      return bad(`Checkpoint ${cp.seq} doesn't follow on from checkpoint ${cp.seq - 1}.`);
    }
    if (parsed.version !== versionOf(parsed.columns)) return bad(`Checkpoint ${cp.seq} was changed after it was made.`);
    if ((await checkpointHash(cp, parsed.digestData, parsed.columns)) !== cp.hash) {
      return bad(`Checkpoint ${cp.seq} was changed after it was made.`);
    }
    const wrongKind = keyPair ? secretProblem(cp, prev) : undefined;
    if (wrongKind) return bad(wrongKind);
    if (!(await signedByUs(cp.hash, cp.signature, true))) {
      return bad(
        `Checkpoint ${cp.seq} wasn't signed with any of the checkpoint keys. Check the secret and checkpoints.publicKey; otherwise it was forged.`,
      );
    }
    const unread = parsed.columns.filter((c) => !deps.columns.includes(c));
    if (unread.length > 0) {
      return bad(
        `Checkpoint ${cp.seq} covers events with values in ${unread.length === 1 ? "a plugin column" : "plugin columns"} this instance doesn't read: ${unread.join(", ")}. ` +
          "Add the plugin that declares it back, or a plugin with only that schema.",
      );
    }
    const digests = splitDigests(parsed.digestData);
    if (!digests || digests.length !== cp.count) return bad(`Checkpoint ${cp.seq} has damaged digests.`);
    return { covered: { cp, hash: cp.hash, count: cp.count, root: cp.root, digests, run: 0, accepted: [] } };
  }

  /** Checks one revision of `prev.cp`: its place, its link to `prev`, its hash, its signature, and that it only adds. */
  async function checkRevision(row: Record<string, unknown>, prev: Covered): Promise<CheckedRow> {
    const { cp } = prev;
    const bad = (message: string): CheckedRow => ({ problem: { kind: "checkpoint", checkpoint: cp.seq, message } });
    const r = parseRevision(row);
    if (!r) return bad(`A revision of checkpoint ${cp.seq} can't be read: a field is missing or has the wrong type.`);
    if (r.seq !== cp.seq || r.key !== revisionKey(cp.seq, prev.run + 1)) {
      return bad(`Revision ${prev.run + 1} of checkpoint ${cp.seq} is missing or out of place.`);
    }
    if (r.version !== CHECKPOINT_VERSION) {
      return bad(`A revision of checkpoint ${cp.seq} has version ${r.version}, which this Opentrail can't check.`);
    }
    if (r.afterId !== cp.afterId || r.toId !== cp.toId || r.previousHash !== prev.hash) {
      return bad(`Revision ${r.run} of checkpoint ${cp.seq} doesn't follow on from what it revises.`);
    }
    if ((await revisionHash(r)) !== r.hash) {
      return bad(`Revision ${r.run} of checkpoint ${cp.seq} was changed after it was made.`);
    }
    if (!(await signedByUs(r.hash, r.signature, bySecret(cp.signature)))) {
      return bad(`Revision ${r.run} of checkpoint ${cp.seq} wasn't signed with any of the checkpoint keys.`);
    }
    const digests = splitDigests(r.digestData);
    if (
      !digests ||
      digests.length !== r.count ||
      r.count !== prev.count + r.accepted.length ||
      r.accepted.length === 0 ||
      !isSubsequence(prev.digests, digests)
    ) {
      return bad(`Revision ${r.run} of checkpoint ${cp.seq} is damaged.`);
    }
    return {
      covered: {
        cp,
        hash: r.hash,
        count: r.count,
        root: r.root,
        digests,
        run: r.run,
        accepted: [...prev.accepted, ...r.accepted],
      },
    };
  }

  /** Reads the revisions that follow a checkpoint's row, and returns what it covers as the newest one says. */
  async function revised(rows: ReturnType<typeof rowReader>, covered: Covered): Promise<CheckedRow> {
    const prefix = `${rowKey(covered.cp.seq)}.`;
    let now = covered;
    for (let row = await rows.peek(); row && String(row.id).startsWith(prefix); row = await rows.peek()) {
      await rows.next();
      const checked = await checkRevision(row, now);
      if ("problem" in checked) return checked;
      now = checked.covered;
    }
    return { covered: now };
  }

  const recordProblem = (seq: number, message: string) => ({
    problem: { kind: "retention" as const, checkpoint: seq, message },
  });
  const unreadable = (seq: number) =>
    recordProblem(seq, `A retention record for checkpoint ${seq} or later can't be read.`);

  /** Checks a retention record against the range it is about, and its signature. */
  async function checkRecord(
    covered: Covered,
    r: RetentionRecord,
  ): Promise<{ record: RetentionRecord } | { problem: VerifyProblem }> {
    const { seq } = covered.cp;
    if (r.key !== recordKey(r.seq, r.run) || r.version !== CHECKPOINT_VERSION) {
      return recordProblem(seq, `The retention record for checkpoint ${seq} was changed.`);
    }
    if (r.checkpointHash !== covered.hash || (await recordHash(r)) !== r.hash) {
      return recordProblem(seq, `The retention record for checkpoint ${seq} was changed after it was made.`);
    }
    if (!(await signedByUs(r.hash, r.signature, bySecret(covered.cp.signature)))) {
      return recordProblem(
        seq,
        `The retention record for checkpoint ${seq} wasn't signed with any of the checkpoint keys.`,
      );
    }
    let last = -1;
    for (const k of r.kept) {
      if (k.i <= last || k.i >= covered.count) {
        return recordProblem(seq, `The retention record for checkpoint ${seq} is damaged.`);
      }
      last = k.i;
    }
    return { record: r };
  }

  /** Reads the retention records alongside the checkpoints. */
  function recordReader(adapter: CheckpointAdapter) {
    const rows = rowReader(adapter, deps.retentionTable);
    /** The newest record for `cp`, checked, or `null` when retention never removed events from its range. */
    return async (covered: Covered): Promise<{ record: RetentionRecord | null } | { problem: VerifyProblem }> => {
      const { seq } = covered.cp;
      let latest: RetentionRecord | null = null;
      for (let row = await rows.peek(); row; row = await rows.peek()) {
        const r = parseRecord(row);
        if (!r) return unreadable(seq);
        if (r.seq > seq) break;
        await rows.next();
        if (r.seq === seq) latest = r;
      }
      return latest ? checkRecord(covered, latest) : { record: null };
    };
  }

  /**
   * Reads and checks the events in a checkpoint's range. A `prune()` on
   * another server signs its record before it deletes, so events may be gone
   * that the record read earlier doesn't account for: when the range doesn't
   * match, it is checked again with the next record, if there is one by now.
   */
  async function checkCovered(
    adapter: CheckpointAdapter,
    covered: Covered,
    known: RetentionRecord | null,
  ): Promise<
    { record: RetentionRecord | null; range: StoredEvent[]; matched: Matched[] } | { problem: VerifyProblem }
  > {
    const { cp } = covered;
    let record = known;
    for (;;) {
      const range = await readRange(adapter, cp.afterId, cp.toId);
      const result = await checkRange(covered, record, range);
      if (!("problem" in result)) return { record, range, matched: result.matched };
      const table = deps.retentionTable;
      if (!table && result.problem.kind === "deleted") {
        result.problem.message +=
          " If retention removes old events here, this instance needs the retention option too, to read its signed records.";
      }
      const row = table ? await adapter.getRow(table, recordKey(cp.seq, (record?.run ?? 0) + 1)) : null;
      if (!row) return result;
      const parsed = parseRecord(row);
      if (!parsed) return unreadable(cp.seq);
      const next = await checkRecord(covered, parsed);
      if ("problem" in next) return next;
      record = next.record;
    }
  }

  /**
   * Whether an event missing from a checkpoint may have committed late: its
   * id, made by the writer's clock, is at most LATE_BOUND older than the
   * checkpoint's cutoff. A long transaction or a slow clock gives such an id.
   * Someone who can write to the database can make one too, so this only
   * picks the message: the event fails `verify()` either way.
   */
  const mayBeLate = (cp: Checkpoint, e: StoredEvent) =>
    idTimestamp(e.id) >= cp.createdAt.getTime() - delay - LATE_BOUND;

  const misdatedProblem = (cp: Checkpoint, e: StoredEvent): VerifyProblem => ({
    kind: "misdated",
    checkpoint: cp.seq,
    eventId: e.id,
    message:
      `Event ${e.id} says it happened at ${e.occurredAt.toISOString()}, which isn't the time in its id ` +
      `(${new Date(idTimestamp(e.id)).toISOString()}). Opentrail always writes the same time in both, so the row was written another way.`,
  });

  const lateProblem = (cp: Checkpoint, id: string): VerifyProblem => ({
    kind: "late",
    checkpoint: cp.seq,
    eventId: id,
    message:
      `Event ${id} is inside the range of checkpoint ${cp.seq} but wasn't there when the checkpoint was made. ` +
      "Most likely its transaction committed after the checkpoint, or the server that wrote it has a slow clock: " +
      "set checkpoints.delay above your longest transaction plus clock skew. Otherwise someone added it. " +
      `Once you know it's genuine, accept it: audit.acceptLate({ events: ["${id}"], reason }), ` +
      `or opentrail accept-late ${id} --reason "...".`,
  });

  /**
   * When the only difference is events added to the range, each of which is
   * misdated or may have committed late, names the first. The other events
   * must still give the checkpoint's root exactly, so nothing changed or
   * deleted hides here.
   */
  async function onlyAdded(covered: Covered, range: StoredEvent[], hashed: Hashed): Promise<VerifyProblem | null> {
    const { cp } = covered;
    const known = new Set(covered.digests);
    const added = range.filter((_, i) => !known.has(hashed.digests[i] as string));
    if (added.length === 0 || !added.every((e) => isMisdated(e) || mayBeLate(cp, e))) return null;
    const rest = range.filter((_, i) => known.has(hashed.digests[i] as string));
    if (rest.length !== covered.count || (await hashEvents(rest)).root !== covered.root) return null;
    const misdated = added.find(isMisdated);
    return misdated ? misdatedProblem(cp, misdated) : lateProblem(cp, (added[0] as StoredEvent).id);
  }

  interface Matched {
    event: StoredEvent;
    /** Its place in the checkpoint's range. */
    i: number;
    hash: string;
  }

  /**
   * Checks the events in a checkpoint's range as they are now. Without a
   * retention record they must be exactly the ones it covered. With one, they
   * may be fewer, but in order, unchanged, and every event the record kept
   * must still be there.
   */
  async function checkRange(
    covered: Covered,
    record: RetentionRecord | null,
    range: StoredEvent[],
  ): Promise<{ matched: Matched[] } | { problem: VerifyProblem }> {
    const { cp, digests } = covered;
    const hashed = await hashEvents(range);
    if (!record) {
      if (hashed.root !== covered.root || range.length !== covered.count) {
        const added = await onlyAdded(covered, range, hashed);
        if (added) return { problem: added };
        const now = range.map((e, i) => ({ id: e.id, digest: hashed.digests[i] as string }));
        return {
          problem: locate(cp.seq, now, digests) ?? {
            kind: "checkpoint",
            checkpoint: cp.seq,
            message: `The events covered by checkpoint ${cp.seq} don't match it.`,
          },
        };
      }
      // Covered by a version that didn't pass over them.
      const misdated = range.find(isMisdated);
      if (misdated) return { problem: misdatedProblem(cp, misdated) };
      return { matched: range.map((event, i) => ({ event, i, hash: hashed.hashes[i] as string })) };
    }
    const matched: Matched[] = [];
    const known = new Set(digests);
    // Events the checkpoint never had: a misdated one, or one that may have committed late. The rest are still checked.
    let misdated: StoredEvent | undefined;
    let late: StoredEvent | undefined;
    let i = 0;
    for (let j = 0; j < range.length; j++) {
      const event = range[j] as StoredEvent;
      if (!known.has(hashed.digests[j] as string) && (isMisdated(event) || mayBeLate(cp, event))) {
        if (isMisdated(event)) misdated ??= event;
        else late ??= event;
        continue;
      }
      while (i < digests.length && digests[i] !== hashed.digests[j]) i++;
      if (i >= digests.length) {
        return {
          problem: {
            kind: "changed",
            checkpoint: cp.seq,
            eventId: event.id,
            message: `Event ${event.id} doesn't match checkpoint ${cp.seq}: it was changed, or added after the checkpoint was made.`,
          },
        };
      }
      matched.push({ event, i, hash: hashed.hashes[j] as string });
      i++;
    }
    const byIndex = new Map(matched.map((m) => [m.i, m]));
    for (const k of record.kept) {
      const m = byIndex.get(k.i);
      if (!m || m.event.id !== k.id) {
        const after = [...matched].reverse().find((x) => x.i < k.i)?.event.id ?? null;
        const before = matched.find((x) => x.i > k.i)?.event.id ?? null;
        return {
          problem: {
            kind: "deleted",
            checkpoint: cp.seq,
            after,
            before,
            message: `Event ${k.id} was deleted. Retention kept it because a legal hold covered it.`,
          },
        };
      }
      if (m.hash !== k.hash) {
        return {
          problem: {
            kind: "changed",
            checkpoint: cp.seq,
            eventId: k.id,
            message: `Event ${k.id} was changed after retention kept it.`,
          },
        };
      }
    }
    if (misdated) return { problem: misdatedProblem(cp, misdated) };
    if (late) return { problem: lateProblem(cp, late.id) };
    return { matched };
  }

  async function verify(opts: VerifyOptions = {}): Promise<VerifyReport> {
    const kept = new Set(typeof opts.expect === "string" ? [opts.expect] : (opts.expect ?? []));
    await deps.ensureInit();
    const adapter = requireAdapter();
    let prev: Checkpoint | null = null;
    let checkpoints = 0;
    let events = 0;
    let removed = 0;
    let accepted = 0;
    // The log says which late events were accepted, the revisions say it again: one can't go without the other.
    const inRevisions = new Set<string>();
    const logged = new Map<string, StoredEvent>();
    const report = (problem?: VerifyProblem): VerifyReport => ({
      ok: !problem,
      checkpoints,
      events,
      removed,
      accepted,
      head: prev,
      coveredUntil: prev ? new Date(idTimestamp(prev.toId)) : null,
      ...(problem ? { problem } : {}),
    });
    const rows = rowReader(adapter, tableName);
    const recordFor = recordReader(adapter);
    for (let row = await rows.next(); row; row = await rows.next()) {
      const checked = await checkRow(row, prev);
      if ("problem" in checked) return report(checked.problem);
      const now = await revised(rows, checked.covered);
      if ("problem" in now) return report(now.problem);
      const { covered } = now;
      const { cp } = covered;
      const found = await recordFor(covered);
      if ("problem" in found) return report(found.problem);
      const result = await checkCovered(adapter, covered, found.record);
      if ("problem" in result) return report(result.problem);
      checkpoints++;
      events += result.range.length;
      accepted += covered.accepted.length;
      for (const id of covered.accepted) inRevisions.add(id);
      for (const e of result.range) for (const id of acceptedIn(e)) logged.set(id, e);
      if (result.record) removed += covered.count - result.range.length;
      prev = cp;
      kept.delete(cp.hash);
    }
    const last = prev as Checkpoint | null;
    const unsigned = keyPair ? secretProblem(null, last) : undefined;
    if (unsigned) return report({ kind: "checkpoint", checkpoint: last?.seq ?? 1, message: unsigned });
    for (const [id, e] of logged) {
      if (inRevisions.has(id)) continue;
      const seq = Number(e.targetId);
      return report({
        kind: "checkpoint",
        checkpoint: seq,
        message:
          `Event ${id} was accepted into checkpoint ${seq}, as event ${e.id} says, ` +
          "but the revision that covered it is gone. Someone deleted it, most likely with the event.",
      });
    }
    const [missing] = kept;
    if (missing !== undefined) {
      return report({
        kind: "checkpoint",
        checkpoint: (last?.seq ?? 0) + 1,
        message:
          `No checkpoint has the hash ${missing} you kept. ` +
          "Checkpoints were deleted from the end, or the log was changed and signed again.",
      });
    }
    return report();
  }

  /** Whether any event is still in the checkpoint's range. */
  async function anyLeft(adapter: CheckpointAdapter, cp: Checkpoint): Promise<boolean> {
    const [first] = await adapter.readAfter(cp.afterId === null ? { limit: 1 } : { after: cp.afterId, limit: 1 });
    return first !== undefined && first.id <= cp.toId;
  }

  /**
   * Signs and stores what stays of a checkpoint's range. `false` when another
   * prune wrote this record first: it removes these events itself.
   */
  async function writeRecord(
    adapter: CheckpointAdapter,
    table: string,
    covered: Covered,
    run: number,
    keep: Matched[],
  ) {
    const { seq } = covered.cp;
    const body: RecordBody = {
      seq,
      run,
      checkpointHash: covered.hash,
      kept: keep.map((m) => ({ i: m.i, id: m.event.id, hash: m.hash })).sort((a, b) => a.i - b.i),
      removed: covered.count - keep.length,
      createdAt: new Date(),
    };
    const hash = await recordHash(body);
    const key = recordKey(seq, run);
    const rec: RetentionRecord = { ...body, key, hash, signature: await sign(hash), version: CHECKPOINT_VERSION };
    await adapter.insertRow(table, recordRow(rec));
    const stored = await adapter.getRow(table, key);
    const back = stored ? parseRecord(stored) : null;
    if (!back) throw new OpentrailError("WRITE_FAILED", `The retention record ${key} wasn't stored in ${table}.`);
    return back.hash === rec.hash;
  }

  /**
   * Removes the events of whole checkpoints older than the cutoff, except
   * those on legal hold. Each range is checked first, so retention never
   * removes the evidence of an edit, and a signed record of what stays is
   * written before anything is deleted.
   */
  async function prune(req: PruneRequest): Promise<PruneResult> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    const table = deps.retentionTable;
    if (!adapter.deleteEvents || !table) {
      throw new OpentrailError("CONFIG", `The ${adapter.id} adapter can't remove events: it needs deleteEvents.`);
    }
    let prev: Checkpoint | null = null;
    let removed = 0;
    let held = 0;
    let undelivered = 0;
    const result = (extra: Partial<PruneResult> = {}): PruneResult => ({
      removed,
      held,
      undelivered,
      done: true,
      waiting: false,
      ...extra,
    });
    const rows = rowReader(adapter, tableName);
    const recordFor = recordReader(adapter);
    for (let row = await rows.next(); row; row = await rows.next()) {
      const checked = await checkRow(row, prev);
      if ("problem" in checked) return result({ problem: checked.problem });
      const now = await revised(rows, checked.covered);
      if ("problem" in now) return result({ problem: now.problem });
      const { covered } = now;
      const { cp } = covered;
      // Only whole checkpoints are removed; this one and the ones after it aren't old enough yet.
      if (cp.toId >= req.cutoff) return result();
      prev = cp;
      const found = await recordFor(covered);
      if ("problem" in found) return result({ problem: found.problem });
      // Retention removed every event of this range before, unless that delete failed half way.
      if (found.record?.kept.length === 0 && !(await anyLeft(adapter, cp))) continue;
      if (removed >= req.maxEvents) return result({ done: false });
      const checkedRange = await checkCovered(adapter, covered, found.record);
      if ("problem" in checkedRange) return result({ problem: checkedRange.problem });
      const { record } = checkedRange;
      const reason = await req.keep();
      const keep: Matched[] = [];
      let remove: Matched[] = [];
      for (const m of checkedRange.matched) {
        const why = reason(m.event);
        if (why === "hold") held++;
        else if (why === "delivery") undelivered++;
        (why ? keep : remove).push(m);
      }
      if (remove.length === 0) continue;
      if (req.dryRun) {
        removed += remove.length;
        continue;
      }
      await req.archive?.(remove.map((m) => m.event));
      /** Moves the events a hold covers by now over to `keep`, and returns the others. */
      const withoutHeld = async (events: Matched[]) => {
        const isHeld = await req.held();
        return events.filter((m) => {
          if (!isHeld(m.event)) return true;
          held++;
          keep.push(m);
          return false;
        });
      };
      remove = await withoutHeld(remove);
      if (remove.length === 0) continue;
      const run = (record?.run ?? 0) + 1;
      if (!(await writeRecord(adapter, table, covered, run, keep))) continue;
      const signed = keep.length;
      // If a delete fails, the record already says these events go: the next run sees them left and removes them.
      for (let k = 0; k < remove.length; k += DELETE_PAGE) {
        const go = await withoutHeld(remove.slice(k, k + DELETE_PAGE));
        if (go.length > 0) removed += await adapter.deleteEvents(go.map((m) => m.event.id));
      }
      // A hold came after the record was signed: sign that its events stay too.
      if (keep.length > signed) await writeRecord(adapter, table, covered, run + 1, keep);
    }
    // Every checkpoint is old enough. Old events after the newest one wait for the next checkpoint.
    const [next] = await adapter.readAfter(prev ? { after: prev.toId, limit: 1 } : { limit: 1 });
    return result({ waiting: next !== undefined && next.id < req.cutoff });
  }

  /**
   * Covers events that came into a checkpoint's range after it was made, once
   * someone has checked them: signs a revision of the range with them in, and
   * the reason. Everything else in the range must still match, and all the new
   * events of a range go in together. Checks everything first, then writes.
   */
  async function acceptLate(req: AcceptLateRequest): Promise<AcceptLateReport> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    const refuse = (message: string) => new OpentrailError("VALIDATION", message);
    const reason = typeof req?.reason === "string" ? req.reason.trim() : "";
    if (!reason) throw refuse("acceptLate() needs a reason: why the events are genuine.");
    if (reason.length > MAX_REASON) throw refuse(`acceptLate()'s reason is longer than ${MAX_REASON} characters.`);
    const ids: unknown = req?.events;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === "string" && id.length > 0)) {
      throw refuse("acceptLate() needs at least one event id.");
    }
    const wanted = new Set(ids as string[]);
    const left = new Set(wanted);
    const plans: { covered: Covered; hashed: Hashed; accepted: string[] }[] = [];
    const failed = (problem: VerifyProblem) =>
      refuse(`verify() finds a problem before the events, so nothing was accepted: ${problem.message}`);

    const rows = rowReader(adapter, tableName);
    const recordFor = recordReader(adapter);
    let prev: Checkpoint | null = null;
    for (let row = await rows.next(); row && left.size > 0; row = await rows.next()) {
      const checked = await checkRow(row, prev);
      if ("problem" in checked) throw failed(checked.problem);
      const now = await revised(rows, checked.covered);
      if ("problem" in now) throw failed(now.problem);
      const { covered } = now;
      const { cp } = covered;
      prev = cp;
      const found = await recordFor(covered);
      if ("problem" in found) throw failed(found.problem);
      const here = [...left].filter((id) => (cp.afterId === null || id > cp.afterId) && id <= cp.toId).sort();
      if (here.length === 0) continue;
      if (found.record) {
        throw refuse(`Retention already removed events from checkpoint ${cp.seq}'s range, so none can be added to it.`);
      }
      const range = await readRange(adapter, cp.afterId, cp.toId);
      const hashed = await hashEvents(range);
      const known = new Set(covered.digests);
      for (const id of here) {
        const i = range.findIndex((e) => e.id === id);
        if (i === -1) throw refuse(`Event ${id} isn't in the database.`);
        if (known.has(hashed.digests[i] as string)) {
          throw refuse(`Event ${id} is already covered by checkpoint ${cp.seq}: it isn't late.`);
        }
        const event = range[i] as StoredEvent;
        if (isMisdated(event)) throw refuse(misdatedProblem(cp, event).message);
      }
      // Without the events to accept, the range must be exactly what the checkpoint covers.
      const rest = range.flatMap((e, i) =>
        wanted.has(e.id) ? [] : [{ event: e, id: e.id, digest: hashed.digests[i] as string }],
      );
      const restRoot = (await hashEvents(rest.map((r) => r.event))).root;
      if (rest.length !== covered.count || restRoot !== covered.root) {
        const problem = locate(cp.seq, rest, covered.digests);
        throw refuse(
          `Checkpoint ${cp.seq}'s range has another difference, so nothing was accepted: ` +
            (problem?.message ?? "its events don't match it."),
        );
      }
      plans.push({ covered, hashed, accepted: here });
      for (const id of here) left.delete(id);
    }
    const [uncovered] = left;
    if (uncovered !== undefined)
      throw refuse(`Event ${uncovered} isn't covered by a checkpoint yet, so it isn't late.`);

    const revisions: AcceptLateReport["revisions"] = [];
    for (const { covered, hashed, accepted } of plans) {
      const { cp } = covered;
      const body: RevisionBody = {
        seq: cp.seq,
        run: covered.run + 1,
        afterId: cp.afterId,
        toId: cp.toId,
        count: covered.count + accepted.length,
        root: hashed.root,
        digestData: hashed.digestData,
        previousHash: covered.hash,
        reason,
        accepted,
        createdAt: new Date(),
      };
      const hash = await revisionHash(body);
      const rev: Revision = {
        ...body,
        key: revisionKey(body.seq, body.run),
        hash,
        signature: await sign(hash),
        version: CHECKPOINT_VERSION,
      };
      await adapter.insertRow(tableName, revisionRow(rev));
      const stored = await adapter.getRow(tableName, rev.key);
      const back = stored ? parseRevision(stored) : null;
      if (!back) throw new OpentrailError("WRITE_FAILED", `Revision ${rev.key} wasn't stored in ${tableName}.`);
      if (back.hash !== rev.hash) {
        throw refuse(
          `Another revision of checkpoint ${cp.seq} was written at the same time. Run verify() and try again.`,
        );
      }
      revisions.push({ checkpoint: cp.seq, events: accepted, hash });
      // The next checkpoint covers this event, so nobody can delete the revision and the late event unseen.
      await deps.log({
        action: LATE_ACTION,
        target: { type: "checkpoint", id: String(cp.seq) },
        metadata: { events: accepted, reason },
      });
    }
    return { revisions };
  }

  // One checkpoint run at a time in this process; a call made during a run waits for it.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    tableName,
    checkpoint(opts?: CheckpointRunOptions): Promise<CheckpointReport> {
      const run = queue.then(() => checkpoint(opts));
      queue = run.catch(() => {});
      return run;
    },
    verify,
    prune,
    acceptLate(req: AcceptLateRequest): Promise<AcceptLateReport> {
      const run = queue.then(() => acceptLate(req));
      queue = run.catch(() => {});
      return run;
    },
  };
}
