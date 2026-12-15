import type { CheckpointConfig } from "./checkpoint-config";
import { OpentrailError } from "./errors";
import { idTimestamp, minIdAt } from "./id";
import { fromBase64Url, toBase64Url } from "./propagation";
import type { OpentrailAdapter, StoredEvent } from "./types";

export {
  type CheckpointOptions,
  checkpointTable,
  DEFAULT_CHECKPOINT_TABLE,
} from "./checkpoint-config";

/** The version of the hashing below. A change to it needs a new version, so old checkpoints still verify. */
export const CHECKPOINT_VERSION = 1;

/** Bytes of each event's hash kept in a checkpoint, so `verify()` can name the event that changed. */
const DIGEST_BYTES = 8;
/** Checkpoint rows are keyed by their number, zero-padded so the keys sort as numbers. */
const KEY_WIDTH = 12;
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
  /** HMAC-SHA256 of `hash` with the checkpoint secret, base64url. */
  signature: string;
  createdAt: Date;
}

export interface CheckpointRunOptions {
  /** Most checkpoints to make in this call. Default 100. */
  maxCheckpoints?: number;
}

export interface CheckpointReport {
  /** The checkpoints made in this call, oldest first. */
  created: Checkpoint[];
  /** The newest checkpoint, made now or earlier. `null` when there is none yet. */
  head: Checkpoint | null;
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
       * can still be an event someone added, so it fails like `added`.
       */
      kind: "late";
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

/** The checkpoint's own hash: its fields, the digests and the previous hash. */
async function checkpointHash(cp: Omit<Checkpoint, "hash" | "signature">, digestData: string): Promise<string> {
  const body = {
    v: CHECKPOINT_VERSION,
    seq: cp.seq,
    afterId: cp.afterId,
    toId: cp.toId,
    count: cp.count,
    root: cp.root,
    digests: toBase64Url(await sha256(digestData)),
    previousHash: cp.previousHash,
    createdAt: cp.createdAt.toISOString(),
  };
  return toBase64Url(await sha256(`opentrail.checkpoint.v${CHECKPOINT_VERSION}\n${canonicalJson(body)}`));
}

const rowKey = (seq: number) => String(seq).padStart(KEY_WIDTH, "0");

interface ParsedRow {
  key: string;
  checkpoint: Checkpoint;
  version: number;
  digestData: string;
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
  const data = (digests as { data?: unknown } | null)?.data;
  const seq = Number(row.seq);
  const count = Number(row.count);
  const version = Number(row.version);
  const createdAt = asDate(row.createdAt);
  const afterId = optionalString(row.afterId);
  const previousHash = optionalString(row.previousHash);
  const strings = [row.id, row.toId, row.root, row.hash, row.signature];
  if (
    typeof data !== "string" ||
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

function toRow(cp: Checkpoint, digestData: string): Record<string, unknown> {
  return {
    id: rowKey(cp.seq),
    seq: cp.seq,
    afterId: cp.afterId,
    toId: cp.toId,
    count: cp.count,
    root: cp.root,
    digests: { size: DIGEST_BYTES, data: digestData },
    previousHash: cp.previousHash,
    hash: cp.hash,
    signature: cp.signature,
    version: CHECKPOINT_VERSION,
    createdAt: cp.createdAt,
  };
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
 * events are kept, signed with the checkpoint secret. `verify()` then accepts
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
   * go. Called again before each checkpoint's events are removed, so a hold
   * placed during a long run is honoured.
   */
  keep(): Promise<(event: StoredEvent) => "hold" | "delivery" | undefined>;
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
  /** The retention record table, when retention is on. */
  retentionTable?: string;
}

type CheckpointAdapter = OpentrailAdapter &
  Required<Pick<OpentrailAdapter, "readAfter" | "readRows" | "insertRow" | "getRow">>;

/**
 * Checkpoints: every so often, the events written since the last checkpoint
 * are hashed together with the last checkpoint's hash, and the result is
 * signed and stored. `verify()` does it all again and names the first event
 * or checkpoint that doesn't match. Nothing here runs inside `log()`.
 */
export function createCheckpoints(deps: Deps) {
  const { secrets, tableName, maxEvents, delay } = deps.config;

  let keys: Promise<CryptoKey[]> | undefined;
  const getKeys = () => {
    keys ??= Promise.all(
      secrets.map((s) =>
        crypto.subtle.importKey("raw", encoder.encode(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]),
      ),
    );
    return keys;
  };

  async function sign(hash: string): Promise<string> {
    const [key] = await getKeys();
    return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key as CryptoKey, encoder.encode(hash))));
  }

  async function signedByUs(hash: string, signature: string): Promise<boolean> {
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
    const [row] = await adapter.readRows(tableName, { limit: 1, order: "desc" });
    if (!row) return null;
    const parsed = parseRow(row);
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
    const hash = await checkpointHash(body, hashed.digestData);
    const checkpoint: Checkpoint = { ...body, hash, signature: await sign(hash) };
    return { checkpoint, digestData: hashed.digestData };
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
      const rows = await adapter.readAfter(head ? { after: head.toId, limit: maxEvents } : { limit: maxEvents });
      const events: StoredEvent[] = [];
      for (const row of rows) {
        if (row.id >= cutoff) break;
        events.push(row);
      }
      if (events.length === 0) break;
      const { checkpoint: cp, digestData } = await build(head, events);
      await adapter.insertRow(tableName, toRow(cp, digestData));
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

  type CheckedRow = { cp: Checkpoint; digests: string[] } | { problem: VerifyProblem };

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
    if (parsed.version !== CHECKPOINT_VERSION) {
      return bad(`Checkpoint ${cp.seq} has version ${parsed.version}, which this Opentrail can't check.`);
    }
    if (cp.afterId !== (prev?.toId ?? null) || cp.previousHash !== (prev?.hash ?? null)) {
      return bad(`Checkpoint ${cp.seq} doesn't follow on from checkpoint ${cp.seq - 1}.`);
    }
    if ((await checkpointHash(cp, parsed.digestData)) !== cp.hash) {
      return bad(`Checkpoint ${cp.seq} was changed after it was made.`);
    }
    if (!(await signedByUs(cp.hash, cp.signature))) {
      return bad(
        `Checkpoint ${cp.seq} wasn't signed with any of the checkpoint secrets. Check checkpoints.secret; otherwise it was forged.`,
      );
    }
    const digests = splitDigests(parsed.digestData);
    if (!digests || digests.length !== cp.count) return bad(`Checkpoint ${cp.seq} has damaged digests.`);
    return { cp, digests };
  }

  /** Reads the retention records alongside the checkpoints. */
  function recordReader(adapter: CheckpointAdapter) {
    const rows = rowReader(adapter, deps.retentionTable);
    /** The newest record for `cp`, checked, or `null` when retention never removed events from its range. */
    return async (cp: Checkpoint): Promise<{ record: RetentionRecord | null } | { problem: VerifyProblem }> => {
      const bad = (message: string) => ({ problem: { kind: "retention" as const, checkpoint: cp.seq, message } });
      let latest: RetentionRecord | null = null;
      for (let row = await rows.peek(); row; row = await rows.peek()) {
        const r = parseRecord(row);
        if (!r) return bad(`A retention record for checkpoint ${cp.seq} or later can't be read.`);
        if (r.seq > cp.seq) break;
        await rows.next();
        if (r.seq === cp.seq) latest = r;
      }
      if (!latest) return { record: null };
      const r = latest;
      if (r.key !== recordKey(r.seq, r.run) || r.version !== CHECKPOINT_VERSION) {
        return bad(`The retention record for checkpoint ${cp.seq} was changed.`);
      }
      if (r.checkpointHash !== cp.hash || (await recordHash(r)) !== r.hash) {
        return bad(`The retention record for checkpoint ${cp.seq} was changed after it was made.`);
      }
      if (!(await signedByUs(r.hash, r.signature))) {
        return bad(`The retention record for checkpoint ${cp.seq} wasn't signed with any of the checkpoint secrets.`);
      }
      let last = -1;
      for (const k of r.kept) {
        if (k.i <= last || k.i >= cp.count) return bad(`The retention record for checkpoint ${cp.seq} is damaged.`);
        last = k.i;
      }
      return { record: r };
    };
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

  const lateProblem = (cp: Checkpoint, id: string): VerifyProblem => ({
    kind: "late",
    checkpoint: cp.seq,
    eventId: id,
    message:
      `Event ${id} is inside the range of checkpoint ${cp.seq} but wasn't there when the checkpoint was made. ` +
      "Most likely its transaction committed after the checkpoint, or the server that wrote it has a slow clock: " +
      "set checkpoints.delay above your longest transaction plus clock skew. Otherwise someone added it.",
  });

  /**
   * When the only difference is events added to the range, each of which may
   * have committed late, names the first. The other events must still give
   * the checkpoint's root exactly, so nothing changed or deleted hides here.
   */
  async function onlyLate(
    cp: Checkpoint,
    digests: string[],
    range: StoredEvent[],
    hashed: Hashed,
  ): Promise<VerifyProblem | null> {
    const known = new Set(digests);
    const added = range.filter((_, i) => !known.has(hashed.digests[i] as string));
    if (added.length === 0 || !added.every((e) => mayBeLate(cp, e))) return null;
    const rest = range.filter((_, i) => known.has(hashed.digests[i] as string));
    if (rest.length !== cp.count || (await hashEvents(rest)).root !== cp.root) return null;
    return lateProblem(cp, (added[0] as StoredEvent).id);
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
    cp: Checkpoint,
    digests: string[],
    record: RetentionRecord | null,
    range: StoredEvent[],
  ): Promise<{ matched: Matched[] } | { problem: VerifyProblem }> {
    const hashed = await hashEvents(range);
    if (!record) {
      if (hashed.root !== cp.root || range.length !== cp.count) {
        const late = await onlyLate(cp, digests, range, hashed);
        if (late) return { problem: late };
        const now = range.map((e, i) => ({ id: e.id, digest: hashed.digests[i] as string }));
        return {
          problem: locate(cp.seq, now, digests) ?? {
            kind: "checkpoint",
            checkpoint: cp.seq,
            message: `The events covered by checkpoint ${cp.seq} don't match it.`,
          },
        };
      }
      return { matched: range.map((event, i) => ({ event, i, hash: hashed.hashes[i] as string })) };
    }
    const matched: Matched[] = [];
    const known = new Set(digests);
    // An event the checkpoint never had that may have committed late. The rest are still checked.
    let late: StoredEvent | undefined;
    let i = 0;
    for (let j = 0; j < range.length; j++) {
      const event = range[j] as StoredEvent;
      if (!known.has(hashed.digests[j] as string) && mayBeLate(cp, event)) {
        late ??= event;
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
    if (late) return { problem: lateProblem(cp, late.id) };
    return { matched };
  }

  async function verify(): Promise<VerifyReport> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    let prev: Checkpoint | null = null;
    let checkpoints = 0;
    let events = 0;
    let removed = 0;
    const report = (problem?: VerifyProblem): VerifyReport => ({
      ok: !problem,
      checkpoints,
      events,
      removed,
      head: prev,
      coveredUntil: prev ? new Date(idTimestamp(prev.toId)) : null,
      ...(problem ? { problem } : {}),
    });
    const rows = rowReader(adapter, tableName);
    const recordFor = recordReader(adapter);
    for (let row = await rows.next(); row; row = await rows.next()) {
      const checked = await checkRow(row, prev);
      if ("problem" in checked) return report(checked.problem);
      const { cp, digests } = checked;
      const found = await recordFor(cp);
      if ("problem" in found) return report(found.problem);
      const range = await readRange(adapter, cp.afterId, cp.toId);
      const result = await checkRange(cp, digests, found.record, range);
      if ("problem" in result) return report(result.problem);
      checkpoints++;
      events += range.length;
      if (found.record) removed += cp.count - range.length;
      prev = cp;
    }
    return report();
  }

  /** Whether any event is still in the checkpoint's range. */
  async function anyLeft(adapter: CheckpointAdapter, cp: Checkpoint): Promise<boolean> {
    const [first] = await adapter.readAfter(cp.afterId === null ? { limit: 1 } : { after: cp.afterId, limit: 1 });
    return first !== undefined && first.id <= cp.toId;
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
      const { cp, digests } = checked;
      // Only whole checkpoints are removed; this one and the ones after it aren't old enough yet.
      if (cp.toId >= req.cutoff) return result();
      prev = cp;
      const found = await recordFor(cp);
      if ("problem" in found) return result({ problem: found.problem });
      const { record } = found;
      // Retention removed every event of this range before, unless that delete failed half way.
      if (record && record.kept.length === 0 && !(await anyLeft(adapter, cp))) continue;
      if (removed >= req.maxEvents) return result({ done: false });
      const range = await readRange(adapter, cp.afterId, cp.toId);
      const checkedRange = await checkRange(cp, digests, record, range);
      if ("problem" in checkedRange) return result({ problem: checkedRange.problem });
      const reason = await req.keep();
      const keep: Matched[] = [];
      const remove: Matched[] = [];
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
      const body: RecordBody = {
        seq: cp.seq,
        run: (record?.run ?? 0) + 1,
        checkpointHash: cp.hash,
        kept: keep.map((m) => ({ i: m.i, id: m.event.id, hash: m.hash })),
        removed: cp.count - keep.length,
        createdAt: new Date(),
      };
      const hash = await recordHash(body);
      const rec: RetentionRecord = {
        ...body,
        key: recordKey(body.seq, body.run),
        hash,
        signature: await sign(hash),
        version: CHECKPOINT_VERSION,
      };
      await adapter.insertRow(table, recordRow(rec));
      const stored = await adapter.getRow(table, rec.key);
      const back = stored ? parseRecord(stored) : null;
      if (!back) throw new OpentrailError("WRITE_FAILED", `The retention record ${rec.key} wasn't stored in ${table}.`);
      // Another prune wrote this record first, and removes these events itself.
      if (back.hash !== rec.hash) continue;
      // If a delete fails, the record already says these events go: the next run sees them left and removes them.
      const ids = remove.map((m) => m.event.id);
      for (let k = 0; k < ids.length; k += DELETE_PAGE) {
        removed += await adapter.deleteEvents(ids.slice(k, k + DELETE_PAGE));
      }
    }
    // Every checkpoint is old enough. Old events after the newest one wait for the next checkpoint.
    const [next] = await adapter.readAfter(prev ? { after: prev.toId, limit: 1 } : { limit: 1 });
    return result({ waiting: next !== undefined && next.id < req.cutoff });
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
  };
}
