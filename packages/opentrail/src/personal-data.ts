/**
 * Per-person encryption ("crypto-shredding"). Each person gets their own
 * AES-256-GCM key, kept encrypted in the key table. The personal parts of
 * their events are encrypted with it before the event is stored, and
 * `erase()` empties the key, so those parts can never be read again.
 *
 * The events themselves are never changed: the ciphertext stays where it
 * was written, so checkpoints, `verify()` and the append-only guard work as
 * before. This module loads the first time an event needs it.
 */

import { OpentrailError } from "./errors";
import { ERASE_ACTION, ERASED, type PersonalDataConfig } from "./personal-data-config";
import type { Logger } from "./plugin";
import { fromBase64Url, toBase64Url } from "./propagation";
import type { LegalHold } from "./retention";
import type { AuditEvent, Changes, NormalizedQuery, OpentrailAdapter } from "./types";

/** A part of an event that belongs to one person. */
export type PersonalPart = "actor" | "target";

/** Encrypted values start with this, then the key id and the IV and ciphertext. */
const TOKEN_PREFIX = "ote1.";
/** How an encrypted JSON column is stored: `{ "$opentrail": token }`. */
const JSON_KEY = "$opentrail";
/** Stored keys start with this, so a later version can wrap keys another way. */
const WRAP_PREFIX = "v1.";
const IV_BYTES = 12;
/** Key ids are the first 16 bytes of a SHA-256, base64url. */
const KEY_ID = /^[A-Za-z0-9_-]{22}$/;
/** Key rows read at a time by `rewrapKeys()`. */
const REWRAP_PAGE = 200;
/** Keys kept in memory at most; the least recently used goes first. */
const MAX_CACHED_KEYS = 10_000;
/** A whole token: prefix, key id, then the IV and ciphertext (empty once erased at write). */
const TOKEN = /^ote1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]*$/;
/**
 * Put before plain text that starts like a token, so a name someone chose
 * can't read as encrypted, or as erased. No key id is this short.
 */
const PLAIN_PREFIX = "ote1.~.";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EraseOptions {
  /** Why, for the `personal_data.erased` event. */
  reason?: string;
  /**
   * Erase even when an active legal hold names this person, or covers an
   * event they did, that is about them, or done on their behalf. Without it,
   * `erase()` throws, because a hold means the data must be kept for a legal
   * claim.
   */
  ignoreHolds?: boolean;
}

export interface RewrapResult {
  /** Keys that weren't erased. */
  checked: number;
  /** Keys an older secret wrapped, now wrapped with the first one. */
  rewrapped: number;
}

export interface EraseResult {
  subjectId: string;
  erasedAt: Date;
  /** `true` when the person was already erased; nothing changed. */
  alreadyErased: boolean;
}

/** How a subject's key looks right now. */
type KeyState = { status: "ready"; key: CryptoKey } | { status: "erased" };

interface Deps {
  adapter: OpentrailAdapter;
  config: PersonalDataConfig;
  ensureInit(): Promise<void>;
  logger: Logger;
  /** Active legal holds, when retention is on. Throws when one was removed or ended without a trace. */
  holds?: () => Promise<LegalHold[]>;
  /** Logs the `personal_data.erased` event. */
  log(event: {
    action: typeof ERASE_ACTION;
    target: { type: string; id: string };
    metadata: Record<string, string | boolean>;
  }): Promise<unknown>;
  now?: () => number;
}

type KeyAdapter = OpentrailAdapter & Required<Pick<OpentrailAdapter, "getRow" | "insertRow" | "upsertRow">>;

/**
 * A key id for a subject: a hash, so the key table doesn't hold the subject
 * id in plain text. It is unsalted, so anyone who can guess an id can hash it
 * and see whether that person has a key, or was erased: it hides ids, not
 * who is in the table. The personal data itself stays encrypted either way.
 */
export async function keyIdFor(subjectId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`opentrail.subject.v1\n${subjectId}`));
  return toBase64Url(new Uint8Array(digest).subarray(0, 16));
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value);
}

function isJsonToken(value: unknown): value is { [JSON_KEY]: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === JSON_KEY && isToken((value as Record<string, unknown>)[JSON_KEY]);
}

const escapePlain = (value: string) => (value.startsWith(TOKEN_PREFIX) ? PLAIN_PREFIX + value : value);
const unescapePlain = (value: string) => (value.startsWith(PLAIN_PREFIX) ? value.slice(PLAIN_PREFIX.length) : value);

/** Changes the texts of an event that could be taken for a token, in place. */
function mapPlain(event: AuditEvent, change: (value: string) => string): void {
  const { actor, target, context, metadata } = event;
  if (actor.name !== undefined) actor.name = change(actor.name);
  if (target?.name !== undefined) target.name = change(target.name);
  if (context?.ip !== undefined) context.ip = change(context.ip);
  if (context?.userAgent !== undefined) context.userAgent = change(context.userAgent);
  const text = metadata?.[JSON_KEY];
  if (typeof text === "string") event.metadata = { ...metadata, [JSON_KEY]: change(text) };
}

/** Splits a token into its key id and its IV and ciphertext. An erased token has no payload. */
function parseToken(token: string): { keyId: string; payload: string } | null {
  const rest = token.slice(TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot < 0) return null;
  const keyId = rest.slice(0, dot);
  return KEY_ID.test(keyId) ? { keyId, payload: rest.slice(dot + 1) } : null;
}

/** True when the event holds a value encrypted with a key. */
export function hasEncryptedParts(event: AuditEvent): boolean {
  const ctx = event.context;
  if (isToken(event.actor.name) || isToken(event.target?.name) || isToken(ctx?.ip) || isToken(ctx?.userAgent)) {
    return true;
  }
  if (isJsonToken(event.metadata)) return true;
  return Object.values(event.changes ?? {}).some((v) => isToken(v));
}

/** True when the event holds an encrypted value, or plain text `encrypt` marked. */
function startsLikeToken(event: AuditEvent): boolean {
  const { actor, target, context, metadata } = event;
  return (
    hasEncryptedParts(event) ||
    [actor.name, target?.name, context?.ip, context?.userAgent, metadata?.[JSON_KEY]].some(
      (v) => typeof v === "string" && v.startsWith(PLAIN_PREFIX),
    )
  );
}

export function createPersonalData(deps: Deps) {
  const { config, logger } = deps;
  const now = deps.now ?? Date.now;
  // In insertion order, oldest first: a hit moves to the end, and the first entry goes when full.
  const cache = new Map<string, { state: KeyState; expires: number }>();
  const warned = new Set<string>();

  let wrapKeys: Promise<CryptoKey[]> | undefined;
  /** One AES-GCM key per secret, made with HKDF, to encrypt the stored keys. */
  const getWrapKeys = () => {
    wrapKeys ??= Promise.all(
      config.secrets.map(async (secret) => {
        const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
        return crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: encoder.encode("opentrail.personal-data.v1"),
            info: encoder.encode("key-wrap"),
          },
          base,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        );
      }),
    );
    return wrapKeys;
  };

  function requireAdapter(): KeyAdapter {
    const a = deps.adapter;
    if (!a.getRow || !a.insertRow || !a.upsertRow) {
      throw new OpentrailError(
        "CONFIG",
        `The "${a.id}" adapter can't keep personal data keys: it needs getRow, insertRow and upsertRow.`,
      );
    }
    return a as KeyAdapter;
  }

  async function wrap(keyId: string, raw: Uint8Array<ArrayBuffer>): Promise<string> {
    const [wrapKey] = await getWrapKeys();
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(keyId) },
        wrapKey as CryptoKey,
        raw,
      ),
    );
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv);
    out.set(ct, iv.length);
    return WRAP_PREFIX + toBase64Url(out);
  }

  /** A stored key's raw bytes, and the index of the secret that opened it. */
  async function openStored(keyId: string, stored: string): Promise<{ raw: ArrayBuffer; secret: number }> {
    const bytes = stored.startsWith(WRAP_PREFIX) ? fromBase64Url(stored.slice(WRAP_PREFIX.length)) : undefined;
    if (!bytes || bytes.length <= IV_BYTES) {
      throw new OpentrailError("CONFIG", `The personal data key ${keyId} in ${config.tableName} is damaged.`);
    }
    const keys = await getWrapKeys();
    for (const [secret, wrapKey] of keys.entries()) {
      try {
        const raw = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES), additionalData: encoder.encode(keyId) },
          wrapKey,
          bytes.subarray(IV_BYTES),
        );
        return { raw, secret };
      } catch {
        // Try the next secret.
      }
    }
    throw new OpentrailError(
      "CONFIG",
      `None of the secrets opens the personal data key ${keyId}. Check the secret option: keep every secret that made keys in the list, or run rewrapKeys() before dropping one.`,
    );
  }

  async function unwrap(keyId: string, stored: string): Promise<CryptoKey> {
    const { raw } = await openStored(keyId, stored);
    return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  /**
   * Wraps every stored key with the first secret, so the others can be
   * dropped. A key changes only while it still holds what was read, so an
   * erasure at the same time stays.
   */
  async function rewrapKeys(): Promise<RewrapResult> {
    await deps.ensureInit();
    const adapter = requireAdapter();
    if (!adapter.readRows || !adapter.updateRow) {
      throw new OpentrailError(
        "CONFIG",
        `The "${adapter.id}" adapter can't rewrap personal data keys: it needs readRows and updateRow.`,
      );
    }
    const result: RewrapResult = { checked: 0, rewrapped: 0 };
    let after: string | undefined;
    for (;;) {
      const rows = await adapter.readRows(config.tableName, {
        limit: REWRAP_PAGE,
        ...(after !== undefined ? { after } : {}),
      });
      for (const row of rows) {
        const keyId = String(row.id);
        if ((row.erasedAt !== null && row.erasedAt !== undefined) || typeof row.key !== "string" || row.key === "") {
          continue;
        }
        result.checked++;
        const { raw, secret } = await openStored(keyId, row.key);
        if (secret === 0) continue;
        const key = await wrap(keyId, new Uint8Array(raw));
        if (await adapter.updateRow(config.tableName, keyId, { key }, { where: { field: "key", equals: row.key } })) {
          result.rewrapped++;
        }
      }
      if (rows.length < REWRAP_PAGE) return result;
      after = String(rows[rows.length - 1]?.id);
    }
  }

  async function stateOf(keyId: string, row: Record<string, unknown>): Promise<KeyState> {
    if (row.erasedAt !== null && row.erasedAt !== undefined) return { status: "erased" };
    if (typeof row.key !== "string" || row.key === "") return { status: "erased" };
    return { status: "ready", key: await unwrap(keyId, row.key) };
  }

  function cached(keyId: string): KeyState | undefined {
    const hit = cache.get(keyId);
    if (!hit) return undefined;
    cache.delete(keyId);
    if (hit.expires <= now()) return undefined;
    cache.set(keyId, hit);
    return hit.state;
  }

  function cacheKey(keyId: string, state: KeyState, expires: number): void {
    cache.delete(keyId);
    cache.set(keyId, { state, expires });
    if (cache.size > MAX_CACHED_KEYS) cache.delete(cache.keys().next().value as string);
  }

  function remember(keyId: string, state: KeyState): void {
    if (config.cacheTtl > 0) cacheKey(keyId, state, now() + config.cacheTtl);
  }

  /**
   * The subject's key, made now when they have none. Inside a transaction the
   * key is made in it too, and kept out of the cache: if the transaction
   * rolls back, the key is gone, and nothing may be encrypted with it later.
   */
  async function keyForWrite(keyId: string, tx: unknown): Promise<KeyState> {
    const hit = cached(keyId);
    if (hit) return hit;
    const adapter = requireAdapter();
    const opts = tx === undefined ? undefined : { tx };
    let row = await adapter.getRow(config.tableName, keyId, opts);
    if (!row) {
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
      await adapter.insertRow(
        config.tableName,
        { id: keyId, key: await wrap(keyId, raw), createdAt: new Date(now()), erasedAt: null },
        opts,
      );
      // Another process may have made one first; everyone uses the stored one.
      row = await adapter.getRow(config.tableName, keyId, opts);
      if (!row) throw new OpentrailError("WRITE_FAILED", `The personal data key wasn't stored in ${config.tableName}.`);
    }
    const state = await stateOf(keyId, row);
    if (tx === undefined) remember(keyId, state);
    return state;
  }

  /** The subject's key for reading, or `null` when its row is missing. */
  async function keyForRead(keyId: string, tx: unknown): Promise<KeyState | null> {
    const hit = cached(keyId);
    if (hit) return hit;
    const row = await requireAdapter().getRow(config.tableName, keyId, tx === undefined ? undefined : { tx });
    if (!row) return null;
    const state = await stateOf(keyId, row);
    if (tx === undefined) remember(keyId, state);
    return state;
  }

  async function seal(key: CryptoKey, keyId: string, aad: string, value: unknown): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
        key,
        encoder.encode(JSON.stringify(value)),
      ),
    );
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv);
    out.set(ct, iv.length);
    return `${TOKEN_PREFIX}${keyId}.${toBase64Url(out)}`;
  }

  /** The value inside a token, or `undefined` when it can't be read. */
  async function open(key: CryptoKey, aad: string, payload: string): Promise<{ value: unknown } | undefined> {
    const bytes = fromBase64Url(payload);
    if (!bytes || bytes.length <= IV_BYTES) return undefined;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES), additionalData: encoder.encode(aad) },
        key,
        bytes.subarray(IV_BYTES),
      );
      return { value: JSON.parse(decoder.decode(plain)) };
    } catch {
      return undefined;
    }
  }

  /** The values of one part, by slot. A slot names the value and is bound into its ciphertext. */
  function slotsOf(event: AuditEvent, part: PersonalPart): [slot: string, value: unknown][] {
    const out: [string, unknown][] = [];
    if (part === "actor") {
      if (event.actor.name !== undefined) out.push(["actor.name", event.actor.name]);
      if (event.context?.ip !== undefined) out.push(["context.ip", event.context.ip]);
      if (event.context?.userAgent !== undefined) out.push(["context.userAgent", event.context.userAgent]);
    } else {
      if (event.target?.name !== undefined) out.push(["target.name", event.target.name]);
      for (const [field, change] of Object.entries(event.changes ?? {})) out.push([`changes.${field}`, change]);
      if (event.metadata !== undefined) out.push(["metadata", event.metadata]);
    }
    return out;
  }

  function put(event: AuditEvent, slot: string, value: unknown): void {
    if (slot === "actor.name") event.actor.name = value as string;
    else if (slot === "target.name" && event.target) event.target.name = value as string;
    else if (slot === "context.ip" || slot === "context.userAgent") {
      const context = event.context ?? {};
      context[slot === "context.ip" ? "ip" : "userAgent"] = value as string;
      event.context = context;
    } else if (slot === "metadata") event.metadata = value as Record<string, unknown>;
    else if (slot.startsWith("changes.")) {
      const changes = event.changes ?? {};
      changes[slot.slice("changes.".length)] = value as Changes[string];
      event.changes = changes;
    }
  }

  /**
   * Encrypts the personal parts of each event with its subject's key, before
   * the event is stored. For a person already erased, those parts are left
   * out at once. `tx` is the caller's transaction, when there is one.
   */
  async function encrypt(events: AuditEvent[], tx?: unknown): Promise<AuditEvent[]> {
    // One lookup per subject for the whole batch.
    const keys = new Map<string, Promise<KeyState>>();
    const out: AuditEvent[] = [];
    for (const event of events) {
      const subjects = config.subjects(event) ?? {};
      const sealed: AuditEvent = {
        ...event,
        actor: { ...event.actor },
        ...(event.target ? { target: { ...event.target } } : {}),
        ...(event.context ? { context: { ...event.context } } : {}),
        ...(event.changes ? { changes: { ...event.changes } } : {}),
      };
      mapPlain(sealed, escapePlain);
      for (const part of ["actor", "target"] as const) {
        const subject = subjects[part];
        if (subject === undefined || subject === null) continue;
        if (typeof subject !== "string" || subject === "") {
          throw new OpentrailError("VALIDATION", `personalData.subjects returned an invalid ${part} subject.`);
        }
        const slots = slotsOf(event, part);
        if (slots.length === 0) continue;
        const keyId = await keyIdFor(subject);
        let pending = keys.get(keyId);
        if (!pending) {
          pending = keyForWrite(keyId, tx);
          keys.set(keyId, pending);
        }
        const state = await pending;
        for (const [slot, value] of slots) {
          const token =
            state.status === "ready"
              ? await seal(state.key, keyId, `${event.id}.${slot}`, value)
              : // Already erased: store only which key it was, so it reads as erased.
                `${TOKEN_PREFIX}${keyId}.`;
          put(sealed, slot, slot === "metadata" ? { [JSON_KEY]: token } : token);
        }
      }
      out.push(sealed);
    }
    return out;
  }

  function warnOnce(keyId: string, message: string): void {
    if (warned.has(keyId)) return;
    warned.add(keyId);
    logger.warn(`[opentrail] ${message}`);
  }

  /**
   * Decrypts the personal parts of events read back from the table. Parts
   * whose person was erased are left out, `changes` values read `[ERASED]`,
   * and `event.erased` names the parts. `tx` reads keys inside the caller's transaction.
   */
  async function decrypt<E extends AuditEvent>(events: E[], tx?: unknown): Promise<E[]> {
    if (!events.some(startsLikeToken)) return events;
    const keys = new Map<string, Promise<KeyState | null>>();
    const keyFor = (keyId: string) => {
      let pending = keys.get(keyId);
      if (!pending) {
        pending = keyForRead(keyId, tx);
        keys.set(keyId, pending);
      }
      return pending;
    };
    const out: E[] = [];
    for (const event of events) {
      if (!startsLikeToken(event)) {
        out.push(event);
        continue;
      }
      const opened: E = {
        ...event,
        actor: { ...event.actor },
        ...(event.target ? { target: { ...event.target } } : {}),
        ...(event.context ? { context: { ...event.context } } : {}),
        ...(event.changes ? { changes: { ...event.changes } } : {}),
      };
      mapPlain(opened, unescapePlain);
      const erased = new Set<PersonalPart>(event.erased ?? []);
      const read = async (slot: string, part: PersonalPart, token: string) => {
        const parsed = parseToken(token);
        const state = parsed ? await keyFor(parsed.keyId) : null;
        let value: { value: unknown } | undefined;
        if (parsed && state?.status === "ready") {
          value = await open(state.key, `${event.id}.${slot}`, parsed.payload);
          if (!value) warnOnce(parsed.keyId, `A ${slot} value of event ${event.id} can't be decrypted.`);
        } else if (parsed && state === null) {
          warnOnce(parsed.keyId, `Event ${event.id} uses a personal data key that isn't in ${config.tableName}.`);
        }
        if (value) {
          put(opened, slot, value.value);
          return;
        }
        erased.add(part);
        if (slot === "actor.name") delete opened.actor.name;
        else if (slot === "target.name") delete opened.target?.name;
        else if (slot === "context.ip") delete opened.context?.ip;
        else if (slot === "context.userAgent") delete opened.context?.userAgent;
        else if (slot === "metadata") delete opened.metadata;
        else put(opened, slot, { before: ERASED, after: ERASED });
      };
      const ctx = event.context;
      if (isToken(event.actor.name)) await read("actor.name", "actor", event.actor.name);
      if (isToken(ctx?.ip)) await read("context.ip", "actor", ctx.ip);
      if (isToken(ctx?.userAgent)) await read("context.userAgent", "actor", ctx.userAgent);
      if (isToken(event.target?.name)) await read("target.name", "target", event.target.name);
      for (const [field, change] of Object.entries(event.changes ?? {})) {
        if (isToken(change)) await read(`changes.${field}`, "target", change);
      }
      if (isJsonToken(event.metadata)) await read("metadata", "target", event.metadata[JSON_KEY]);
      if (opened.context && Object.keys(opened.context).length === 0) delete opened.context;
      if (erased.size > 0) opened.erased = (["actor", "target"] as const).filter((p) => erased.has(p));
      out.push(opened);
    }
    return out;
  }

  /**
   * Erases one person: their key is emptied, so the personal parts of every
   * event about them can't be read again, wherever a copy of the ciphertext
   * is. Only a backup of the key table from before still can. The events
   * stay, unchanged, so `verify()` still passes.
   */
  async function erase(subjectId: string, opts: EraseOptions = {}): Promise<EraseResult> {
    await deps.ensureInit();
    if (typeof subjectId !== "string" || subjectId === "") {
      throw new OpentrailError("VALIDATION", "erase() needs the id of the person to erase.");
    }
    const adapter = requireAdapter();
    if (deps.holds && !opts.ignoreHolds) {
      const hold = await holdOn(subjectId, await deps.holds());
      if (hold) {
        throw new OpentrailError(
          "LEGAL_HOLD",
          `A legal hold covers ${subjectId} or their events ("${hold.reason}"), so their data must be kept. Release the hold first, or pass { ignoreHolds: true }.`,
        );
      }
    }
    const keyId = await keyIdFor(subjectId);
    const row = await adapter.getRow(config.tableName, keyId);
    const previous = row?.erasedAt;
    if (previous !== null && previous !== undefined) {
      const erasedAt = previous instanceof Date ? previous : new Date(previous as string);
      cacheKey(keyId, { status: "erased" }, Number.POSITIVE_INFINITY);
      // The first call emptied the key but failed to log the erasure: log it now.
      if (!(await eraseLogged(subjectId))) await logErase(subjectId, opts, erasedAt);
      return { subjectId, erasedAt, alreadyErased: true };
    }
    const erasedAt = new Date(now());
    await adapter.upsertRow(config.tableName, {
      id: keyId,
      key: null,
      createdAt: row?.createdAt ?? erasedAt,
      erasedAt,
    });
    // Erased is for good, in this process at once.
    cacheKey(keyId, { status: "erased" }, Number.POSITIVE_INFINITY);
    await logErase(subjectId, opts);
    return { subjectId, erasedAt, alreadyErased: false };
  }

  /** Logs `personal_data.erased`. `late` is the erasure time when logging it after a failed first try. */
  function logErase(subjectId: string, opts: EraseOptions, late?: Date) {
    return deps.log({
      action: ERASE_ACTION,
      target: { type: "subject", id: subjectId },
      metadata: {
        ...(opts.reason ? { reason: opts.reason } : {}),
        ...(opts.ignoreHolds ? { ignoredHolds: true } : {}),
        ...(late ? { erasedAt: late.toISOString() } : {}),
      },
    });
  }

  /** Whether a `personal_data.erased` event for the subject is stored. */
  async function eraseLogged(subjectId: string): Promise<boolean> {
    const q = { actions: [ERASE_ACTION], targetType: "subject", targetId: subjectId, limit: 1 };
    return (await deps.adapter.query(q)).events.length > 0;
  }

  /**
   * The first active hold that names the subject, or covers an event they
   * did, that is about them, or done on their behalf. Each hold becomes a
   * query with its own filters plus the subject's id, so the database does the
   * matching and only one event per query is read. Events whose subject
   * `personalData.subjects` takes from elsewhere, such as `metadata`, aren't
   * found this way.
   */
  async function holdOn(subjectId: string, holds: LegalHold[]): Promise<LegalHold | undefined> {
    const named = holds.find((h) => h.actor?.id === subjectId || h.target?.id === subjectId);
    if (named) return named;
    for (const hold of holds) {
      const q: NormalizedQuery = { limit: 1 };
      if (hold.organizationId !== undefined) q.organizationId = hold.organizationId;
      if (hold.target) q.targetType = hold.target.type;
      if (hold.from) q.from = hold.from;
      // A hold's `to` is inclusive; a query's is not.
      if (hold.to) q.to = new Date(hold.to.getTime() + 1);
      // A hold on another actor or target can still cover the subject in the other part.
      const { actor, target } = hold;
      const asActor = target?.id ? { ...q, targetId: target.id } : q;
      if (!actor && (await deps.adapter.query({ ...asActor, actorId: subjectId })).events.length > 0) return hold;
      const asTarget = actor ? { ...q, actorId: actor.id } : q;
      if (!target?.id && (await deps.adapter.query({ ...asTarget, targetId: subjectId })).events.length > 0)
        return hold;
      const forThem = { ...asActor, ...asTarget, onBehalfOf: subjectId };
      if ((await deps.adapter.query(forThem)).events.length > 0) return hold;
    }
    return undefined;
  }

  /** Whether a person was erased, and when. */
  async function erasedAt(subjectId: string): Promise<Date | null> {
    await deps.ensureInit();
    const row = await requireAdapter().getRow(config.tableName, await keyIdFor(subjectId));
    const at = row?.erasedAt;
    if (at === null || at === undefined) return null;
    return at instanceof Date ? at : new Date(at as string);
  }

  return { encrypt, decrypt, erase, erasedAt, rewrapKeys };
}

export type PersonalData = ReturnType<typeof createPersonalData>;
