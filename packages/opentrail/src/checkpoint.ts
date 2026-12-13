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
    };

export interface VerifyReport {
  /** `true` when every checkpoint and every event it covers checks out. */
  ok: boolean;
  /** Checkpoints that checked out. */
  checkpoints: number;
  /** Events that checked out. */
  events: number;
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
  /** The first DIGEST_BYTES of each event hash, as hex. */
  digests: string[];
  /** The same bytes, joined, base64url. */
  digestData: string;
}

async function hashEvents(events: readonly StoredEvent[]): Promise<Hashed> {
  const all = new Uint8Array(events.length * 32);
  const short = new Uint8Array(events.length * DIGEST_BYTES);
  const digests: string[] = [];
  for (let i = 0; i < events.length; i++) {
    const h = await hashEvent(events[i] as StoredEvent);
    all.set(h, i * 32);
    const prefix = h.subarray(0, DIGEST_BYTES);
    short.set(prefix, i * DIGEST_BYTES);
    digests.push(toHex(prefix));
  }
  return { root: toBase64Url(await sha256(all)), digests, digestData: toBase64Url(short) };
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

interface Deps {
  adapter: OpentrailAdapter;
  config: CheckpointConfig;
  ensureInit(): Promise<void>;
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

  async function verify(): Promise<VerifyReport> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    let prev: Checkpoint | null = null;
    let checkpoints = 0;
    let events = 0;
    const report = (problem?: VerifyProblem): VerifyReport => ({
      ok: !problem,
      checkpoints,
      events,
      head: prev,
      coveredUntil: prev ? new Date(idTimestamp(prev.toId)) : null,
      ...(problem ? { problem } : {}),
    });
    let after: string | undefined;
    for (;;) {
      const rows = await adapter.readRows(
        tableName,
        after === undefined ? { limit: ROW_PAGE } : { after, limit: ROW_PAGE },
      );
      for (const row of rows) {
        const expected = (prev?.seq ?? 0) + 1;
        const bad = (message: string) => report({ kind: "checkpoint", checkpoint: expected, message });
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
        const kept = splitDigests(parsed.digestData);
        if (!kept || kept.length !== cp.count) return bad(`Checkpoint ${cp.seq} has damaged digests.`);
        const range = await readRange(adapter, cp.afterId, cp.toId);
        const hashed = await hashEvents(range);
        if (hashed.root !== cp.root || range.length !== cp.count) {
          const now = range.map((e, i) => ({ id: e.id, digest: hashed.digests[i] as string }));
          return report(
            locate(cp.seq, now, kept) ?? {
              kind: "checkpoint",
              checkpoint: cp.seq,
              message: `The events covered by checkpoint ${cp.seq} don't match it.`,
            },
          );
        }
        checkpoints++;
        events += range.length;
        prev = cp;
        after = parsed.key;
      }
      if (rows.length < ROW_PAGE) break;
    }
    return report();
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
  };
}
