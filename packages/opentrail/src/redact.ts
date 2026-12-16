import { OpentrailError } from "./errors";
import type { Changes } from "./types";

export const REDACTED = "[REDACTED]";

/**
 * Keys that are always redacted. A key matches when its words contain these
 * words in order, so `accessToken`, `api_key`, `X-Api-Key` and `passwordHash`
 * all match, while `tokenizer` and `author` do not. A word written in one
 * piece also matches when it ends with one of them, so `newpassword`,
 * `accesstoken` and `apikey` match too.
 */
export const DEFAULT_REDACT_KEYS = [
  "password",
  "passwd",
  "pwd",
  "token",
  "jwt",
  "secret",
  "apiKey",
  "privateKey",
  "authorization",
  "cookie",
  "otp",
  "cardNumber",
  "cvv",
  "cvc",
  "credential",
  "passphrase",
  "accessKey",
  "connectionString",
  "dsn",
  "ssn",
  "backupCode",
  "recoveryCode",
  "sessionId",
  "bearer",
  "pin",
  "iban",
] as const;

/** A key to redact, or a key to store as a hash so a change still shows. */
export type RedactKey = string | { key: string; mode: "hash" };

export interface RedactOptions {
  /** Added to the default list, for every event. */
  keys?: RedactKey[];
  /** Extra keys for events whose `target.type` is the table name. */
  tables?: Record<string, RedactKey[]>;
  /**
   * A secret for `hash` mode. With it, hashed values are HMAC-SHA-256 with
   * this key, so nobody can guess a short value (a salary, a phone number)
   * by hashing candidates. Keep it out of the database, for example in an
   * environment variable. Without it, hash mode uses plain SHA-256.
   */
  hashKey?: string;
}

type Mode = "redact" | "hash";

function words(key: string): string[] {
  const parts = key.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
  return parts.map((p) => {
    const w = p.toLowerCase();
    return w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;
  });
}

function normalize(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const DEFAULT_SEQUENCES = DEFAULT_REDACT_KEYS.map(words);
const DEFAULT_JOINED = DEFAULT_REDACT_KEYS.map(normalize);

function matchesDefault(key: string): boolean {
  const w = words(key);
  const inOrder = DEFAULT_SEQUENCES.some((seq) => {
    for (let i = 0; i + seq.length <= w.length; i++) {
      if (seq.every((s, j) => w[i + j] === s)) return true;
    }
    return false;
  });
  // Keys written in one piece, such as `newpassword` or `apikey`, have no
  // word breaks to split on, so a word ending with a default key matches.
  return inOrder || w.some((part) => DEFAULT_JOINED.some((d) => part.endsWith(d)));
}

function toMap(keys: RedactKey[] | undefined, into: Map<string, Mode>): void {
  for (const k of keys ?? []) {
    if (typeof k === "string") into.set(normalize(k), "redact");
    else into.set(normalize(k.key), k.mode);
  }
}

export interface Redactor {
  redactChanges(changes: Changes, table?: string): Promise<Changes>;
  redactValue<T>(value: T, table?: string): Promise<T>;
}

/** Sets a key, `__proto__` included, as a plain property. */
function put(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

function toHex(buffer: ArrayBuffer): string {
  let hex = "";
  for (const b of new Uint8Array(buffer)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

function hasher(hashKey: string | undefined): (value: unknown) => Promise<string> {
  const encoder = new TextEncoder();
  const encode = (value: unknown) => encoder.encode(JSON.stringify(value) ?? "undefined");
  if (hashKey === undefined) {
    return async (value) => `sha256:${toHex(await crypto.subtle.digest("SHA-256", encode(value)))}`;
  }
  if (typeof hashKey !== "string" || hashKey.length < 16) {
    throw new OpentrailError("CONFIG", "redact.hashKey must be a string of at least 16 characters.");
  }
  const key = crypto.subtle.importKey("raw", encoder.encode(hashKey), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return async (value) => `hmac-sha256:${toHex(await crypto.subtle.sign("HMAC", await key, encode(value)))}`;
}

/**
 * Builds the redaction step. It always runs, as the last step before an event
 * is written. Default keys are always replaced with `"[REDACTED]"`; app keys
 * can use `hash` mode instead.
 */
export function createRedactor(options: RedactOptions = {}): Redactor {
  const hash = hasher(options.hashKey);
  const global = new Map<string, Mode>();
  toMap(options.keys, global);
  const tables = new Map<string, Map<string, Mode>>();
  for (const [table, keys] of Object.entries(options.tables ?? {})) {
    const m = new Map<string, Mode>();
    toMap(keys, m);
    tables.set(table, m);
  }

  function modeFor(key: string, table: string | undefined): Mode | undefined {
    if (matchesDefault(key)) return "redact";
    const n = normalize(key);
    return (table ? tables.get(table)?.get(n) : undefined) ?? global.get(n);
  }

  async function apply(mode: Mode, value: unknown): Promise<unknown> {
    if (mode === "redact") return REDACTED;
    if (value === null || value === undefined) return value;
    return hash(value);
  }

  async function walk(value: unknown, table: string | undefined, seen: WeakSet<object>): Promise<unknown> {
    if (value === null || typeof value !== "object") return value;
    if (value instanceof Date) return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const item of value) out.push(await walk(item, table, seen));
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value)) {
        const mode = modeFor(key, table);
        put(out, key, mode ? await apply(mode, inner) : await walk(inner, table, seen));
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return {
    async redactChanges(changes, table) {
      const out: Changes = {};
      for (const [field, change] of Object.entries(changes)) {
        const mode = modeFor(field, table);
        if (mode) {
          put(out, field, { before: await apply(mode, change?.before), after: await apply(mode, change?.after) });
        } else {
          const seen = new WeakSet<object>();
          put(out, field, {
            before: await walk(change?.before, table, seen),
            after: await walk(change?.after, table, seen),
          });
        }
      }
      return out;
    },
    async redactValue(value, table) {
      return (await walk(value, table, new WeakSet())) as typeof value;
    },
  };
}
